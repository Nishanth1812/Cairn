import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { link, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { orderedFingerprint } from '../core/fingerprint/hasher.js';
import { getHeadCommit, getWorkingTreeStatus } from '../core/gitstate/gitRunner.js';
import { ftsRepoToken } from '../storage/migrator.js';
import { freeSpaceBytes, isStorageError, storageFailure } from '../storage/storageErrors.js';
import { detectLanguage, extractSymbols } from './symbols.js';
import { chunkText } from './chunker.js';
import { buildSearchExtra, buildSearchText } from './searchText.js';
import { referenceSites, WORD } from '../core/referenceSites.js';
import { walkRepository, type CandidateFile, type DirectorySnapshot, type ExcludeMetadata, type PreviousFile } from './walker.js';

export interface IndexSummary {
  generationId: number; files: number; symbols: number; chunks: number; reusedFiles: number; warnings: number;
}

export class IndexingInProgress extends Error {}
export class FileLimitExceeded extends Error {}

export function indexWaitBudgetMs(): number {
  const configured = Number(process.env.CAIRN_INDEX_WAIT_MS ?? 10_000);
  return Number.isFinite(configured) ? Math.max(0, Math.min(60_000, configured)) : 10_000;
}

type StoreStatements = { file: Database.Statement; symbol: Database.Statement; chunk: Database.Statement; meta: Database.Statement };

// Bump when what is stored per file changes (symbol rules, chunking): refreshIndex then rebuilds every repo on its next lookup.
export const INDEX_SCHEMA_VERSION = 12;

function saveDirectories(db: Database.Database, generationId: number, directories: DirectorySnapshot[]): void {
  db.prepare('DELETE FROM index_directories WHERE generation_id = ?').run(generationId);
  const insert = db.prepare('INSERT INTO index_directories (generation_id, path, mtime_ms, ignore_mtime_ms, ignore_size) VALUES (?, ?, ?, ?, ?)');
  for (const directory of directories) insert.run(generationId, directory.path, directory.mtimeMs, directory.ignoreMtimeMs, directory.ignoreSize);
}

function saveGlobalExcludeMeta(db: Database.Database, repoId: string, meta: ExcludeMetadata | undefined): void {
  if (!meta) return;
  db.prepare(`UPDATE repositories SET config_json = json_set(COALESCE(config_json, '{}'), '$.globalExcludePath', ?, '$.globalExcludeEnv', ?, '$.globalExcludeConfigSig', ?, '$.globalExcludeFileSig', ?) WHERE id = ?`)
    .run(meta.globalPath, process.env.GIT_CONFIG_GLOBAL ?? '', meta.configSig, meta.fileSig, repoId);
}

export async function indexRepository(
  db: Database.Database, repoId: string, repoRoot: string, options: { force?: boolean; maxFiles?: number } = {},
): Promise<IndexSummary> {
  // patchSmall: a small change to a ready generation is applied in place, as refresh does, instead of copying every row and
  // recomputing references for the whole repository. `force`, a schema change or more than 200 changed files still rebuild.
  return withIndexLock(db, repoId, () => indexRepositoryLocked(db, repoId, repoRoot, { ...options, patchSmall: true }));
}

/** A lock whose holder has not re-stamped it for this long is presumed dead (hung, or its pid was reused by another process). */
const LOCK_STALE_MS = 15 * 60_000;
/** How often a live holder re-stamps its lock. Stamps are skipped while the event loop is blocked by a synchronous write. */
const LOCK_STAMP_MS = 30_000;

export function indexLockPath(dbName: string, repoId: string): string {
  return `${dbName}.${createHash('sha1').update(repoId).digest('hex')}.index.lock`;
}
export function backgroundLockPath(dbName: string, repoId: string): string {
  return `${dbName}.${createHash('sha1').update(repoId).digest('hex')}.background.lock`;
}

interface LockRecord { pid?: number; at?: number; token?: string }

async function readLock(path: string): Promise<LockRecord | undefined> {
  try { return JSON.parse(await readFile(path, 'utf8')) as LockRecord; } catch { return undefined; }
}

/**
 * Remove a lock only when `shouldRemove` approves the content it holds. The lock is first renamed to a private name, which
 * only one remover can win, so a lock another process creates in the meantime is never deleted by mistake. A claimed lock
 * that does not qualify goes back to its path if nobody has taken the path since. Never throws.
 */
async function removeLockWhen(lockPath: string, shouldRemove: (held: LockRecord | undefined, claimPath: string) => Promise<boolean>): Promise<void> {
  const claim = `${lockPath}.${randomUUID()}.claim`;
  try { await rename(lockPath, claim); } catch { return; } // already gone, or another remover claimed it first
  try {
    if (await shouldRemove(await readLock(claim), claim)) return;
    await link(claim, lockPath).catch(() => undefined);
  } catch { /* best effort: a lock that cannot be inspected is left for its holder or the stale rule */ }
  finally { await rm(claim, { force: true }).catch(() => undefined); }
}

/** Remove this process's background-worker marker once the worker is done. Called from `finally`, so it never throws. */
async function removeOwnBackgroundLock(dbName: string, repoId: string): Promise<void> {
  await removeLockWhen(backgroundLockPath(dbName, repoId), async (held) => held?.pid === process.pid);
}

/** Remove a background-worker marker whose process has exited (the worker is gone and cannot clean up after itself). */
export async function clearDeadBackgroundLock(dbName: string, repoId: string, isAlive: (pid: number) => boolean): Promise<void> {
  await removeLockWhen(backgroundLockPath(dbName, repoId), async (held) => held?.pid === undefined || !isAlive(held.pid));
}

async function stampLock(lockPath: string, token: string): Promise<void> {
  if ((await readLock(lockPath))?.token !== token) return;
  const next = `${lockPath}.${token}.stamp`;
  await writeFile(next, JSON.stringify({ pid: process.pid, at: Date.now(), token }));
  await rename(next, lockPath).catch(() => rm(next, { force: true }));
}

/** Serialize all writes to a repository's active index across processes. */
export async function withIndexLock<T>(db: Database.Database, repoId: string, action: () => Promise<T> | T, waitMs = 30_000): Promise<T> {
  // An in-memory database cannot be shared with another process, so it needs no cross-process lock.
  if (db.name === ':memory:') return action();
  const lockPath = indexLockPath(db.name, repoId);
  const started = Date.now();
  const token = randomUUID();
  let acquired = false;
  while (!acquired) {
    try {
      // 'wx' creates the file only if nothing holds the path, so two creators cannot both acquire.
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now(), token }), { flag: 'wx' });
      acquired = true;
    } catch (error) {
      if (isStorageError(error)) {
        // Remove only a partial lock this attempt may have left (unreadable); a readable one belongs to another process.
        await removeLockWhen(lockPath, async (held) => held === undefined);
        throw storageFailure(dirname(db.name), error, 64 * 1024 * 1024);
      }
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const lock = await readLock(lockPath);
      if (!lock) { // Unreadable: either still being written or damaged. Only a damaged one older than 5 s is removed.
        const age = await stat(lockPath).then(info => Date.now() - info.mtimeMs, () => 0);
        if (age > 5_000) await removeLockWhen(lockPath, async (held) => held === undefined);
      } else {
        let alive = false;
        if (Number.isInteger(lock.pid)) { try { process.kill(lock.pid!, 0); alive = true; } catch (e) { alive = (e as NodeJS.ErrnoException).code === 'EPERM'; } }
        // A live holder is taken over only once its stamp is stale (pid reuse, or a holder that stopped stamping).
        if (!alive || Date.now() - (lock.at ?? 0) > LOCK_STALE_MS) await removeLockWhen(lockPath, async (held) => held?.token === lock.token);
      }
      if (Date.now() - started > waitMs) throw new IndexingInProgress(`Index lock wait expired after ${waitMs}ms.`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  let stamping: Promise<void> = Promise.resolve();
  const stamp = setInterval(() => { stamping = stampLock(lockPath, token).catch(() => undefined); }, LOCK_STAMP_MS);
  stamp.unref();
  try { return await action(); }
  catch (error) { if (isStorageError(error)) throw storageFailure(dirname(db.name), error, 64 * 1024 * 1024); throw error; }
  finally {
    clearInterval(stamp);
    await stamping; // a stamp still in flight would rename itself over the lock after its release
    // Cleanup must not replace the action's result or error, so nothing here may throw.
    await removeLockWhen(lockPath, async (held) => held?.token === token).catch(() => undefined);
    await removeOwnBackgroundLock(db.name, repoId).catch(() => undefined);
  }
}

export async function indexRepositoryLocked(
  db: Database.Database, repoId: string, repoRoot: string, options: { force?: boolean; patchSmall?: boolean; maxFiles?: number },
): Promise<IndexSummary> {
  const now = new Date().toISOString();
  const state = db.prepare('SELECT active_generation, schema_version FROM repo_index_state WHERE repo_id = ?').get(repoId) as { active_generation: number | null; schema_version: number } | undefined;
  const activeId = state?.active_generation ?? null;
  const previousRows = activeId === null ? [] : db.prepare('SELECT id, path, content_hash, mtime_ms, size_bytes FROM files WHERE generation_id = ?').all(activeId) as Array<{ id: number; path: string; content_hash: string; mtime_ms: number; size_bytes: number }>;
  const previousByPath = new Map(previousRows.map((file) => [file.path, file]));
  const previous = new Map<string, PreviousFile>(previousRows.map((file) => [file.path, { mtimeMs: file.mtime_ms, sizeBytes: file.size_bytes, hash: file.content_hash }]));
  let warnings = 0;
  const directories: DirectorySnapshot[] = [];
  let excludeMeta: ExcludeMetadata | undefined;
  const previousPaths = new Set(previousRows.map((file) => file.path));
  const candidates = await walkRepository(repoRoot, options.force || state?.schema_version !== INDEX_SCHEMA_VERSION ? new Map() : previous, () => { warnings++; }, directory => directories.push(directory), (meta) => { excludeMeta = meta; }, previousPaths);
  if (options.maxFiles !== undefined && candidates.length > options.maxFiles) {
    const note = `Index skipped: repository has more than ${options.maxFiles} tracked files (limit ${options.maxFiles}).`;
    db.prepare('UPDATE repositories SET config_json = json_set(config_json, \'$.weftOnboardingNote\', ?) WHERE id = ?').run(note, repoId);
    throw new FileLimitExceeded(note);
  }
  const fingerprintParts = candidates.flatMap(({ path, contentHash }) => [path, contentHash]);
  const rebuildSchema = state !== undefined && state.schema_version !== INDEX_SCHEMA_VERSION;
  const fingerprint = orderedFingerprint(options.force || rebuildSchema ? [...fingerprintParts, `index-schema:${INDEX_SCHEMA_VERSION}`, randomUUID()] : [...fingerprintParts, `index-schema:${INDEX_SCHEMA_VERSION}`]);
  if (!options.force && state?.schema_version === INDEX_SCHEMA_VERSION && activeId !== null) {
    const current = db.prepare('SELECT fingerprint FROM index_generations WHERE id = ?').get(activeId) as { fingerprint: string } | undefined;
    if (current?.fingerprint === fingerprint) {
      // Refresh compares directory mtimes against completed_at; stamping it here stops a no-change index from looking stale forever.
      if (!warnings) db.transaction(() => {
        saveDirectories(db, activeId, directories);
        saveGlobalExcludeMeta(db, repoId, excludeMeta);
        db.prepare('UPDATE index_generations SET completed_at = ? WHERE id = ?').run(new Date().toISOString(), activeId);
      }).immediate();
      const counts = db.prepare('SELECT (SELECT COUNT(*) FROM files WHERE generation_id = ?) files, (SELECT COUNT(*) FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.generation_id = ?) symbols, (SELECT COUNT(*) FROM chunks c JOIN files f ON f.id = c.file_id WHERE f.generation_id = ?) chunks').get(activeId, activeId, activeId) as { files: number; symbols: number; chunks: number };
      return { generationId: activeId, ...counts, reusedFiles: candidates.length, warnings };
    }
    if (options.patchSmall && warnings === 0 && db.prepare('SELECT 1 FROM reference_index_generations WHERE generation_id = ?').get(activeId)) {
      const present = new Set(candidates.map(file => file.path));
      const removed = previousRows.filter(file => !present.has(file.path));
      const changed = candidates.filter(file => !file.unchanged);
      if (removed.length + changed.length <= 200) {
        db.transaction(() => {
          applyIndexChanges(db, repoId, activeId, changed.map(file => ({ path: file.path, file, oldId: previousByPath.get(file.path)?.id })), removed.map(file => file.id), now);
          saveDirectories(db, activeId, directories);
          saveGlobalExcludeMeta(db, repoId, excludeMeta);
          db.prepare('UPDATE index_generations SET fingerprint = ?, completed_at = ? WHERE id = ?').run(fingerprint, new Date().toISOString(), activeId);
        }).immediate();
        const counts = db.prepare('SELECT (SELECT COUNT(*) FROM files WHERE generation_id = ?) files, (SELECT COUNT(*) FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.generation_id = ?) symbols, (SELECT COUNT(*) FROM chunks c JOIN files f ON f.id = c.file_id WHERE f.generation_id = ?) chunks').get(activeId, activeId, activeId) as { files: number; symbols: number; chunks: number };
        return { generationId: activeId, ...counts, reusedFiles: candidates.length - changed.length, warnings };
      }
    }
  }

  const candidateBytes = candidates.reduce((sum, file) => sum + file.sizeBytes, 0);
  const previousBytes = activeId === null ? 0 : (db.prepare('SELECT COALESCE(SUM(size_bytes), 0) AS bytes FROM files WHERE generation_id = ?').get(activeId) as { bytes: number }).bytes;
  const chunkColumns = new Set((db.pragma('table_info(chunks)') as Array<{ name: string }>).map(({ name }) => name));
  const storedTextColumns = ['safe_text', 'search_text', 'path_text', 'symbol_text'].filter((column) => chunkColumns.has(column));
  const textBytes = activeId === null ? 0 : (db.prepare(`SELECT COALESCE(SUM(${storedTextColumns.map((column) => `length(${column})`).join(' + ')}), 0) AS bytes FROM chunks c JOIN files f ON f.id = c.file_id WHERE f.generation_id = ?`).get(activeId) as { bytes: number }).bytes;
  const observedRatio = previousBytes ? Math.max(6, textBytes / previousBytes) : 10;
  const estimatedBytes = Math.max(64 * 1024 * 1024, Math.ceil(candidateBytes * observedRatio + candidates.length * 32 * 1024));
  if (db.name !== ':memory:') {
    const stateDir = dirname(db.name), availableBytes = freeSpaceBytes(stateDir);
    if (availableBytes < estimatedBytes) throw storageFailure(stateDir, new Error('estimated index space exceeds available disk space'), estimatedBytes, availableBytes);
  }

  const insertFile = db.prepare('INSERT INTO files (repo_id, generation_id, path, content_hash, mtime_ms, size_bytes, language, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const insertSymbol = db.prepare('INSERT INTO symbols (file_id, name, kind, start_line, end_line) VALUES (?, ?, ?, ?, ?)');
  const insertChunk = db.prepare('INSERT INTO chunks (file_id, ordinal, start_line, end_line, content_hash, safe_text, search_extra, token_estimate) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const insertFileMeta = db.prepare('INSERT INTO file_search_meta(file_id, path_text, symbol_text) VALUES (?, ?, ?)');
  const chunkInsertTrigger = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'chunks_ai'").get() as { sql: string }).sql;

  // Pre-parse changed files outside the SQLite write transaction to keep the write lock short (PERF-07).
  type ParsedFile = {
    file: CandidateFile;
    language: string | null;
    symbols: ReturnType<typeof extractSymbols>;
    chunks: Array<ReturnType<typeof chunkText>[number] & { searchExtra: string }>;
    pathText: string;
    symbolText: string;
  };
  const parsedChanged: ParsedFile[] = [];
  const reusedCandidates: Array<{ file: CandidateFile; oldId: number; language: string | null }> = [];
  for (const file of candidates) {
    if (!file.unchanged || file.skipped) {
      const language = file.language ?? detectLanguage(file.path) ?? null;
      if (file.skipped) {
        parsedChanged.push({ file, language, symbols: [], chunks: [], pathText: '', symbolText: '' });
      } else {
        const symbols = extractSymbols(file.content, file.path);
        const chunks = chunkText(file.content, symbols).map((chunk) => ({ ...chunk, searchExtra: buildSearchExtra(chunk.safeText) }));
        parsedChanged.push({
          file,
          language,
          symbols,
          chunks,
          pathText: buildSearchText(file.path),
          symbolText: buildSearchText(symbols.map(({ name }) => name).join(' ')),
        });
      }
    } else {
      const old = previousByPath.get(file.path)!;
      reusedCandidates.push({ file, oldId: old.id, language: file.language ?? detectLanguage(file.path) ?? null });
    }
  }
  // Snapshot git clean/HEAD state for large repositories so clean lookups can skip full stat passes (PERF-05).
  let gitHead: string | null = null;
  let gitClean = 0;
  if (candidates.length > 500) {
    try {
      const [head, status] = await Promise.all([getHeadCommit(repoRoot), getWorkingTreeStatus(repoRoot)]);
      gitHead = head;
      gitClean = head && status.clean ? 1 : 0;
    } catch { /* non-git or git unavailable */ }
  }

  let symbolCount = 0;
  let chunkCount = 0;
  let generationId = -1;
  try {
    generationId = db.transaction(() => {
      db.prepare('DELETE FROM index_generations WHERE repo_id = ? AND status IN (\'building\', \'failed\') AND id != COALESCE(?, -1)').run(repoId, activeId);
      const buildingId = Number(db.prepare('INSERT INTO index_generations (repo_id, fingerprint, status, started_at) VALUES (?, ?, \'building\', ?)').run(repoId, fingerprint, now).lastInsertRowid);
      saveDirectories(db, buildingId, directories);
      db.exec('DROP TRIGGER chunks_ai'); // one bulk insert below is faster than a trigger per chunk
      for (const parsed of parsedChanged) {
        const fileId = Number(insertFile.run(repoId, buildingId, parsed.file.path, parsed.file.contentHash, Math.round(parsed.file.mtimeMs), parsed.file.sizeBytes, parsed.language, now).lastInsertRowid);
        if (parsed.file.skipped) continue;
        for (const symbol of parsed.symbols) insertSymbol.run(fileId, symbol.name, symbol.kind, symbol.startLine, symbol.endLine);
        insertFileMeta.run(fileId, parsed.pathText, parsed.symbolText);
        for (const chunk of parsed.chunks) {
          insertChunk.run(fileId, chunk.ordinal, chunk.startLine, chunk.endLine, chunk.contentHash, chunk.safeText, chunk.searchExtra, chunk.tokenEstimate);
        }
        symbolCount += parsed.symbols.length;
        chunkCount += parsed.chunks.length;
      }
      // Copy unchanged files via set-based SQL instead of N+1 per-file selects and inserts (PERF-07, PERF-15).
      if (reusedCandidates.length) {
        db.exec('CREATE TEMP TABLE IF NOT EXISTS _cairn_copy_map (old_id INTEGER PRIMARY KEY, new_id INTEGER NOT NULL); DELETE FROM _cairn_copy_map;');
        const insertMap = db.prepare('INSERT INTO _cairn_copy_map (old_id, new_id) VALUES (?, ?)');
        for (const reused of reusedCandidates) {
          const fileId = Number(insertFile.run(repoId, buildingId, reused.file.path, reused.file.contentHash, Math.round(reused.file.mtimeMs), reused.file.sizeBytes, reused.language, now).lastInsertRowid);
          insertMap.run(reused.oldId, fileId);
        }
        symbolCount += db.prepare('INSERT INTO symbols (file_id, name, kind, start_line, end_line) SELECT m.new_id, s.name, s.kind, s.start_line, s.end_line FROM _cairn_copy_map m JOIN symbols s ON s.file_id = m.old_id ORDER BY s.id').run().changes;
        db.prepare('INSERT INTO file_search_meta (file_id, path_text, symbol_text) SELECT m.new_id, fm.path_text, fm.symbol_text FROM _cairn_copy_map m JOIN file_search_meta fm ON fm.file_id = m.old_id').run();
        chunkCount += db.prepare('INSERT INTO chunks (file_id, ordinal, start_line, end_line, content_hash, safe_text, search_extra, token_estimate) SELECT m.new_id, c.ordinal, c.start_line, c.end_line, c.content_hash, c.safe_text, c.search_extra, c.token_estimate FROM _cairn_copy_map m JOIN chunks c ON c.file_id = m.old_id ORDER BY c.id').run().changes;
        db.exec('DROP TABLE IF EXISTS _cairn_copy_map');
      }
      // Only this generation's text: 'rebuild' would re-read every repository in the database while holding the write lock.
      db.prepare('INSERT INTO chunk_fts(rowid, repo_scope, path_text, symbol_text, search_text) SELECT v.id, v.repo_scope, v.path_text, v.symbol_text, v.search_text FROM files f JOIN chunks c ON c.file_id = f.id JOIN chunk_fts_content v ON v.id = c.id WHERE f.generation_id = ? ORDER BY c.id').run(buildingId);
      db.exec(chunkInsertTrigger);
      populateReferenceEdges(db, buildingId);
      populateReferenceSites(db, buildingId);
      db.prepare('UPDATE index_generations SET status = \'ready\', completed_at = ? WHERE id = ?').run(new Date().toISOString(), buildingId);
      db.prepare('INSERT INTO repo_index_state (repo_id, active_generation, schema_version, updated_at, git_head, git_clean) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(repo_id) DO UPDATE SET active_generation = excluded.active_generation, schema_version = excluded.schema_version, updated_at = excluded.updated_at, git_head = excluded.git_head, git_clean = excluded.git_clean').run(repoId, buildingId, INDEX_SCHEMA_VERSION, new Date().toISOString(), gitHead, gitClean);
      saveGlobalExcludeMeta(db, repoId, excludeMeta);
      db.prepare('DELETE FROM index_generations WHERE repo_id = ? AND id != ?').run(repoId, buildingId);
      return buildingId;
    }).immediate();
  } catch (error) {
    if (isStorageError(error)) throw storageFailure(dirname(db.name), error, estimatedBytes);
    throw error;
  }
  // A checkpoint can fail after the index is committed; the next build can retry it.
  try { db.pragma('wal_checkpoint(TRUNCATE)'); }
  catch { /* A later build retries the checkpoint. */ }
  return { generationId, files: candidates.length, symbols: symbolCount, chunks: chunkCount, reusedFiles: candidates.filter(({ unchanged }) => unchanged).length, warnings };
}

/** Parse one changed file and store its row, symbols and chunks in the given generation. */
export function storeFile(db: Database.Database, repoId: string, generationId: number, file: CandidateFile, now: string, prepared?: StoreStatements): { symbols: number; chunks: number } {
  const statements = prepared ?? {
    file: db.prepare('INSERT INTO files (repo_id, generation_id, path, content_hash, mtime_ms, size_bytes, language, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    symbol: db.prepare('INSERT INTO symbols (file_id, name, kind, start_line, end_line) VALUES (?, ?, ?, ?, ?)'),
    chunk: db.prepare('INSERT INTO chunks (file_id, ordinal, start_line, end_line, content_hash, safe_text, search_extra, token_estimate) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    meta: db.prepare('INSERT INTO file_search_meta(file_id, path_text, symbol_text) VALUES (?, ?, ?)'),
  };
  const language = file.language ?? detectLanguage(file.path);
  const fileId = Number(statements.file.run(repoId, generationId, file.path, file.contentHash, Math.round(file.mtimeMs), file.sizeBytes, language ?? null, now).lastInsertRowid);
  // A skipped file keeps only its row: its stat identity is what refresh compares, and it has no text to search.
  if (file.skipped) return { symbols: 0, chunks: 0 };
  const symbols = extractSymbols(file.content, file.path);
  for (const symbol of symbols) statements.symbol.run(fileId, symbol.name, symbol.kind, symbol.startLine, symbol.endLine);
  const chunks = chunkText(file.content, symbols);
  const pathText = buildSearchText(file.path);
  const symbolText = buildSearchText(symbols.map(({ name }) => name).join(' '));
  statements.meta.run(fileId, pathText, symbolText);
  for (const chunk of chunks) {
    statements.chunk.run(fileId, chunk.ordinal, chunk.startLine, chunk.endLine, chunk.contentHash, chunk.safeText, buildSearchExtra(chunk.safeText), chunk.tokenEstimate);
  }
  return { symbols: symbols.length, chunks: chunks.length };
}

/**
 * A file's symbols keyed by path, name and position among the file's same-named symbols. An edge follows this key from a row
 * that is replaced to the row that replaces it. The order must be the one populateReferenceEdges ranks candidates in.
 */
function keyedSymbols(db: Database.Database, fileId: number, path: string): Array<{ key: string; id: number; name: string }> {
  const seen = new Map<string, number>();
  return (db.prepare('SELECT id, name FROM symbols WHERE file_id = ? ORDER BY start_line, id').all(fileId) as Array<{ id: number; name: string }>).map(({ id, name }) => {
    const position = seen.get(name) ?? 0;
    seen.set(name, position + 1);
    return { key: `${path}\0${name}\0${position}`, id, name };
  });
}

/** Files whose indexed text can mention one of `names`, or undefined for every file of the generation. */
function pathsMentioning(db: Database.Database, repoId: string, generationId: number, names: string[]): string[] | undefined {
  if (names.some(name => !/[\p{L}\p{N}]/u.test(name))) return undefined; // `$` or `_` alone is not a full-text token
  const find = db.prepare('SELECT DISTINCT f.path FROM chunk_fts JOIN chunks c ON c.id = chunk_fts.rowid JOIN files f ON f.id = c.file_id WHERE chunk_fts MATCH ? AND f.generation_id = ?');
  const scope = `repo_scope:${ftsRepoToken(repoId)}`;
  const paths: string[] = [];
  for (let offset = 0; offset < names.length; offset += 40) {
    const terms = names.slice(offset, offset + 40).map(name => `"${name.replaceAll('"', '""')}"`).join(' OR ');
    for (const { path } of find.all(`${scope} AND (${terms})`, generationId) as Array<{ path: string }>) paths.push(path);
  }
  return paths;
}

/**
 * Apply a small refresh inside the caller's transaction, leaving references and ranking edges as a full build would.
 *
 * Only what the change can reach is recomputed:
 * - A file's reference sites depend on its own text and symbols, and on which names are defined anywhere. So another file's
 *   sites change only when a name becomes defined or stops being defined.
 * - A file's edges depend on its own text and on the candidate definitions of each name in it. While every file defines a
 *   name the same number of times, ranking picks the same candidates, so edges into a replaced row move to the new symbol ids.
 *   Otherwise the files that mention the name are recomputed.
 */
export function applyIndexChanges(db: Database.Database, repoId: string, generationId: number, changes: Array<{ path: string; file: CandidateFile | null; oldId?: number }>, removedIds: number[], now: string): void {
  // Any in-place patch invalidates the clean-tree fast-path snapshot so subsequent lookups stat changed files (M1).
  db.prepare('UPDATE repo_index_state SET git_clean = 0 WHERE repo_id = ?').run(repoId);
  const pathOf = db.prepare('SELECT path FROM files WHERE id = ?');
  const incomingTo = db.prepare(`SELECT e.source_symbol_id AS sourceId, sf.path AS sourcePath, e.target_symbol_id AS targetId, e.target_text AS targetText, e.kind, e.confidence
    FROM symbols t JOIN edges e ON e.target_symbol_id = t.id JOIN symbols s ON s.id = e.source_symbol_id JOIN files sf ON sf.id = s.file_id WHERE t.file_id = ?`);
  const ids = [...new Set([...removedIds, ...changes.flatMap(change => change.oldId === undefined ? [] : [change.oldId])])];
  // Read what the deletes will take with them: the symbols of the replaced rows and the edges that point at them.
  const before: ReturnType<typeof keyedSymbols> = [];
  const incoming: Array<{ sourceId: number; sourcePath: string; targetId: number; targetText: string; kind: string; confidence: number }> = [];
  const replaced = new Set<string>();
  for (const id of ids) {
    const { path } = pathOf.get(id) as { path: string };
    replaced.add(path);
    before.push(...keyedSymbols(db, id, path));
    for (const edge of incomingTo.all(id) as typeof incoming) incoming.push(edge);
  }
  const remove = db.prepare('DELETE FROM files WHERE id = ?');
  for (const id of ids) remove.run(id);
  // Between the deletes and the inserts, what is left is what the unchanged files define.
  const elsewhere = new Set((db.prepare('SELECT DISTINCT s.name FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.generation_id = ?').all(generationId) as Array<{ name: string }>).map(({ name }) => name));
  const findFile = db.prepare('SELECT id FROM files WHERE generation_id = ? AND path = ?');
  const after: ReturnType<typeof keyedSymbols> = [];
  const changed: string[] = [];
  for (const { file, path } of changes) {
    if (!file) continue;
    storeFile(db, repoId, generationId, file, now);
    after.push(...keyedSymbols(db, (findFile.get(generationId, path) as { id: number }).id, path));
    if (!file.skipped) changed.push(path);
  }

  const oldKeys = new Map(before.map(symbol => [symbol.id, symbol.key])), newIds = new Map(after.map(symbol => [symbol.key, symbol.id]));
  const keptKeys = new Set(oldKeys.values());
  // Names that some replaced file now defines more or fewer times than before.
  const reshaped = new Set([...before.filter(symbol => !newIds.has(symbol.key)), ...after.filter(symbol => !keptKeys.has(symbol.key))].map(symbol => symbol.name));
  const oldNames = new Set(before.map(symbol => symbol.name)), newNames = new Set(after.map(symbol => symbol.name));
  // Names that became defined, or stopped being defined; always among the reshaped ones.
  const flipped = [...reshaped].filter(name => oldNames.has(name) !== newNames.has(name) && !elsewhere.has(name));

  const mentionReshaped = pathsMentioning(db, repoId, generationId, [...reshaped]);
  const edgePaths = mentionReshaped && new Set([...changed, ...mentionReshaped]);
  if (edgePaths) {
    const restore = db.prepare('INSERT OR IGNORE INTO edges (source_symbol_id, target_symbol_id, target_text, kind, confidence) VALUES (?, ?, ?, ?, ?)');
    for (const edge of incoming) {
      // A replaced or recomputed source gets its edges from populateReferenceEdges; that covers every edge to a reshaped name.
      if (replaced.has(edge.sourcePath) || edgePaths.has(edge.sourcePath) || reshaped.has(edge.targetText)) continue;
      restore.run(edge.sourceId, newIds.get(oldKeys.get(edge.targetId)!), edge.targetText, edge.kind, edge.confidence);
    }
  }
  const edgeList = edgePaths && [...edgePaths];
  if (edgeList && !edgeList.length) return;
  populateReferenceEdges(db, generationId, edgeList);
  if (!db.prepare('SELECT 1 FROM reference_index_generations WHERE generation_id = ?').get(generationId)) return;
  const mentionFlipped = pathsMentioning(db, repoId, generationId, flipped);
  if (!mentionFlipped) return populateReferenceSites(db, generationId);
  const sitePaths = [...new Set([...changed, ...mentionFlipped])];
  for (let offset = 0; offset < sitePaths.length; offset += 200) populateReferenceSites(db, generationId, sitePaths.slice(offset, offset + 200));
}


export function populateReferenceSites(db: Database.Database, generationId: number, paths?: string[]): void {
  const files = db.prepare(`SELECT id, path FROM files WHERE generation_id = ?${paths ? ` AND path IN (${paths.map(() => '?').join(',')})` : ''}`).all(generationId, ...(paths ?? [])) as Array<{ id: number; path: string }>;
  const getSymbols = db.prepare('SELECT name, kind, start_line AS startLine, end_line AS endLine FROM symbols WHERE file_id = ? ORDER BY start_line, id');
  const targetNames = new Set((db.prepare('SELECT DISTINCT s.name FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.generation_id = ?').all(generationId) as Array<{ name: string }>).map(({ name }) => name));
  const getChunks = db.prepare('SELECT start_line AS startLine, safe_text AS safeText FROM chunks WHERE file_id = ? ORDER BY start_line');
  const insert = db.prepare('INSERT OR IGNORE INTO reference_sites (file_id, identifier, line, group_name, symbol_kind, reference_kind, specifier) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const file of files) {
    db.prepare('DELETE FROM reference_sites WHERE file_id = ?').run(file.id);
    const symbols = getSymbols.all(file.id) as Array<{ name: string; kind: string; startLine: number; endLine: number }>;
    const chunks = getChunks.all(file.id) as Array<{ startLine: number; safeText: string }>;
    for (const site of referenceSites(chunks, symbols, detectLanguage(file.path) ?? '', targetNames)) {
      insert.run(file.id, site.identifier, site.line, site.groupName, site.symbolKind, site.referenceKind, site.specifier ?? null);
    }
  }
  if (!paths) db.prepare('INSERT OR IGNORE INTO reference_index_generations(generation_id) VALUES (?)').run(generationId);
}
function sharedDirPrefix(a: string, b: string): number {
  const partsA = a.split('/');
  const partsB = b.split('/');
  const limit = Math.min(partsA.length - 1, partsB.length - 1);
  let shared = 0;
  for (let i = 0; i < limit; i++) {
    if (partsA[i] !== partsB[i]) break;
    shared++;
  }
  return shared;
}

const pathCollator = new Intl.Collator(); // the order of String#localeCompare, without its per-call lookup

export function rankTargetIds(sourceFileId: number, sourcePath: string, candidates: Array<{ id: number; fileId: number; path: string }>): number[] {
  if (candidates.length <= 5) return candidates.map((c) => c.id);
  const sourceDir = sourcePath.slice(0, Math.max(0, sourcePath.lastIndexOf('/')));
  // Keys are computed once per candidate, not on every comparison: a common name can have thousands of candidates.
  return candidates.map((c) => ({
    id: c.id,
    path: c.path,
    otherFile: c.fileId === sourceFileId ? 0 : 1,
    otherDir: c.path.slice(0, Math.max(0, c.path.lastIndexOf('/'))) === sourceDir ? 0 : 1,
    shared: sharedDirPrefix(sourcePath, c.path),
  })).sort((a, b) => a.otherFile - b.otherFile || a.otherDir - b.otherDir || b.shared - a.shared || pathCollator.compare(a.path, b.path))
    .slice(0, 5).map((c) => c.id);
}

function populateReferenceEdges(db: Database.Database, generationId: number, paths?: string[]): void {
  const symbols = db.prepare('SELECT s.id, s.file_id AS fileId, f.path AS path, s.name, s.start_line AS startLine, s.end_line AS endLine FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.generation_id = ? ORDER BY f.path, s.start_line, s.id').all(generationId) as Array<{ id: number; fileId: number; path: string; name: string; startLine: number; endLine: number }>;
  const targets = new Map<string, Array<{ id: number; fileId: number; path: string }>>();
  const byFile = new Map<number, typeof symbols>();
  const pathByFileId = new Map<number, string>();
  for (const symbol of symbols) {
    pathByFileId.set(symbol.fileId, symbol.path);
    const targetList = targets.get(symbol.name) ?? [];
    targetList.push({ id: symbol.id, fileId: symbol.fileId, path: symbol.path });
    targets.set(symbol.name, targetList);
    const fileSymbols = byFile.get(symbol.fileId) ?? [];
    fileSymbols.push(symbol);
    byFile.set(symbol.fileId, fileSymbols);
  }
  type EdgeChunk = { fileId: number; startLine: number; safeText: string };
  const chunks: EdgeChunk[] = [];
  if (paths) {
    for (let offset = 0; offset < paths.length; offset += 200) {
      const batch = paths.slice(offset, offset + 200), placeholders = batch.map(() => '?').join(',');
      db.prepare(`DELETE FROM edges WHERE source_symbol_id IN (SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.generation_id = ? AND f.path IN (${placeholders}))`).run(generationId, ...batch);
      for (const chunk of db.prepare(`SELECT c.file_id AS fileId, c.start_line AS startLine, c.safe_text AS safeText FROM chunks c JOIN files f ON f.id = c.file_id WHERE f.generation_id = ? AND f.path IN (${placeholders}) ORDER BY f.path, c.start_line`).all(generationId, ...batch) as EdgeChunk[]) chunks.push(chunk);
    }
  } else {
    db.prepare('DELETE FROM edges WHERE source_symbol_id IN (SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.generation_id = ?)').run(generationId);
    for (const chunk of db.prepare('SELECT c.file_id AS fileId, c.start_line AS startLine, c.safe_text AS safeText FROM chunks c JOIN files f ON f.id = c.file_id WHERE f.generation_id = ? ORDER BY f.path, c.start_line').all(generationId) as EdgeChunk[]) chunks.push(chunk);
  }
  const insert = db.prepare("INSERT OR IGNORE INTO edges (source_symbol_id, target_symbol_id, target_text, kind, confidence) VALUES (?, ?, ?, 'reference', 1)");
  const counts = new Map<number, Set<number>>();
  const rankedCache = new Map<string, number[]>();
  for (const chunk of chunks) {
    const owners = byFile.get(chunk.fileId) ?? [];
    const sourcePath = pathByFileId.get(chunk.fileId) ?? '';
    const lines = chunk.safeText.split('\n');
    const active: typeof owners = [];
    let nextOwner = 0;
    for (let offset = 0; offset < lines.length; offset++) {
      const line = chunk.startLine + offset;
      while (nextOwner < owners.length && owners[nextOwner]!.startLine <= line) active.push(owners[nextOwner++]!);
      for (let i = active.length - 1; i >= 0; i--) if (active[i]!.endLine < line) active.splice(i, 1);
      const source = active.reduce<(typeof owners)[number] | undefined>((best, symbol) => !best || symbol.endLine - symbol.startLine < best.endLine - best.startLine ? symbol : best, undefined);
      if (!source || (counts.get(source.id)?.size ?? 0) >= 100) continue;
      for (const [name] of lines[offset]!.matchAll(WORD)) {
        const matches = targets.get(name);
        if (!matches?.length) continue;
        const cacheKey = `${chunk.fileId}:${name}`;
        let ranked = rankedCache.get(cacheKey);
        if (!ranked) {
          ranked = rankTargetIds(chunk.fileId, sourcePath, matches);
          rankedCache.set(cacheKey, ranked);
        }
        for (const targetId of ranked) {
          if (targetId === source.id) continue;
          let seen = counts.get(source.id);
          if (!seen) counts.set(source.id, seen = new Set());
          if (seen.size >= 100 || seen.has(targetId)) continue;
          seen.add(targetId);
          insert.run(source.id, targetId, name);
        }
      }
    }
  }
}
