import type Database from 'better-sqlite3';
import { performance } from 'node:perf_hooks';
import { createContext, Script } from 'node:vm';

export const SYMBOL_KINDS = ['function', 'class', 'interface', 'type', 'method', 'variable'];

const activeGeneration = (db: Database.Database, repoId: string): number | null =>
  (db.prepare('SELECT active_generation AS generation FROM repo_index_state WHERE repo_id = ?').get(repoId) as { generation: number | null } | undefined)?.generation ?? null;

export interface ExactMatch { path: string; line: number; text: string }

function exactExcerpt(line: string, needle: string): string {
  const text = line.trim();
  if (text.length <= 200) return text;
  const match = text.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase());
  const start = Math.max(0, Math.min(match - 80, text.length - 200));
  return `${start ? '…' : ''}${text.slice(start, start + 200)}${start + 200 < text.length ? '…' : ''}`;
}

/**
 * The compiled --regex pattern. Agents carry grep's `a\|b` habit over: it reads as alternation unless the pattern already uses a bare `|`,
 * or a `\|` has nothing beside it to alternate (`a\|\|b` looks for "||"). Throws when the pattern is invalid.
 */
export function searchPattern(text: string): RegExp {
  const tokens: string[] = text.match(/\\[\s\S]|[\s\S]/g) ?? [];
  const escaped = (index: number) => tokens[index] === '\\|';
  const literal = tokens.includes('|') || tokens.some((_token, index) => escaped(index) && (index === 0 || index === tokens.length - 1 || escaped(index + 1)));
  if (!literal) { try { return new RegExp(tokens.map((token) => token === '\\|' ? '|' : token).join(''), 'i'); } catch { /* `a\|?` is only valid as written */ } }
  return new RegExp(text, 'i');
}

export interface ExactOptions { regex?: boolean; /** Lowercase part of the path, matched against `pathPrefix` + path. */ within?: string; pathPrefix?: string; maxMs?: number }

/** Rows matched per interruptible step: large enough that the step's own cost disappears, small enough to keep memory flat. */
const ROWS_PER_STEP = 2000;

// SQLite's LIKE folds ASCII case like lower() does, and reads the whole text without allocating a lowered copy of every chunk.
// A pattern past this length is refused by SQLite, so longer needles are compared in JS alone (same result, slower).
const MAX_LIKE_NEEDLE = 1000;
const likePattern = (needle: string) => `%${needle.replace(/[\\%_]/g, '\\$&')}%`;

/**
 * A literal that every match of `pattern` must contain (case-insensitively, ASCII only), or null when none can be proven.
 * Conservative on purpose: any group, class, alternation or brace gives up, and an atom that may match zero times (`?`, `*`) is dropped.
 * Assumes searchPattern's flags (`i` alone): with `u` or `v`, non-ASCII letters such as U+017F and U+212A also match ASCII ones,
 * which SQLite does not fold, and escapes parse differently.
 */
export function requiredLiteral(pattern: string): string | null {
  if (/[()[\]{}|]/.test(pattern)) return null;
  let best = '', run = '', lastIsLiteral = false;
  const flush = () => { if (run.length > best.length) best = run; run = ''; lastIsLiteral = false; };
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === '\\') {
      const next = pattern[i + 1] ?? '';
      // An escaped punctuation mark is itself; an escaped letter or digit (\d, \w, \x41, \u0041) is not a plain character.
      if (/[\\^$.*+?/-]/.test(next)) { run += next; lastIsLiteral = true; i++; continue; }
      flush();
      if (/[A-Za-z0-9]/.test(next)) while (/[A-Za-z0-9]/.test(pattern[i + 2] ?? '')) i++;
      i++;
    } else if (/[*?]/.test(c)) {
      if (lastIsLiteral) run = run.slice(0, -1); // the atom before may match zero times, so it is not required
      flush();
    } else if (c === '+') {
      flush(); // the atom before is required once, but the next one is not adjacent to it
    } else if (c.charCodeAt(0) >= 0x20 && c.charCodeAt(0) < 0x7f && !/[.^$]/.test(c)) {
      run += c; lastIsLiteral = true;
    } else flush(); // ., ^, $, and non-ASCII characters
  }
  flush();
  return best.length >= 3 ? best : null;
}

/** Every line that contains `text` (case-insensitive, literal), as file:line. Semantic search ranks; this enumerates, for audits like "every reference to src/". */
export function exactMatches(db: Database.Database, repoId: string, text: string, options: ExactOptions = {}): ExactMatch[] {
  const { regex = false, within = '', pathPrefix = '', maxMs = 5000 } = options;
  const generation = activeGeneration(db, repoId);
  if (generation === null || !text) return [];
  // SQLite lower() and LIKE are ASCII-only, so text with other characters skips the SQL filter and is compared in JS alone.
  const ascii = (value: string) => { for (let i = 0; i < value.length; i++) if (value.charCodeAt(i) > 0x7f) return false; return true; };
  const pattern = regex ? searchPattern(text) : null;
  // The SQL filter only drops rows that cannot match: the needle (or a literal every regex match must contain) is a substring of the chunk.
  // Chunks never hold NUL (such files are skipped as binary), where LIKE would stop.
  const literal = pattern ? requiredLiteral(pattern.source) : ascii(text) ? text : null;
  const filter = literal !== null && literal.length <= MAX_LIKE_NEEDLE ? likePattern(literal) : null;
  const rows = db.prepare(`
    SELECT f.path AS path, c.start_line AS startLine, c.safe_text AS safeText
    FROM files f JOIN chunks c ON c.file_id = f.id
    WHERE f.repo_id = ? AND f.generation_id = ? AND (? IS NULL OR c.safe_text LIKE ? ESCAPE '\\') AND (? = '' OR instr(lower(? || f.path), ?) > 0)
    ORDER BY f.path, c.start_line
  `).iterate(repoId, generation, filter, filter, ascii(within) ? within : '', pathPrefix, within) as IterableIterator<{ path: string; startLine: number; safeText: string }>;
  const needle = text.toLocaleLowerCase(), seen = new Set<string>(), found: ExactMatch[] = [];
  let batch: Array<{ path: string; startLine: number; safeText: string }> = [];
  const scan = () => {
    for (const row of batch) {
      const lines = row.safeText.split(/\r?\n/);
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index]!;
        const key = `${row.path}:${row.startLine + index}`;
        // Chunks overlap, so the same line can arrive twice.
        const hit = pattern ? pattern.exec(line)?.[0].toLocaleLowerCase() : line.toLocaleLowerCase().includes(needle) ? needle : undefined;
        if (hit !== undefined && !seen.has(key)) { seen.add(key); found.push({ path: row.path, line: row.startLine + index, text: exactExcerpt(line, hit) }); }
      }
    }
    batch = [];
  };
  const started = performance.now();
  // A pattern can backtrack for minutes inside one exec() call. A vm timeout is what can stop it; the vm is not a security boundary here.
  const step = new Script('scan()'), context = createContext({ scan });
  const runStep = () => {
    try { step.runInContext(context, { timeout: Math.max(1, Math.round(maxMs - (performance.now() - started))) }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw error;
      throw new Error(`Search timed out after ${maxMs}ms; ${regex ? 'simplify the pattern or ' : ''}narrow the query with --path.`, { cause: error });
    }
  };
  for (const row of rows) {
    if (within && !`${pathPrefix}${row.path}`.toLowerCase().includes(within)) continue;
    if (batch.push(row) >= ROWS_PER_STEP) runStep();
  }
  runStep();
  return found;
}

export interface SymbolHit { path: string; startLine: number; endLine: number; name: string; kind: string }

/** Definitions of one kind, optionally narrowed to those whose name or path contains any of `terms`. Answers "list the classes in the backend". */
export function symbolsByKind(db: Database.Database, repoId: string, kind: string, terms: string[]): SymbolHit[] {
  const generation = activeGeneration(db, repoId);
  if (generation === null) return [];
  const narrow = terms.length ? ` AND (${terms.map(() => '(instr(lower(s.name), ?) > 0 OR instr(lower(f.path), ?) > 0)').join(' OR ')})` : '';
  return db.prepare(`
    SELECT f.path AS path, s.start_line AS startLine, s.end_line AS endLine, s.name AS name, s.kind AS kind
    FROM symbols s JOIN files f ON f.id = s.file_id
    WHERE f.repo_id = ? AND f.generation_id = ? AND s.kind = ?${narrow}
    ORDER BY f.path, s.start_line
  `).all(repoId, generation, kind, ...terms.flatMap((term) => [term.toLowerCase(), term.toLowerCase()])) as SymbolHit[];
}
