// Read-only access to a live or quiet SQLite database, shared by the host readers and the Cairn
// telemetry reader. Nothing here writes to the source database or its directory:
// - A database with no journal/WAL sidecar is opened with SQLite's immutable read-only URI.
// - A database with a live sidecar (-wal, -shm, -journal) is copied with SQLite's online backup API
//   into a private temporary directory, and the copy is opened read-only. The copy includes committed
//   WAL content. The source is opened read-only only for the backup, which may update the transient
//   reader marks in its -shm file; a plain read-only open of a WAL database would create sidecars.
// - Snapshot directories are registered while live and removed on normal exit, SIGINT and SIGTERM
//   (best effort), and orphaned ones older than an hour are swept when a new snapshot starts.
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import type Database from 'better-sqlite3';
import { DataError } from './errors.js';
import { restrictDirectoryToOwnerSync } from '../core/security/windowsAcl.js';

type Db = Database.Database;

const sqliteCode = (error: unknown): string =>
  error instanceof Error && 'code' in error ? String((error as { code?: unknown }).code ?? 'error') : 'error';

// ---------------------------------------------------------------------------
// Read-only opening. Without sidecars, the database file is opened read-only and read directly. With a live sidecar, a consistent point-in-time
// snapshot is taken with SQLite's online backup API into a private temporary
// snapshot directory (never next to the source) and the snapshot is opened
// read-only instead: the main database and WAL are never checkpointed, written or deleted,
// though SQLite may create or update transient reader marks in the source -shm file,
// and a snapshot that cannot be taken or opened fails honestly rather than
// reporting stale data as fresh. The backup includes committed WAL content as
// of the backup transaction, so WAL data is visible and consistent; opening
// the source as immutable would hide that WAL, so the source is opened
// read-only (not immutable) only for the backup, and the standalone snapshot
// is opened immutable read-only. Source changes after the backup are expected
// for a live database and do not invalidate the snapshot.
// ---------------------------------------------------------------------------

const SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

export interface OpenHandle {
  db: Db;
  bytes: number;
  close: () => void;
  verify: () => void;
}

const SNAPSHOT_TIMEOUT_MS = 5 * 60 * 1000;

interface FileStamp {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

const stampOf = (path: string): FileStamp => {
  const stat = statSync(path);
  return { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
};

const stampChanged = (before: FileStamp, after: FileStamp): boolean =>
  before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs;

const cleanupDir = (dir: string | undefined): void => {
  if (dir) {
    liveSnapshots.delete(dir);
    rmSync(dir, { recursive: true, force: true });
  }
};

// Snapshots are full database copies in the temp directory, so a killed process must not leave one
// behind. Each snapshot directory is registered while it is live; a normal exit, SIGINT or SIGTERM
// removes the registered ones (best effort: SIGKILL and power loss cannot be handled), and each new
// snapshot first sweeps prefixed directories left behind by earlier processes that are over an hour old.
export const SNAPSHOT_DIR_PREFIX = 'cairn-sqlite-snap-';
const ORPHAN_SNAPSHOT_MAX_AGE_MS = 60 * 60 * 1000;
const liveSnapshots = new Set<string>();
let snapshotCleanupRegistered = false;

function removeLiveSnapshots(): void {
  for (const dir of [...liveSnapshots]) {
    try { cleanupDir(dir); } catch { /* best effort during exit */ }
  }
}

function registerSnapshotCleanup(): void {
  if (snapshotCleanupRegistered) return;
  snapshotCleanupRegistered = true;
  process.on('exit', removeLiveSnapshots);
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    process.once(signal, () => {
      removeLiveSnapshots();
      process.exit(code);
    });
  }
}

function sweepOrphanSnapshots(now: number = Date.now()): void {
  let names: string[];
  try { names = readdirSync(tmpdir()); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(SNAPSHOT_DIR_PREFIX)) continue;
    const dir = join(tmpdir(), name);
    if (liveSnapshots.has(dir)) continue;
    try {
      if (now - statSync(dir).mtimeMs > ORPHAN_SNAPSHOT_MAX_AGE_MS) rmSync(dir, { recursive: true, force: true });
    } catch { /* another process may be removing it */ }
  }
}

// better-sqlite3 reads SQLITE_USE_URI once, when its addon first loads, and only then enables
// file: URIs. The immutable open below needs them, so this module asks for them before the first
// load. If an earlier load in this process already fixed the setting, the open fails and the
// reader falls back to the backed-up snapshot, which needs no URI support.
async function loadSqlite(): Promise<typeof Database> {
  process.env.SQLITE_USE_URI ??= '1';
  return (await import('better-sqlite3')).default;
}

export async function openReadOnlySqlite(databasePath: string, label: string, hint = ''): Promise<OpenHandle> {
  if (databasePath === ':memory:') throw new DataError(`${label} database path is ":memory:"; there is no local file to read.`);
  if (!existsSync(databasePath)) {
    throw new DataError(
      `No ${label} database found at ${databasePath}. ${hint}`,
    );
  }
  if (SIDECAR_SUFFIXES.some((suffix) => existsSync(`${databasePath}${suffix}`))) return openSnapshotReadOnly(databasePath, label);
  let DatabaseCtor: typeof Database;
  let db: Db;
  let initial: FileStamp;
  try {
    DatabaseCtor = await loadSqlite();
    initial = stampOf(databasePath);
    const uri = `${pathToFileURL(resolve(databasePath)).href}?mode=ro&immutable=1`;
    db = new DatabaseCtor(uri, { readonly: true, fileMustExist: true });
  } catch {
    // Immutable reads are unavailable here (URI support not enabled in this process). A plain
    // read-only open would create -wal/-shm sidecars next to the live file, so use the snapshot.
    return openSnapshotReadOnly(databasePath, label);
  }
  if (SIDECAR_SUFFIXES.some((suffix) => existsSync(`${databasePath}${suffix}`))) {
    db.close();
    // A live sidecar appeared after we checked; fall back to a backed-up snapshot rather than
    // failing or reading a torn immutable file.
    return openSnapshotReadOnly(databasePath, label);
  }
  return {
    db,
    bytes: initial.size,
    close: () => db.close(),
    verify: () => {
      const current = stampOf(databasePath);
      if (stampChanged(initial, current) || SIDECAR_SUFFIXES.some((suffix) => existsSync(`${databasePath}${suffix}`))) {
        throw new DataError(`${label} database at ${databasePath} changed while it was being read; a fresh consistent read is unavailable and its sessions are excluded as unknown.`);
      }
    },
  };
}

async function openSnapshotReadOnly(databasePath: string, label: string): Promise<OpenHandle> {
  let snapshotDir: string | undefined;
  let source: Db | undefined;
  let phase = 'prepare the private snapshot';
  try {
    sweepOrphanSnapshots();
    snapshotDir = mkdtempSync(join(tmpdir(), SNAPSHOT_DIR_PREFIX));
    restrictDirectoryToOwnerSync(snapshotDir);
    liveSnapshots.add(snapshotDir);
    registerSnapshotCleanup();
    const snapshotPath = join(snapshotDir, 'opencode.db');
    const DatabaseCtor = (await import('better-sqlite3')).default;
    // SQLite's online backup API takes a consistent point-in-time snapshot
    // of a live WAL/journal-mode database, including committed WAL content,
    // without checkpointing or changing the main database or WAL. SQLite may
    // create or update transient reader marks in the source -shm file. The
    // source is opened read-only (not immutable, which would hide the WAL)
    // only as the backup source; the standalone backup is then opened
    // read-only and is immune to later source writes.
    phase = 'open the live database read-only';
    source = new DatabaseCtor(databasePath, { readonly: true, fileMustExist: true });
    source.pragma('busy_timeout = 5000');
    const deadline = performance.now() + SNAPSHOT_TIMEOUT_MS;
    phase = 'create the consistent SQLite backup';
    await source.backup(snapshotPath, {
      progress: (): number => {
        if (performance.now() >= deadline) {
          throw new DataError(`${label} database at ${databasePath} could not be snapshotted within ${SNAPSHOT_TIMEOUT_MS / 1000} seconds; its sessions are excluded as unknown.`);
        }
        return 100;
      },
    });
    source.close();
    source = undefined;
    phase = 'open the private snapshot read-only';
    const db = new DatabaseCtor(snapshotPath, { readonly: true, fileMustExist: true });
    if (SIDECAR_SUFFIXES.some((suffix) => existsSync(`${snapshotPath}${suffix}`))) {
      db.close();
      throw new DataError(`${label} database snapshot for ${databasePath} could not be opened without writing next to it; its sessions are excluded as unknown.`);
    }
    const snapshotStamp = stampOf(snapshotPath);
    return {
      db,
      bytes: snapshotStamp.size,
      close: () => {
        try {
          db.close();
        } finally {
          cleanupDir(snapshotDir);
        }
      },
      verify: () => {
        // The snapshot is private and stable; only a change to the snapshot
        // itself (never an expected change to the live source) invalidates it.
        if (stampChanged(snapshotStamp, stampOf(snapshotPath))) {
          throw new DataError(`${label} database snapshot for ${databasePath} changed while it was being read; a fresh consistent read is unavailable and its sessions are excluded as unknown.`);
        }
      },
    };
  } catch (error) {
    try { source?.close(); } catch { /* Preserve the backup error and still remove the private snapshot. */ }
    finally { cleanupDir(snapshotDir); }
    if (error instanceof DataError) throw error;
    throw new DataError(`${label} database at ${databasePath} could not ${phase} (${sqliteCode(error)}: ${error instanceof Error ? error.message : String(error)}); its sessions are excluded as unknown.`);
  }
}
