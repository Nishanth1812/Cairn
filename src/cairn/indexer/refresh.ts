import type Database from 'better-sqlite3';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { applyIndexChanges, backgroundLockPath, clearDeadBackgroundLock, FileLimitExceeded, indexLockPath, INDEX_SCHEMA_VERSION, indexRepository, indexRepositoryLocked, indexWaitBudgetMs, IndexingInProgress, withIndexLock } from './indexer.js';
import { getHeadCommit, getWorkingTreeStatus } from '../core/gitstate/gitRunner.js';
import { computeConfigSig, computeExcludeFileSig, defaultGlobalIgnorePath, gitConfigFiles, gitInfoExcludePath, globalExcludesPath, MAX_CONCURRENT_READS, mapLimited, readCandidate } from './walker.js';
import type { Stats } from 'node:fs';

const PATCH_LIMIT = 200;
export type Refresh = 'fresh' | 'patched' | 'reindexed' | 'none';

/**
 * Stat one indexed path. Only "no such file" means the row is gone; any other failure (EPERM, EBUSY, EACCES) says nothing
 * about the file, so the row is kept and the next lookup tries again rather than dropping searchable content.
 * A symlink counts as gone, as in the walk: following it would index a file outside the repository.
 */
// Synchronous on purpose: a lookup stats every indexed file, and each promise-based lstat cost several times the syscall itself.
// The async form ran at most libuv's four threads at once, so a slow or network file system has at most that much to lose.
function statIndexed(path: string): Stats | 'gone' | 'unknown' {
  try {
    const info = lstatSync(path);
    return info.isFile() ? info : 'gone';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'gone' : 'unknown';
  }
}

/** `stat` that yields null instead of throwing: a missing or unreadable entry reads as "absent". */
function statOrNull(path: string): Stats | null {
  try { return statSync(path); } catch { return null; }
}

function alive(pid: number | undefined): boolean {
  if (!Number.isInteger(pid)) return false;
  try { process.kill(pid!, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

function startBackgroundIndex(db: Database.Database, repoId: string): void {
  if (db.name === ':memory:' || !process.argv[1] || !existsSync(process.argv[1])) return;
  const writerLock = indexLockPath(db.name, repoId);
  try {
    const lock = JSON.parse(readFileSync(writerLock, 'utf8')) as { pid?: number };
    if (alive(lock.pid)) return;
  } catch { /* No active indexer. */ }

  const backgroundLock = backgroundLockPath(db.name, repoId);
  for (let attempt = 0; ; attempt++) {
    try { writeFileSync(backgroundLock, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx' }); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let held: { pid?: number } | undefined;
      try { held = JSON.parse(readFileSync(backgroundLock, 'utf8')) as { pid?: number }; } catch { /* Partial: still being written, or damaged. */ }
      if (alive(held?.pid)) return;
      try {
        // Another process creates the marker and fills it a moment later; only an old unreadable one is damaged.
        if (!held && Date.now() - statSync(backgroundLock).mtimeMs < 5_000) return;
        rmSync(backgroundLock, { force: true });
      } catch (removal) { if ((removal as NodeJS.ErrnoException).code !== 'ENOENT') return; } // held open by another process: it owns the marker
      if (attempt === 3) return;
    }
  }
  try {
    const child = spawn(process.execPath, [process.argv[1]!, 'index', repoId, '--force'], { cwd: dirname(resolve(process.argv[1]!)), detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', () => rmSync(backgroundLock, { force: true }));
    if (child.pid) writeFileSync(backgroundLock, JSON.stringify({ pid: child.pid, at: Date.now() }));
    child.unref();
  } catch (error) {
    rmSync(backgroundLock, { force: true });
    throw error;
  }
}

async function waitForBackgroundExit(db: Database.Database, repoId: string, deadline: number): Promise<void> {
  const lockPath = backgroundLockPath(db.name, repoId);
  while (Date.now() < deadline) {
    let pid: number | undefined;
    try { pid = (JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: number }).pid; } catch { return; }
    if (!alive(pid)) { await clearDeadBackgroundLock(db.name, repoId, (candidate) => alive(candidate)); return; }
    await new Promise(resolve => setTimeout(resolve, Math.min(50, deadline - Date.now())));
  }
  throw new IndexingInProgress('The background index is still finishing.');
}

async function awaitIndex(db: Database.Database, repoId: string, root: string): Promise<void> {
  startBackgroundIndex(db, repoId);
  const waitMs = indexWaitBudgetMs();
  const deadline = Date.now() + waitMs;
  do {
    const state = db.prepare('SELECT active_generation FROM repo_index_state WHERE repo_id = ?').get(repoId) as { active_generation: number | null } | undefined;
    if (state?.active_generation != null) { await waitForBackgroundExit(db, repoId, deadline); return; }
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(50, deadline - Date.now())));
  } while (true);
  throw new IndexingInProgress(`Indexing ${basename(root)} in the background; use grep for now or retry after it finishes.`);
}

/**
 * Bring the active index in line with the disk so a search never answers from stale files.
 * Modified and deleted files are found by stat and patched in place; directory snapshots detect
 * structural and ignore-rule changes when `reindex` is set.
 */
export async function refreshIndex(db: Database.Database, repoId: string, root: string, options: { reindex: boolean; maxFiles?: number; onNotice?: (message: string) => void }): Promise<Refresh> {
  const state = db.prepare('SELECT active_generation, schema_version FROM repo_index_state WHERE repo_id = ?').get(repoId) as { active_generation: number | null; schema_version: number } | undefined;
  if (state?.active_generation == null) {
    if (!options.reindex) return 'none';
    if (db.name === ':memory:') { await indexRepository(db, repoId, root, { maxFiles: options.maxFiles }); return 'reindexed'; }
    await awaitIndex(db, repoId, root);
    return 'reindexed';
  }
  const refreshed = await withIndexLock(db, repoId, () => refreshIndexLocked(db, repoId, root, options), indexWaitBudgetMs());
  // Re-read: the refresh may have swapped the active generation, and the old id has no reference rows.
  const active = (db.prepare('SELECT active_generation FROM repo_index_state WHERE repo_id = ?').get(repoId) as { active_generation: number | null } | undefined)?.active_generation;
  if (options.reindex && db.name !== ':memory:' && active != null && !db.prepare('SELECT 1 FROM reference_index_generations WHERE generation_id = ?').get(active)) startBackgroundIndex(db, repoId);
  return refreshed;
}

/** Best-effort cache write that never stalls or fails a read-only lookup when another process holds the DB write lock. */
function cacheExcludeMetaBestEffort(db: Database.Database, repoId: string, globalPath: string | null, globalEnv: string, configSig: string, fileSig: string): void {
  const prevTimeout = db.pragma('busy_timeout', { simple: true }) as number;
  try {
    db.pragma('busy_timeout = 0');
    db.prepare(`UPDATE repositories SET config_json = json_set(COALESCE(config_json, '{}'), '$.globalExcludePath', ?, '$.globalExcludeEnv', ?, '$.globalExcludeConfigSig', ?, '$.globalExcludeFileSig', ?) WHERE id = ?`)
      .run(globalPath, globalEnv, configSig, fileSig, repoId);
  } catch {
    // Non-fatal: the cache is purely an optimization and will be refreshed on the next unlocked lookup or reindex.
  } finally {
    db.pragma(`busy_timeout = ${Number.isFinite(prevTimeout) ? prevTimeout : 5000}`);
  }
}

async function refreshIndexLocked(db: Database.Database, repoId: string, root: string, options: { reindex: boolean; maxFiles?: number; onNotice?: (message: string) => void }): Promise<Refresh> {
  const state = db.prepare('SELECT active_generation, schema_version, git_head AS gitHead, git_clean AS gitClean FROM repo_index_state WHERE repo_id = ?').get(repoId) as { active_generation: number | null; schema_version: number; gitHead: string | null; gitClean: number } | undefined;
  const generation = state?.active_generation;
  if (generation == null) return 'none';
  // Built by an older extractor: rebuild, or a new kind of symbol stays invisible until its file happens to change.
  if (options.reindex && state?.schema_version !== INDEX_SCHEMA_VERSION) { await indexRepositoryLocked(db, repoId, root, { maxFiles: options.maxFiles }); return 'reindexed'; }

  let structural = false;
  if (options.reindex) {
    const directories = db.prepare('SELECT path, mtime_ms AS mtimeMs, ignore_mtime_ms AS ignoreMtimeMs, ignore_size AS ignoreSize FROM index_directories WHERE generation_id = ?').all(generation) as Array<{ path: string; mtimeMs: number | null; ignoreMtimeMs: number | null; ignoreSize: number | null }>;
    if (!directories.length) structural = true;
    // The first directory that differs settles the answer.
    for (let index = 0; index < directories.length && !structural; index++) {
      const directory = directories[index]!;
      const info = statOrNull(join(root, directory.path));
      const ignore = statOrNull(join(root, directory.path, '.gitignore'));
      if (!info || directory.mtimeMs === null || Math.round(info.mtimeMs) !== directory.mtimeMs || (ignore ? Math.round(ignore.mtimeMs) : null) !== directory.ignoreMtimeMs || (ignore?.size ?? null) !== directory.ignoreSize) structural = true;
    }
    if (!structural) {
      const completed = (db.prepare('SELECT completed_at AS completedAt FROM index_generations WHERE id = ?').get(generation) as { completedAt: string | null } | undefined)?.completedAt;
      const completedMs = completed ? Date.parse(completed) : NaN;
      if (Number.isFinite(completedMs)) {
        // Avoid spawning `git config` on warm lookups: compare stat signatures (covering edits, creates, and deletes)
        // of exclude files and git config files directly; only re-run `git config` if config signatures or env changed.
        const [infoExclude, configFiles] = await Promise.all([gitInfoExcludePath(root), gitConfigFiles(root)]);
        const meta = db.prepare(`SELECT json_type(config_json, '$.globalExcludePath') AS hasPath, json_extract(config_json, '$.globalExcludePath') AS globalPath, json_extract(config_json, '$.globalExcludeEnv') AS globalEnv, json_extract(config_json, '$.globalExcludeConfigSig') AS configSig, json_extract(config_json, '$.globalExcludeFileSig') AS fileSig FROM repositories WHERE id = ?`).get(repoId) as { hasPath: string | null; globalPath: string | null; globalEnv: string | null; configSig: string | null; fileSig: string | null } | undefined;
        const currentEnv = process.env.GIT_CONFIG_GLOBAL ?? '';
        const currentConfigSig = computeConfigSig(configFiles);
        const currentFileSig = computeExcludeFileSig(infoExclude, meta?.globalPath ?? null);
        if (meta?.fileSig && currentFileSig !== meta.fileSig) {
          structural = true;
        } else if (!meta?.fileSig) {
          const candidates = new Set<string>();
          if (infoExclude) candidates.add(infoExclude);
          if (meta?.globalPath) candidates.add(meta.globalPath);
          candidates.add(defaultGlobalIgnorePath());
          for (const excludePath of candidates) {
            const excludeInfo = statOrNull(excludePath);
            if (excludeInfo && excludeInfo.mtimeMs > completedMs) { structural = true; break; }
          }
        }
        if (!structural) {
          const configChanged = !meta?.hasPath || (meta.globalEnv ?? '') !== currentEnv || (meta.configSig ? meta.configSig !== currentConfigSig : configFiles.some((file) => {
            const info = statOrNull(file);
            return Boolean(info && info.mtimeMs > completedMs);
          }));
          if (configChanged) {
            const resolved = await globalExcludesPath(root);
            const resolvedFileSig = computeExcludeFileSig(infoExclude, resolved);
            if ((meta?.hasPath && resolved !== meta.globalPath) || (resolved && (statOrNull(resolved)?.mtimeMs ?? 0) > completedMs)) {
              structural = true;
            } else {
              cacheExcludeMetaBestEffort(db, repoId, resolved, currentEnv, currentConfigSig, resolvedFileSig);
            }
          }
        }
      }
    }
  }
  let limitHit = false;
  if (options.reindex && structural) {
    try {
      await indexRepositoryLocked(db, repoId, root, { patchSmall: true, maxFiles: options.maxFiles });
      return 'reindexed';
    } catch (error) {
      // If the repo grew past maxFiles, still patch already-indexed files below so searches never return stale content (M2).
      if (!(error instanceof FileLimitExceeded)) throw error;
      limitHit = true;
      options.onNotice?.(error.message);
    }
  }

  // On large clean repositories, verify git HEAD + clean tree before statting every file (PERF-05).
  const rows = db.prepare('SELECT id, path, mtime_ms AS mtimeMs, size_bytes AS sizeBytes FROM files WHERE generation_id = ?').all(generation) as Array<{ id: number; path: string; mtimeMs: number; sizeBytes: number }>;
  if (!structural && rows.length > 500 && state?.gitClean === 1 && state.gitHead) {
    try {
      const [head, status] = await Promise.all([getHeadCommit(root), getWorkingTreeStatus(root)]);
      if (head === state.gitHead && status.clean) return 'fresh';
    } catch { /* fall back to per-file stat */ }
  }

  const changed: Array<{ row: (typeof rows)[number]; info: { mtimeMs: number; size: number } }> = [];
  const gone: number[] = [];
  for (const row of rows) {
    const info = statIndexed(join(root, row.path));
    if (info === 'gone') gone.push(row.id);
    else if (info !== 'unknown' && (Math.round(info.mtimeMs) !== row.mtimeMs || info.size !== row.sizeBytes)) changed.push({ row, info });
  }
  if (options.reindex && !limitHit && changed.length + gone.length > PATCH_LIMIT) {
    try {
      await indexRepositoryLocked(db, repoId, root, { patchSmall: true, maxFiles: options.maxFiles });
      return 'reindexed';
    } catch (error) {
      if (!(error instanceof FileLimitExceeded)) throw error;
      options.onNotice?.(error.message);
    }
  }
  if (!changed.length && !gone.length) return 'fresh';

  // A changed file that cannot be read right now keeps its old row; the next lookup sees it as changed again and retries.
  const parsed = await mapLimited(changed, MAX_CONCURRENT_READS, async ({ row, info }) => {
    try { return { row, file: await readCandidate(join(root, row.path), row.path, info) }; }
    catch { return null; }
  });
  const readable = parsed.filter((entry): entry is { row: (typeof rows)[number]; file: Awaited<ReturnType<typeof readCandidate>> } => entry !== null);
  if (!readable.length && !gone.length) return 'fresh';
  const now = new Date().toISOString();
  db.transaction(() => {
    applyIndexChanges(db, repoId, generation, readable.map(({ row, file }) => ({ path: row.path, file, oldId: row.id })), gone, now);
    db.prepare('UPDATE index_generations SET fingerprint = ? WHERE id = ?').run(`patched:${randomUUID()}`, generation);
  }).immediate();
  return 'patched';
}
