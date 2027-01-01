import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import type Database from 'better-sqlite3';
import { getUserPaths } from '../../config/paths.js';
import { canonicalizePathSync, findGitRootOrDirSync } from '../../core/gitstate/gitRoot.js';
import { databasePath, openDatabase } from '../../storage/db.js';
import { migrate } from '../../storage/migrator.js';
import type { Harness } from '../../integrations/setup.js';

export type Result = { code: number; data?: unknown; warnings?: string[]; errors?: string[]; status?: string };
export class CommandError extends Error { constructor(message: string, readonly exitCode: number) { super(message); } }
export function fail(message: string, code: number): never { throw new CommandError(message, code); }

export const paths = getUserPaths();
export const dbFile = databasePath(paths.state);
export const PRIVATE_DIR = { recursive: true, mode: 0o700 }; // these folders hold code excerpts and queries
export const DEFAULT_HARNESSES: readonly Harness[] = ['claude-code', 'codex', 'opencode'];

let databaseElapsed = 0;
let collectedMigrateWarnings: string[] = [];

export function getDatabaseElapsed(): number { return databaseElapsed; }
export function drainMigrateWarnings(): string[] {
  const warnings = collectedMigrateWarnings;
  collectedMigrateWarnings = [];
  return warnings;
}

export function reportTiming(phase: string, elapsed: number): void {
  if (process.env.CAIRN_TIMING === '1') process.stderr.write(`CAIRN_TIMING ${phase}=${elapsed.toFixed(1)}ms\n`);
}

export function database(required = true): Database.Database {
  if (required && !existsSync(dbFile)) fail('Cairn Context is not initialized. Run `cairn context init` first.', 3);
  const started = performance.now();
  const db = openDatabase(paths.state);
  try {
    migrate(db, undefined, {
      onWarning: (message) => {
        if (!collectedMigrateWarnings.includes(message)) collectedMigrateWarnings.push(message);
      },
    });
    databaseElapsed = performance.now() - started;
  } catch (error) { db.close(); throw error; }
  return db;
}

export const VALUE_FLAGS = new Set(['--name', '--limit', '--budget', '--scope', '--since', '--source', '--harness', '--repo', '--task', '--timeout', '--kind', '--refs', '--query', '--session', '--path']);
export const KNOWN_FLAGS = new Set([...VALUE_FLAGS, '--force', '--repair', '--dry-run', '--yes', '--global', '--suggest', '--uninstall', '--portable', '--exact', '--regex', '--all', '--tool-hints', '--hooks']);

export function validateFlags(args: string[]): void {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') break;
    if (!arg.startsWith('--')) continue;
    if (!KNOWN_FLAGS.has(arg)) fail(`Unknown option: ${arg}`, 2);
    // --refs may stand alone: `search "<symbol>" --refs` takes its symbol from the query words.
    if (VALUE_FLAGS.has(arg) && arg !== '--refs' && (!args[i + 1] || args[i + 1]!.startsWith('--'))) fail(`${arg} requires a value`, 2);
  }
}

/** Everything before a `--`: words after it are a command or query text, never options. */
export function optionsOf(args: string[]): string[] {
  const separator = args.indexOf('--');
  return separator < 0 ? args : args.slice(0, separator);
}

export function option(args: string[], name: string, fallback?: string): string | undefined {
  const at = optionsOf(args).indexOf(name);
  if (at < 0) return fallback;
  const value = args[at + 1];
  if (!value || value.startsWith('--')) fail(`${name} requires a value`, 2);
  return value;
}

export function positional(args: string[]): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    // A valued flag consumes the next word only when it is a value, so `--refs` with no symbol does not swallow `--limit`.
    if (args[i] === '--') return [...values, ...args.slice(i + 1)];
    if (VALUE_FLAGS.has(args[i]!)) { if (args[i + 1] !== undefined && !args[i + 1]!.startsWith('--')) i++; continue; }
    if (!args[i]!.startsWith('--')) values.push(args[i]!);
  }
  return values;
}

export function requireCount(value: string | undefined, label: string, fallback: number): number {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) fail(`${label} must be a positive integer`, 2);
  return number;
}

export const canonicalize = canonicalizePathSync;
export const gitRootOf = findGitRootOrDirSync;

export function repoRow(db: Database.Database, query?: string): { id: string; root_path: string; display_name: string } {
  const root = gitRootOf(process.cwd());
  const rows = db.prepare('SELECT id, root_path, display_name FROM repositories ORDER BY display_name').all() as Array<{ id: string; root_path: string; display_name: string }>;
  const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();
  const same = (a: string, b: string) => norm(a) === norm(b);
  if (!query) {
    const here = rows.find((row) => same(row.root_path, root));
    if (here) return here;
    if (!rows.length) fail('No repositories are registered. Run `cairn context repos register` first.', 3);
    fail(`Current directory is not registered: ${root}. Run from inside a git repo (it is indexed on first use), from a folder that holds git repos to search them all, or register it with \`cairn context repos register\`.`, 3);
  }
  // An exact name or id wins; a case-only match is used only when it is the sole candidate, so "API" never silently picks "api-2" or "Api".
  const exact = rows.find((row) => row.id === query || row.display_name === query || same(row.root_path, resolve(query)) || same(row.root_path, canonicalize(resolve(query))));
  if (exact) return exact;
  const folded = rows.filter((row) => row.display_name.toLowerCase() === query.toLowerCase());
  if (folded.length === 1) return folded[0]!;
  if (folded.length > 1) fail(`Repository name is ambiguous: ${query} matches ${folded.map((row) => row.display_name).join(', ')}. Use the exact name.`, 2);
  fail(`Repository not found: ${query}`, 3);
}

export function allRepos(db: Database.Database) {
  return db.prepare('SELECT id, root_path AS rootPath, display_name AS name, created_at AS registeredAt FROM repositories ORDER BY display_name').all() as Array<{ id: string; rootPath: string; name: string; registeredAt: string }>;
}

export function duration(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const match = /^(\d+)([smhdw])$/i.exec(value);
  if (!match) fail('--since must be a duration such as 7d or 2h', 2);
  const factors: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
  return new Date(Date.now() - Number(match[1]) * factors[match[2]!.toLowerCase()]!).toISOString();
}

export function isHarness(value: string | undefined): value is Harness {
  return ['claude-code', 'codex', 'opencode', 't3'].includes(value ?? '');
}

export function withMigrateWarnings(result: Result): Result {
  const migrateWarnings = drainMigrateWarnings();
  if (!migrateWarnings.length) return result;
  return { ...result, warnings: [...migrateWarnings, ...(result.warnings ?? [])] };
}
