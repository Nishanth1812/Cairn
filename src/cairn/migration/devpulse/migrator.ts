import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { getUserPaths } from '../../config/paths.js';
import { redactSafe } from '../../core/security/redactor.js';
import { saveCheckpoint } from '../../memory/taskManager.js';
import { openDatabase } from '../../storage/db.js';
import { migrate } from '../../storage/migrator.js';

export interface MigrationReport {
  sourcePath: string;
  imported: number;
  skipped: number;
  warnings: string[];
  dryRun: boolean;
}

/** Notes larger than this are cut at a UTF-8 boundary and marked `truncated: true` in the stored payload. */
export const NOTE_LIMIT_BYTES = 16 * 1024;
const NOTE_FINDING_LINES = 20;
const NOTE_FINDING_CHARS = 300;

const digest = (content: string | Buffer) => createHash('sha256').update(content).digest('hex');
const stableId = (value: string) => createHash('sha256').update(value).digest('hex');

function sourceDirectory(sourcePath?: string): string {
  const configured = sourcePath ?? process.env.DEVPULSE_CONFIG ?? join(homedir(), '.devpulse');
  const resolved = resolve(configured);
  return basename(resolved).toLowerCase() === 'config.toml' ? join(resolved, '..') : resolved;
}

// ---- Minimal TOML reader -------------------------------------------------
// Only what DevPulse's config needs: table headers ([x] and [[x]]), string values in basic ("...") or
// literal ('...') form, and single-line arrays of strings. Everything else is ignored, never guessed at.

const TOML_ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', b: '\b', t: '\t', n: '\n', f: '\f', r: '\r' };

/** Reads a quoted string starting at `start`. Returns the decoded value and the index just past the closing quote. */
function readString(text: string, start: number): { value: string; end: number } | undefined {
  const quote = text[start];
  if (quote === "'") {
    const close = text.indexOf("'", start + 1);
    return close < 0 ? undefined : { value: text.slice(start + 1, close), end: close + 1 };
  }
  if (quote !== '"') return undefined;
  let value = '';
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') return { value, end: i + 1 };
    if (ch !== '\\') { value += ch; continue; }
    const next = text[i + 1] ?? '';
    const width = next === 'u' ? 4 : next === 'U' ? 8 : 0;
    const hex = width ? text.slice(i + 2, i + 2 + width) : '';
    const code = width && /^[0-9a-fA-F]+$/.test(hex) && hex.length === width ? parseInt(hex, 16) : -1;
    if (code >= 0 && code <= 0x10ffff) { value += String.fromCodePoint(code); i += 1 + width; continue; }
    if (TOML_ESCAPES[next] !== undefined) { value += TOML_ESCAPES[next]; i++; continue; }
    // Not a TOML escape (for example an unquoted Windows path): keep the backslash as written.
    value += ch;
  }
  return undefined;
}

function parseValue(text: string): string | string[] | undefined {
  const source = text.trim();
  if (source.startsWith('"') || source.startsWith("'")) return readString(source, 0)?.value;
  if (!source.startsWith('[')) return undefined;
  const items: string[] = [];
  let position = 1;
  for (;;) {
    while (/[\s,]/.test(source[position] ?? '')) position++;
    if (source[position] === ']') return items;
    const item = readString(source, position);
    if (!item) return undefined;
    items.push(item.value);
    position = item.end;
  }
}

const unquoteKey = (key: string) => (key.length >= 2 && /^(["']).*\1$/.test(key) ? key.slice(1, -1) : key);

interface TomlTable { name: string; array: boolean; values: Map<string, string | string[]> }

function parseTomlTables(text: string): TomlTable[] {
  const tables: TomlTable[] = [{ name: '', array: false, values: new Map() }];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      const header = /^\[\[?\s*("[^"]*"|'[^']*'|[^\]]+?)\s*\]\]?/.exec(line);
      tables.push({ name: unquoteKey(header?.[1]?.trim() ?? ''), array: line.startsWith('[['), values: new Map() });
      continue;
    }
    const pair = /^("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (!pair) continue;
    const value = parseValue(pair[2]!);
    if (value !== undefined) tables.at(-1)!.values.set(unquoteKey(pair[1]!), value);
  }
  return tables;
}

/**
 * Reads repository roots from DevPulse's config. Only `path` inside `[[repositories]]` entries counts,
 * plus `repositories = ["..."]` at the top level. Other tables, such as `[settings]`, are never read as repos.
 */
export function readDevPulseRepositories(text: string): { repositories: Array<{ name?: string; path: string }>; warnings: string[] } {
  const tables = parseTomlTables(text);
  const warnings: string[] = [];
  const found: Array<{ name?: string; path: string }> = [];
  for (const table of tables) {
    if (!table.array || (table.name !== 'repositories' && table.name !== 'repository')) continue;
    const path = table.values.get('path');
    const name = table.values.get('name');
    if (typeof path === 'string' && path.trim()) found.push({ name: typeof name === 'string' ? name : undefined, path: path.trim() });
    else warnings.push(`A [[${table.name}]] entry in config.toml has no path and was skipped.`);
  }
  const listed = tables[0]!.values.get('repositories') ?? tables[0]!.values.get('repos');
  if (Array.isArray(listed)) for (const path of listed) if (path.trim()) found.push({ path: path.trim() });
  const unique = new Map<string, { name?: string; path: string }>();
  for (const repo of found) {
    const resolved = resolve(repo.path);
    if (!unique.has(resolved.toLowerCase())) unique.set(resolved.toLowerCase(), { ...repo, path: resolved });
  }
  return { repositories: [...unique.values()], warnings };
}

// ---- Notes ----------------------------------------------------------------

function capUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return { text, truncated: false };
  // Step back to a character boundary so a multi-byte character is never split.
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return { text: bytes.subarray(0, end).toString('utf8'), truncated: true };
}

/** Builds the stored payload and the summary findings for one DevPulse note. */
export function prepareNote(title: string, content: string): { payload: string; truncated: boolean; findings: string[] } {
  const capped = capUtf8(content, NOTE_LIMIT_BYTES);
  const findings = content.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, NOTE_FINDING_LINES).map((line) => line.slice(0, NOTE_FINDING_CHARS));
  return { payload: JSON.stringify({ source: 'devpulse-import', title, content: capped.text, truncated: capped.truncated }), truncated: capped.truncated, findings };
}

// ---- Filesystem helpers -----------------------------------------------------

async function readOptional(path: string): Promise<string | undefined> {
  try { return await readFile(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then((item) => item.isDirectory(), () => false);
}

/** Writes via a temporary file and rename so a reader never sees a half-written file. */
async function writeAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, content, 'utf8');
  await rename(temporary, path);
}

/**
 * Picks where DevPulse goals go and writes them when needed. Idempotent: identical content already on disk
 * is reused, so a retry after a crash never produces a second copy.
 */
async function placeIntent(directory: string, goals: string, dryRun: boolean): Promise<string> {
  const hash = digest(goals);
  const target = join(directory, 'intent.md');
  const current = await readOptional(target);
  if (current === undefined) { if (!dryRun) await writeAtomic(target, goals); return target; }
  if (digest(current) === hash) return target;
  const alternate = join(directory, 'intent.devpulse.md');
  const existing = await readOptional(alternate);
  if (existing === undefined || digest(existing) !== hash) { if (!dryRun) await writeAtomic(alternate, goals); }
  return alternate;
}

/** `name`, then `name-2`, `name-3`, ... the same scheme auto-onboarding uses. Updates `taken` in place. */
function uniqueName(base: string, taken: Set<string>): string {
  let name = base;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base}-${n}`;
  taken.add(name.toLowerCase());
  return name;
}

// ---- Migration --------------------------------------------------------------

export async function migrateDevPulse(options: { sourcePath?: string; dryRun?: boolean } = {}): Promise<MigrationReport> {
  const source = sourceDirectory(options.sourcePath);
  const dryRun = options.dryRun ?? false;
  const report: MigrationReport = { sourcePath: source, imported: 0, skipped: 0, warnings: [], dryRun };

  const configPath = join(source, 'config.toml');
  const config = await readOptional(configPath);
  if (config === undefined) report.warnings.push(`Missing ${configPath}`);
  const goals = await readOptional(join(source, 'goals.md'));

  const notesDirectory = join(source, 'notes');
  const noteNames = await readdir(notesDirectory).then(
    (names) => names.filter((name) => name.toLowerCase().endsWith('.md')).sort(),
    (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return [] as string[]; throw error; },
  );
  const notes: Array<{ file: string; content: string }> = [];
  for (const file of noteNames) notes.push({ file, content: (await readFile(join(notesDirectory, file), 'utf8')) });

  const parsed = config === undefined ? { repositories: [], warnings: [] } : readDevPulseRepositories(config);
  if (config !== undefined) report.warnings.push(...parsed.warnings);
  if (config !== undefined && !parsed.repositories.length) report.warnings.push('No repositories were found in config.toml.');
  const repositories: Array<{ name: string; path: string }> = [];
  for (const repo of parsed.repositories) {
    if (await isDirectory(repo.path)) repositories.push({ name: repo.name?.trim() || basename(repo.path), path: repo.path });
    else report.warnings.push(`Skipped repository ${repo.path}: the folder does not exist.`);
  }

  const paths = getUserPaths();
  const dbPath = join(paths.state, 'weft.db');
  const db = dryRun
    ? (await stat(dbPath).then(() => new Database(dbPath, { readonly: true, fileMustExist: true }), () => { const memory = new Database(':memory:'); migrate(memory); return memory; }))
    : openDatabase(paths.state);
  try {
    if (!dryRun) migrate(db);
    const ledger = db.prepare('SELECT 1 FROM migration_ledger WHERE source_type = ? AND source_key = ?');
    const seen = (key: string) => Boolean(ledger.get('devpulse', key));
    const sourceKey = (key: string, hash: string) => `${source}:${key}:${hash}`;
    const insertRepo = db.prepare('INSERT OR IGNORE INTO repositories (id, root_path, display_name, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)');
    const insertLedger = db.prepare('INSERT INTO migration_ledger (source_type, source_key, imported_at, target_table, target_id) VALUES (?, ?, ?, ?, ?)');
    const insertTask = db.prepare('INSERT OR IGNORE INTO tasks (id, repo_id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
    const existingRepos = db.prepare('SELECT id, root_path, display_name FROM repositories').all() as Array<{ id: string; root_path: string; display_name: string }>;
    const takenNames = new Set(existingRepos.map((repo) => repo.display_name.toLowerCase()));
    const registeredPaths = new Set(existingRepos.map((repo) => repo.root_path.toLowerCase()));
    // Repositories a note may attach to: those already registered plus those this run registers.
    const available: Array<{ id: string; displayName: string; sourceName: string }> = existingRepos.map((repo) => ({ id: repo.id, displayName: repo.display_name, sourceName: repo.display_name }));
    const now = new Date().toISOString();
    const configHash = config === undefined ? '' : digest(config);

    const apply = () => {
      for (const repo of repositories) {
        const entryKey = sourceKey(`config.toml:${repo.path}`, configHash);
        if (seen(entryKey) || registeredPaths.has(repo.path.toLowerCase())) { report.skipped++; continue; }
        const name = uniqueName(repo.name, takenNames);
        const id = stableId(`devpulse:${repo.path}`);
        if (!dryRun) {
          // A zero-row insert means the repo did not land, so no ledger row: a later run may still import it.
          if (insertRepo.run(id, repo.path, name, now, now).changes === 0) {
            report.warnings.push(`Could not register ${repo.path}: it clashes with an existing repository id.`);
            continue;
          }
          insertLedger.run('devpulse', entryKey, now, 'repositories', id);
        }
        report.imported++;
        available.push({ id, displayName: name, sourceName: repo.name });
      }

      for (const note of notes) {
        const title = basename(note.file, '.md');
        const stem = title.toLowerCase();
        // Display names are unique, so an exact match wins. The DevPulse name is only a fallback, which keeps
        // a rerun (where registered repos only know their display names) consistent with the first run.
        const byDisplayName = available.filter((repo) => repo.displayName.toLowerCase() === stem);
        const matches = byDisplayName.length ? byDisplayName : available.filter((repo) => repo.sourceName.toLowerCase() === stem);
        if (matches.length !== 1) {
          report.skipped++;
          report.warnings.push(matches.length
            ? `Note ${note.file} was not imported: it matches ${matches.length} registered repositories.`
            : `Note ${note.file} was not imported: no registered repository is named ${title}. Register it and rerun the migration.`);
          continue;
        }
        const repo = matches[0]!;
        const key = `notes/${note.file}`;
        const hash = digest(note.content);
        const entryKey = sourceKey(key, hash);
        if (seen(entryKey)) { report.skipped++; continue; }
        const prepared = prepareNote(title, note.content);
        if (prepared.truncated) report.warnings.push(`Note ${note.file} is larger than ${NOTE_LIMIT_BYTES / 1024} KB: the stored copy was truncated and marked truncated.`);
        report.imported++;
        if (dryRun) continue;
        const taskId = stableId(`devpulse-task:${key}:${hash}`);
        insertTask.run(taskId, repo.id, redactSafe(`Imported DevPulse note: ${title}`), 'complete', now, now);
        // The import is a checkpoint like any other, so `task resume` reads it and saveCheckpoint redacts it.
        const checkpoint = saveCheckpoint(db, {
          taskId,
          // Imported notes are not tied to a working tree, so this value never matches a real fingerprint.
          workingTreeFingerprint: `devpulse-import:${hash}`,
          objective: title,
          status: 'complete',
          findings: prepared.findings.map((text) => ({ text, evidence: [] })),
          decisions: [],
          verification: [],
          nextAction: '',
          importedNotePayload: prepared.payload,
        });
        insertLedger.run('devpulse', entryKey, now, 'checkpoints', checkpoint.id);
      }
    };
    if (dryRun) apply();
    else db.transaction(apply).immediate();

    // The goals file is written only after the database commit, so a failed run leaves no intent file behind.
    if (goals !== undefined) {
      const goalsKey = sourceKey('goals.md', digest(goals));
      if (seen(goalsKey)) report.skipped++;
      else {
        const destination = await placeIntent(paths.instructions, goals, dryRun);
        if (!dryRun) insertLedger.run('devpulse', goalsKey, now, 'intent', destination);
        report.imported++;
      }
    }
  } finally { db.close(); }
  return report;
}
