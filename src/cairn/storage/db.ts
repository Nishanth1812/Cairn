import Database from 'better-sqlite3';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { getUserPaths } from '../config/paths.js';
import { restrictDirectoryToOwnerDetached, restrictDirectoryToOwnerSync } from '../core/security/windowsAcl.js';

// The CLI waits up to 5 s for the write lock (an indexer may hold it). A hook must not: it runs in the middle of a
// Claude Code turn and degrades to "skip and log" on SQLITE_BUSY instead.
export const CLI_BUSY_TIMEOUT_MS = 5000;
export const HOOK_BUSY_TIMEOUT_MS = 250;
const WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

/** The single helper for the SQLite database path inside a state directory (keeps the on-disk `weft.db` name for compatibility). */
export function databasePath(stateDir: string = getUserPaths().state): string {
  return stateDir === ':memory:' ? stateDir : join(stateDir, 'weft.db');
}

function enableWal(db: Database.Database, busyTimeoutMs: number): void {
  // SQLite can return SQLITE_BUSY immediately (ignoring busy_timeout) when two openers race switching a fresh DB to WAL.
  const deadline = Date.now() + busyTimeoutMs;
  for (;;) {
    try {
      if (db.pragma('journal_mode', { simple: true }) !== 'wal') db.pragma('journal_mode = WAL');
      return;
    } catch (error) {
      if ((error as { code?: string }).code !== 'SQLITE_BUSY' || Date.now() >= deadline) throw error;
      Atomics.wait(WAIT_BUF, 0, 0, 15);
    }
  }
}

export interface OpenDatabaseOptions {
  busyTimeoutMs?: number;
  /** Read-only opens never write pragmas or migrate; the file must already exist. */
  readonly?: boolean;
}

export function openDatabase(stateDir: string = getUserPaths().state, options: OpenDatabaseOptions = {}): Database.Database {
  const path = databasePath(stateDir);
  const busyTimeoutMs = options.busyTimeoutMs ?? CLI_BUSY_TIMEOUT_MS;
  if (options.readonly) {
    const db = new Database(path, { readonly: true, fileMustExist: true });
    try {
      db.pragma(`busy_timeout = ${busyTimeoutMs}`);
      db.pragma('foreign_keys = ON');
      return db;
    } catch (error) { db.close(); throw error; }
  }
  const isNew = path !== ':memory:' && !existsSync(path);
  if (path !== ':memory:') {
    const dirExisted = existsSync(stateDir);
    mkdirSync(stateDir, { recursive: true, mode: 0o700 }); // holds code excerpts and queries
    if (!dirExisted) {
      if (busyTimeoutMs <= HOOK_BUSY_TIMEOUT_MS) restrictDirectoryToOwnerDetached(stateDir);
      else restrictDirectoryToOwnerSync(stateDir);
    }
  }
  const db = new Database(path);
  try {
    db.pragma(`busy_timeout = ${busyTimeoutMs}`);
    db.pragma('foreign_keys = ON');
    if (isNew) db.pragma('auto_vacuum = INCREMENTAL');
    if (path !== ':memory:') enableWal(db, busyTimeoutMs);
    db.pragma('synchronous = NORMAL');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export interface RepairCheckOptions {
  busyTimeoutMs?: number;
  onProgress?: (sizeBytes: number) => void;
}

export async function repairCorruptDatabase(stateDir: string, repair = true, options: RepairCheckOptions = {}): Promise<{ integrity: string; sizeBytes: number; backup?: string }> {
  const path = databasePath(stateDir);
  if (!existsSync(path)) return { integrity: 'missing', sizeBytes: 0 };
  const sizeBytes = (() => { try { return statSync(path).size; } catch { return 0; } })();
  options.onProgress?.(sizeBytes);
  let integrity = 'unreadable';
  try {
    const db = new Database(path, { readonly: true, fileMustExist: true });
    try {
      db.pragma(`busy_timeout = ${options.busyTimeoutMs ?? CLI_BUSY_TIMEOUT_MS}`);
      integrity = db.pragma('quick_check(1)', { simple: true }) as string;
    } finally { db.close(); }
  } catch (error) {
    // Only a database SQLite calls corrupt is moved aside; a busy or locked one is in use and must stay where it is.
    const code = (error as { code?: string }).code ?? '';
    if (!/^SQLITE_(CORRUPT|NOTADB)/.test(code)) return { integrity: `unreadable (${code || 'unknown'})`, sizeBytes };
  }
  if (integrity === 'ok' || !repair) return { integrity, sizeBytes };
  const backup = `${path}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  await rename(path, backup);
  await rename(`${path}-wal`, `${backup}-wal`).catch(() => undefined);
  await rename(`${path}-shm`, `${backup}-shm`).catch(() => undefined);
  return { integrity, sizeBytes, backup };
}
