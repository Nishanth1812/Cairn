import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { normalizeCanonicalPath } from '../config/paths.js';
import { HOOK_BUSY_TIMEOUT_MS, openDatabase } from '../storage/db.js';
import { migrate } from '../storage/migrator.js';
import { ensureRepoOnboarded } from './auto.js';

export interface WorkspaceRepo { id: string; rootPath: string; name: string }

const SKIP = new Set(['node_modules', 'dist', 'build', 'target', 'vendor']);
// A session start in a big folder must stay fast: the walk stops after this many directory reads or this much time.
export const WORKSPACE_SCAN_LIMITS = { directories: 200, milliseconds: 500 };
const MAX_WORKSPACE_REPOS = 12;

interface ScanBudget { directories: number; deadline: number }

/** Git repositories at most two folders below `dir` (a workspace like Projects/App/{frontend,backend}); stops descending at the first `.git`. */
export function findChildGitRepos(dir: string, depth = 2, budget: ScanBudget = { directories: WORKSPACE_SCAN_LIMITS.directories, deadline: Date.now() + WORKSPACE_SCAN_LIMITS.milliseconds }): string[] {
  if (depth < 1 || budget.directories <= 0 || Date.now() > budget.deadline) return [];
  budget.directories--;
  let names: string[];
  try { names = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !SKIP.has(entry.name)).map((entry) => entry.name); } catch { return []; }
  return names.flatMap((name) => {
    const child = join(dir, name);
    return existsSync(join(child, '.git')) ? [child] : findChildGitRepos(child, depth - 1, budget);
  });
}

/**
 * Registers every child repo of a non-git folder. Indexing is never started from here: the caller decides (the hook passes
 * `spawnIndex: false`, and the first lookup in each repo indexes it).
 */
export async function onboardWorkspace(db: Database.Database, dir: string, options: { spawnIndex?: boolean; stateDir?: string; busyTimeoutMs?: number } = {}): Promise<WorkspaceRepo[]> {
  const found: WorkspaceRepo[] = [];
  for (const child of findChildGitRepos(dir).slice(0, MAX_WORKSPACE_REPOS)) {
    // Already registered repositories are used even when automatic registration is off.
    const known = db.prepare('SELECT id, root_path AS rootPath, display_name AS name FROM repositories WHERE lower(root_path) = lower(?)').get(await normalizeCanonicalPath(child)) as WorkspaceRepo | undefined;
    if (known) { found.push(known); continue; }
    // The registered row is found by the id onboarding returns: its root_path is the canonical path, which can differ from `child` (symlinks, 8.3 short names).
    const onboarded = await ensureRepoOnboarded(child, { spawnIndex: options.spawnIndex ?? false, stateDir: options.stateDir, busyTimeoutMs: options.busyTimeoutMs });
    const row = 'id' in onboarded ? db.prepare('SELECT id, root_path AS rootPath, display_name AS name FROM repositories WHERE id = ?').get(onboarded.id) as WorkspaceRepo | undefined : undefined;
    if (row) found.push(row);
  }
  return found;
}

/** One-line session-start note for a non-git folder that holds repos; empty when it holds none. Used by the hook: no indexer is spawned. */
export async function workspaceHint(dir: string, stateDir: string): Promise<string> {
  if (!findChildGitRepos(dir).length) return '';
  const db = openDatabase(stateDir, { busyTimeoutMs: HOOK_BUSY_TIMEOUT_MS });
  try {
    migrate(db, undefined, { vacuum: false });
    const repos = await onboardWorkspace(db, dir, { spawnIndex: false, stateDir, busyTimeoutMs: HOOK_BUSY_TIMEOUT_MS });
    return repos.length ? `Workspace of ${repos.length} repos (${repos.map((repo) => repo.name).join(', ')}). Run cairn context "<question>" inside each repo before Grep/Glob/Read.` : '';
  } finally { db.close(); }
}
