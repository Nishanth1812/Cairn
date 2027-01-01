import { stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type Database from 'better-sqlite3';
import { databasePath, HOOK_BUSY_TIMEOUT_MS, openDatabase } from '../storage/db.js';
import { hookDatabase, hookGitRoot, logHookFailure, plain, repoFor } from './claude.js';
import { canonicalizePathSync } from '../core/gitstate/gitRoot.js';
import { estimateTokens } from '../core/estimate/tokenEstimator.js';
import { redactSafe } from '../core/security/redactor.js';
import { recordToolCall } from '../telemetry/toolCalls.js';

const MAX_LOCATIONS = 3;
const MAX_TOKENS = 350;
const isIdentifier = (word: string) => /[a-z][A-Z]/.test(word) || word.includes('_') || (/\d/.test(word) && /[A-Za-z]/.test(word));
// Ordinary words that are also file base names in many repos ("index", "config"). A prompt that says "config" does not name config.ts.
const COMMON_NAMES = new Set(['index', 'config', 'configs', 'main', 'utils', 'util', 'types', 'server', 'client', 'model', 'models', 'test', 'tests', 'spec', 'specs', 'readme', 'package', 'common', 'shared', 'helpers', 'helper', 'default', 'defaults', 'errors', 'handler', 'handlers', 'routes', 'router', 'schema', 'schemas', 'setup', 'start', 'status', 'state', 'store', 'command', 'commands', 'hooks', 'tools', 'build', 'output', 'input', 'cache', 'logger', 'logging', 'paths', 'env', 'api', 'app', 'lib', 'src', 'dist', 'docs', 'example', 'examples', 'theme', 'styles', 'assets', 'public', 'tokens', 'token', 'context', 'hook', 'manager', 'service', 'services', 'store', 'value', 'values', 'helpers', 'constants', 'components']);

/** Names a prompt mentions that can be looked up exactly: code identifiers, file names and plain words long enough to be a file's base name. */
export function promptTerms(prompt: string): { identifiers: string[]; files: string[]; words: string[] } {
  const files = [...new Set(prompt.match(/[\w./\\-]+\.[A-Za-z0-9]{1,5}\b/g) ?? [])].map((file) => file.replace(/\\/g, '/'));
  const tokens = [...new Set(prompt.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [])];
  return {
    identifiers: tokens.filter((word) => word.length >= 4 && isIdentifier(word)).slice(0, 12),
    files: files.slice(0, 6),
    words: tokens.filter((word) => word.length >= 5 && !isIdentifier(word) && !COMMON_NAMES.has(word.toLowerCase())).map((word) => word.toLowerCase()).slice(0, 6),
  };
}

/** Points the agent at code the prompt names (symbols, files) so it does not have to remember to ask Cairn. Silent when nothing matches exactly. */
export async function runPromptHook(options: { cwd?: string; stateDir: string; prompt: string }): Promise<string> {
  const prompt = options.prompt.trim();
  if (prompt.length < 15 || prompt.startsWith('/')) return '';
  const { identifiers, files, words } = promptTerms(prompt);
  if (!identifiers.length && !files.length && !words.length) return '';
  const root = await hookGitRoot(resolve(options.cwd ?? process.cwd()));
  if (!root) return '';
  if (!existsSync(databasePath(options.stateDir))) return '';
  const started = Date.now();
  // Lookups only read: a read-only connection never waits for the indexer's write lock.
  const db = openDatabase(options.stateDir, { readonly: true, busyTimeoutMs: HOOK_BUSY_TIMEOUT_MS });
  let found: { repoId: string; text: string } | undefined;
  try {
    const repo = repoFor(db, root);
    if (!repo) return '';
    const generation = (db.prepare('SELECT active_generation AS g FROM repo_index_state WHERE repo_id = ?').get(repo.id) as { g: number | null } | undefined)?.g;
    if (generation == null) return '';
    const hits = new Map<string, { line: string; rank: number }>();
    const add = (key: string, line: string, rank: number) => { if (!hits.has(key)) hits.set(key, { line, rank }); };
    const escapeLike = (value: string) => value.replace(/[\\%_]/g, '\\$&');
    if (identifiers.length) {
      const rows = db.prepare(`SELECT s.name, s.kind, s.start_line AS startLine, s.end_line AS endLine, f.path FROM symbols s JOIN files f ON f.id = s.file_id
        WHERE f.repo_id = ? AND f.generation_id = ? AND s.name COLLATE NOCASE IN (${identifiers.map(() => '?').join(',')}) LIMIT 20`)
        .all(repo.id, generation, ...identifiers) as Array<{ name: string; kind: string; startLine: number; endLine: number; path: string }>;
      for (const row of rows) add(`${row.path}:${row.startLine}`, `${plain(row.path, 200)}:${row.startLine}${row.endLine > row.startLine ? `-${row.endLine}` : ''}  ${plain(row.name, 200)} (${row.kind})`, 0);
    }
    for (const file of files) {
      const path = file.replace(/^\.?\//, '').toLowerCase();
      const escaped = escapeLike(path);
      const rows = db.prepare("SELECT path FROM files WHERE repo_id = ? AND generation_id = ? AND (lower(path) = ? OR lower(path) LIKE '%/' || ? ESCAPE '\\') LIMIT 3").all(repo.id, generation, path, escaped) as Array<{ path: string }>;
      for (const row of rows) add(row.path, plain(row.path, 200), 1);
    }
    // A plain word counts only when exactly one source file has that base name; "index" or "config" would match half the repo.
    for (const word of words) {
      const escaped = escapeLike(word);
      const rows = db.prepare("SELECT path FROM files WHERE repo_id = ? AND generation_id = ? AND path NOT LIKE '%.md' AND (lower(path) LIKE '%/' || ? || '.%' ESCAPE '\\' OR lower(path) LIKE ? || '.%' ESCAPE '\\') LIMIT 2").all(repo.id, generation, escaped, escaped) as Array<{ path: string }>;
      if (rows.length === 1) add(rows[0]!.path, plain(rows[0]!.path, 200), 2);
    }
    const picked = [...hits.values()].sort((a, b) => a.rank - b.rank).slice(0, MAX_LOCATIONS);
    if (!picked.length) return '';
    let list = picked.map((hit) => hit.line).join('\n');
    while (estimateTokens(list) > MAX_TOKENS && picked.length > 1) { picked.pop(); list = picked.map((hit) => hit.line).join('\n'); }
    found = { repoId: repo.id, text: redactSafe(`Cairn matched names in this request:\n${list}`) };
  } finally { db.close(); }
  if (!found) return '';
  let writer: Database.Database | undefined;
  try {
    writer = hookDatabase(options.stateDir);
    await recordHookCall(writer, options.stateDir, { repoId: found.repoId, tool: 'hook_prompt', returnedTokens: estimateTokens(found.text), ms: Date.now() - started });
  } catch (error) { await logHookFailure(options.stateDir, error); }
  finally { writer?.close(); }
  return found.text;
}

const LARGE_READ_BYTES = 32 * 1024;
const MAX_ADVISORIES = 5;
// Binary files are not text lookups: Cairn Context cannot search them, and opening a screenshot is not a sweep.
const BINARY_FILE = /\.(?:png|jpe?g|gif|webp|bmp|ico|svg|pdf)$/i;

// A shell command that searches files: grep, rg, ag, find, findstr or Select-String as the first word of a command (after an optional sudo or xargs), or a file listing piped into Select-String. A pipe filter ("npm test | grep fail") is not a search.
const BASH_SEARCH = /^(?:(?:sudo|xargs)\s+)?(?:e?grep|fgrep|rg|ag|find|findstr|Select-String|sls|(?:Get-ChildItem|gci)\b[^|]*\|\s*(?:Select-String|sls))(?=\s|$)/;
// Shell separators inside quotes are part of a pattern: grep -E "a|b" file.ts is one command on one file.
function splitOutsideQuotes(command: string, separator: RegExp): string[] {
  const masked = command.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, (quoted) => '_'.repeat(quoted.length));
  const parts: string[] = [];
  let from = 0;
  for (const match of masked.matchAll(separator)) { parts.push(command.slice(from, match.index)); from = match.index + match[0].length; }
  parts.push(command.slice(from));
  return parts;
}
const commandsIn = (command: string) => splitOutsideQuotes(command, /&&|\|\||;|\n|\(/g).map((segment) => segment.trim());
const beforePipe = (segment: string) => splitOutsideQuotes(segment, /\|/g)[0]!;

export function isBashSearch(command: string): boolean {
  return commandsIn(command).some((segment) => BASH_SEARCH.test(segment));
}

// "grep -c FAILED /tmp/test.log": a search whose file arguments all lie outside the repo is not a code search Cairn Context could have answered.
export function searchesOutsideRepo(command: string, cwd: string, root: string | null): boolean {
  if (!root) return false;
  const segments = commandsIn(command).filter((segment) => BASH_SEARCH.test(segment));
  return segments.length > 0 && segments.every((segment) => {
    // Words up to the first pipe, without redirections: `grep x file.log | head` searches only file.log.
    const tokens = (beforePipe(segment).match(/"[^"]*"|'[^']*'|\S+/g) ?? []).filter((token) => !/^\d*[<>&]/.test(token));
    const grepLike = /^(?:(?:sudo|xargs)\s+)?(?:e?grep|fgrep|rg|ag)(?=\s|$)/.test(segment);
    // find takes its paths before the first expression; grep, rg and ag take the pattern first, then paths, with flags anywhere.
    // `-e PATTERN` and flag values (`-A 3`) read as extra operands, which can only keep a search eligible for an advisory, never exempt one.
    const words = tokens.slice(1);
    const operands = grepLike ? words.filter((token) => !token.startsWith('-')).slice(1) : words.slice(0, Math.max(0, words.findIndex((token) => /^[-!(]/.test(token)) === -1 ? words.length : words.findIndex((token) => /^[-!(]/.test(token))));
    const paths = operands.map((token) => token.replace(/^["']|["']$/g, ''));
    return paths.length > 0 && paths.every((path) => {
      if (path.startsWith('~')) return true;
      const inside = relative(root, resolve(cwd, path));
      return inside.startsWith('..') || isAbsolute(inside);
    });
  });
}

const BASH_SEARCH_TOOL = 'Bash-search';
const isShell = (tool?: string) => tool === 'Bash' || tool === 'PowerShell';
// A whole-file read of a large file is counted separately for adoption statistics.
const WHOLE_READ_TOOL = 'Read-whole';
const SWEEP_TOOLS = ['Grep', 'Glob', BASH_SEARCH_TOOL, WHOLE_READ_TOOL];

const KEEP_NATIVE = 'Grep/Read stay right for files and lines you already know.';
/** The pattern a search was about to look for, when it can be quoted back safely. */
function searchedFor(tool: string | undefined, command: string, pattern: string | undefined): string | undefined {
  const shell = command.match(/-Pattern\s+(?:"([^"]*)"|'([^']*)'|([^\s|;]+))/) ?? command.match(/\b(?:e?grep|fgrep|rg|ag|findstr|Select-String|sls)\s+(?:-[\w=*.'"-]*\s+(?:\d+\s+)?)*(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([^\s|<>;&-][^\s|<>;&]*))/);
  const term = tool === 'Grep' ? pattern : isShell(tool) ? shell?.slice(1).find((group) => group !== undefined) : undefined;
  if (!term || !/^[^"`$\r\n]{1,80}$/.test(term)) return undefined;
  const converted = term.replaceAll('\\|', '|');
  try { new RegExp(converted); } catch { return undefined; } // grep's basic syntax allows what a regex rejects, such as "split("
  return converted;
}
const advisory = (term: string | undefined) => term
  ? `Use Cairn for this: cairn context search "${term}" --regex lists every match with file and line, and cairn context "<question>" returns ranked code. ${KEEP_NATIVE}`
  : `Use Cairn for this: cairn context "<question>" returns ranked code in one call, and cairn context search "<term>" --exact lists every literal match. ${KEEP_NATIVE}`;
const hasWildcard = (path: string) => /[*?{}\[\]]/.test(path);

async function exactFilePath(path: string | undefined, cwd: string): Promise<boolean> {
  if (!path || hasWildcard(path)) return false;
  const info = await stat(resolve(cwd, path)).catch(() => undefined);
  return !info || info.isFile();
}

async function isBroadSweep(options: { cwd: string; tool?: string; command: string; filePath?: string; ranged?: boolean; path?: string; pattern?: string }, root: string | null, whole: boolean): Promise<boolean> {
  if (options.tool === 'Read') return whole;
  if (options.tool === 'Grep') return !await exactFilePath(options.path, options.cwd);
  if (options.tool === 'Glob') return hasWildcard(options.pattern ?? '') || !await exactFilePath(options.pattern, options.cwd);
  if (!isShell(options.tool) || !isBashSearch(options.command) || searchesOutsideRepo(options.command, options.cwd, root)) return false;
  const segments = commandsIn(options.command).filter((segment) => BASH_SEARCH.test(segment));
  for (const segment of segments) {
    const tokens = (beforePipe(segment).match(/"[^"]*"|'[^']*'|\S+/g) ?? []).filter((token) => !/^\d*[<>&]/.test(token));
    const grepLike = /^(?:(?:sudo|xargs)\s+)?(?:e?grep|fgrep|rg|ag)(?=\s|$)/.test(segment);
    const words = tokens.slice(1).filter((token) => !token.startsWith('-'));
    const paths = grepLike ? words.slice(1) : words.slice(0, Math.max(0, words.findIndex((token) => /^[-!(]/.test(token)) < 0 ? words.length : words.findIndex((token) => /^[-!(]/.test(token))));
    if (!paths.length) return true;
    for (const path of paths) if (hasWildcard(path) || !await exactFilePath(path.replace(/^['"]|['"]$/g, ''), options.cwd)) return true;
  }
  return false;
}

type HookCall = { repoId: string | null; tool: string; session?: string | null; returnedTokens: number; ms: number | null; paths?: string[]; query?: string };
/** Telemetry is best effort: a busy or unavailable database loses one row, logged, and never fails the hook. */
async function recordHookCall(db: Database.Database, stateDir: string, call: HookCall): Promise<void> {
  try {
    recordToolCall(db, { repoId: call.repoId, tool: call.tool, session: call.session ?? null, returnedTokens: call.returnedTokens, ms: call.ms, paths: call.paths, query: call.query });
  } catch (error) { await logHookFailure(stateDir, error); }
}

/** PreToolUse records native lookup telemetry and may offer a few optional, per-session hints in indexed repos. */
export async function runReadNudge(options: { cwd?: string; stateDir: string; filePath?: string; path?: string; pattern?: string; ranged?: boolean; tool?: string; command?: string; session?: string }): Promise<string> {
  const command = options.command ?? '';
  const cwd = resolve(options.cwd ?? process.cwd());
  const binary = BINARY_FILE.test(options.filePath ?? '');
  const lockOrMinified = /(?:lock\.json|\.lock|\.min\.\w+|\.map)$/i.test(options.filePath ?? '');
  const size = options.tool === 'Read' && !binary && !options.ranged && options.filePath && !lockOrMinified ? await stat(resolve(cwd, options.filePath)).then((info) => (info.isFile() ? info.size : 0), () => 0) : 0;
  const whole = size >= LARGE_READ_BYTES;
  const root = await hookGitRoot(cwd);
  const lookup = isShell(options.tool) ? (isBashSearch(command) && !searchesOutsideRepo(command, cwd, root) ? BASH_SEARCH_TOOL : undefined)
    : options.tool === 'Read' ? (binary ? undefined : whole ? WHOLE_READ_TOOL : 'Read')
      : options.tool === 'Grep' || options.tool === 'Glob' ? options.tool : undefined;
  // Most PreToolUse calls (builds, edits, plain commands) are neither a lookup nor a sweep: they return before any database work.
  if (!lookup || !root) return '';
  const sweep = SWEEP_TOOLS.includes(lookup);
  const stateDir = options.stateDir;
  if (!sweep && !existsSync(databasePath(stateDir))) return '';
  const broad = sweep && await isBroadSweep({ cwd, tool: options.tool, command, filePath: options.filePath, ranged: options.ranged, path: options.path, pattern: options.pattern }, root, whole);
  // Where a Read landed, relative to the repo, so stats can tell whether the agent read a file a lookup returned.
  // Canonicalize the file path alongside `hookGitRoot` so Windows junctions and symlinked repo paths still match.
  const relativeRead = options.tool === 'Read' && options.filePath ? relative(root, canonicalizePathSync(resolve(cwd, options.filePath))).split(sep).join('/') : '';
  const readPaths = relativeRead && !relativeRead.startsWith('..') ? [relativeRead] : undefined;
  const term = sweep ? searchedFor(options.tool, command, options.pattern) : undefined;
  let hint = false;
  const db = hookDatabase(stateDir);
  try {
    const repoId = repoFor(db, root)?.id ?? null;
    if (repoId || sweep) await recordHookCall(db, stateDir, { repoId, tool: lookup, session: options.session ?? null, returnedTokens: 0, ms: null, paths: readPaths, query: term === undefined ? undefined : redactSafe(term) });
    // The hint is decided by reads alone, so a busy indexer cannot erase it; the advisory row that caps hints per session is best effort.
    if (broad && options.session && repoId) {
      const indexed = (db.prepare('SELECT active_generation AS generation FROM repo_index_state WHERE repo_id = ?').get(repoId) as { generation: number | null } | undefined)?.generation;
      const count = indexed != null ? (db.prepare("SELECT COUNT(*) AS n FROM tool_calls WHERE session = ? AND tool = 'hook_advisory'").get(options.session) as { n: number }).n : MAX_ADVISORIES;
      if (indexed != null && count < MAX_ADVISORIES) {
        hint = true;
        await recordHookCall(db, stateDir, { repoId, tool: 'hook_advisory', session: options.session, returnedTokens: 0, ms: null });
      }
    }
  } finally { db.close(); }
  return hint ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: advisory(term) } }) : '';
}
