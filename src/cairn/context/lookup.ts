import type Database from 'better-sqlite3';
import { performance } from 'node:perf_hooks';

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

/** Every line that contains `text` (case-insensitive, literal), as file:line. Semantic search ranks; this enumerates, for audits like "every reference to src/". */
export function exactMatches(db: Database.Database, repoId: string, text: string, regex = false, maxMs = 5000): ExactMatch[] {
  const generation = activeGeneration(db, repoId);
  if (generation === null || !text) return [];
  // SQLite lower() is ASCII-only, so skip the SQL prefilter for non-ASCII literals and filter with JS locale-aware case folding.
  let asciiOnly = true;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x7f) { asciiOnly = false; break; }
  const statement = db.prepare(`
    SELECT f.path AS path, c.start_line AS startLine, c.safe_text AS safeText
    FROM chunks c JOIN files f ON f.id = c.file_id
    WHERE f.repo_id = ? AND f.generation_id = ? AND (? IS NULL OR instr(lower(c.safe_text), lower(?)) > 0)
    ORDER BY f.path, c.start_line
  `);
  // Agents carry grep's "a\|b" habit over; read it as alternation unless the pattern already uses a bare "|".
  const pattern = regex ? new RegExp(/(^|[^\\])\|/.test(text) ? text : text.replaceAll('\\|', '|'), 'i') : null;
  const needle = text.toLocaleLowerCase(), seen = new Set<string>(), found: ExactMatch[] = [];
  const started = performance.now();
  let scanned = 0;
  for (const row of statement.iterate(repoId, generation, regex || !asciiOnly ? null : text, text) as IterableIterator<{ path: string; startLine: number; safeText: string }>) {
    if (++scanned % 250 === 0 && performance.now() - started > maxMs) {
      throw new Error(`Search timed out after ${Math.round(performance.now() - started)}ms; narrow the query with --path.`);
    }
    const lines = row.safeText.split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      if (regex && index % 50 === 0 && performance.now() - started > maxMs) {
        throw new Error(`Regex search timed out after ${Math.round(performance.now() - started)}ms; simplify the pattern or narrow with --path.`);
      }
      const line = lines[index]!;
      const key = `${row.path}:${row.startLine + index}`;
      // Chunks overlap, so the same line can arrive twice.
      const hit = pattern ? pattern.exec(line)?.[0].toLocaleLowerCase() : line.toLocaleLowerCase().includes(needle) ? needle : undefined;
      if (hit !== undefined && !seen.has(key)) { seen.add(key); found.push({ path: row.path, line: row.startLine + index, text: exactExcerpt(line, hit) }); }
    }
  }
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
