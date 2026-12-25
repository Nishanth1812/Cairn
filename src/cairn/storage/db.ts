import Database from 'better-sqlite3';
import { existsSync, mkdirSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { getUserPaths } from '../config/paths.js';

// The CLI waits up to 5 s for the write lock (an indexer may hold it). A hook must not: it runs in the middle of a
// Claude Code turn and degrades to "skip and log" on SQLITE_BUSY instead.
export const CLI_BUSY_TIMEOUT_MS = 5000;
export const HOOK_BUSY_TIMEOUT_MS = 250;
const WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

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
  const path = stateDir === ':memory:' ? stateDir : join(stateDir, 'weft.db');
  const busyTimeoutMs = options.busyTimeoutMs ?? CLI_BUSY_TIMEOUT_MS;
  if (options.readonly) {
    const db = new Database(path, { readonly: true, fileMustExist: true });
    try { db.pragma(`busy_timeout = ${busyTimeoutMs}`); return db; }
    catch (error) { db.close(); throw error; }
  }
  if (path !== ':memory:') mkdirSync(stateDir, { recursive: true, mode: 0o700 }); // holds code excerpts and queries
  const db = new Database(path);
  try {
    db.pragma(`busy_timeout = ${busyTimeoutMs}`);
    db.pragma('foreign_keys = ON');
    if (path !== ':memory:') enableWal(db, busyTimeoutMs);
    db.pragma('synchronous = NORMAL');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function repairCorruptDatabase(stateDir: string, repair = true): Promise<{ integrity: string; backup?: string }> {
  const path = join(stateDir, 'weft.db');
  if (!existsSync(path)) return { integrity: 'missing' };
  let integrity = 'unreadable';
  try { const db = new Database(path, { readonly: true, fileMustExist: true }); try { integrity = db.pragma('quick_check', { simple: true }) as string; } finally { db.close(); } }
  catch (error) {
    // Only a database SQLite calls corrupt is moved aside; a busy or locked one is in use and must stay where it is.
    const code = (error as { code?: string }).code ?? '';
    if (!/^SQLITE_(CORRUPT|NOTADB)/.test(code)) return { integrity: `unreadable (${code || 'unknown'})` };
  }
  if (integrity === 'ok' || !repair) return { integrity };
  const backup = `${path}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  await rename(path, backup);
  await rename(`${path}-wal`, `${backup}-wal`).catch(() => undefined);
  await rename(`${path}-shm`, `${backup}-shm`).catch(() => undefined);
  return { integrity, backup };
}
