import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { loadConfig } from '../config/manager.js';
import { databasePath, openDatabase } from './db.js';
import { migrate } from './migrator.js';

// Housekeeping that keeps the state directory bounded. It runs at most once a day, detached from the hook that asked for it,
// and is shared by `cairn context clean` (see runMaintenance) so both paths prune the same things.
export const MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const CHECKPOINT_FILE_CAP = 200;
const KEEP_CORRUPT_BACKUPS = 2;
const STALE_LOCK_MS = 24 * 60 * 60 * 1000;
const STALE_SWEEP_GATE_MS = 7 * 24 * 60 * 60 * 1000;
const STAMP_FILE = 'maintenance.json';
const MAINTENANCE_BUSY_TIMEOUT_MS = 1000;

export interface MaintenanceReport {
  toolCallsPruned: number;
  feedbackPruned: number;
  checkpointsCapped: number;
  corruptBackupsRemoved: number;
  lockFilesRemoved: number;
  sweepGateFilesRemoved: number;
  repoStampsRemoved: number;
  incrementalVacuum: 'ok' | 'skipped';
  walCheckpoint: 'truncated' | 'busy' | 'skipped';
}

export interface MaintenanceOptions {
  now?: number;
  retentionDays?: number;
  /** Skips the filesystem sweep (used by tests that only want the database part). */
  filesystem?: boolean;
}

const cutoff = (now: number, days: number) => new Date(now - days * 24 * 60 * 60 * 1000).toISOString();

function pruneTelemetry(db: Database.Database, now: number, days: number): Pick<MaintenanceReport, 'toolCallsPruned' | 'feedbackPruned'> {
  const limit = cutoff(now, days);
  return db.transaction(() => ({
    toolCallsPruned: db.prepare('DELETE FROM tool_calls WHERE observed_at < ?').run(limit).changes,
    // Open reports stay until someone resolves them; resolved ones age out with the rest of the telemetry.
    feedbackPruned: db.prepare('DELETE FROM lookup_feedback WHERE resolved_at IS NOT NULL AND resolved_at < ?').run(limit).changes,
  }))();
}

/** Caps the changedFiles list of checkpoints written before the hook started capping them. */
function capCheckpointFiles(db: Database.Database): number {
  const rows = db.prepare('SELECT id, payload_json AS payload FROM checkpoints WHERE length(payload_json) > 4096').all() as Array<{ id: string; payload: string }>;
  let capped = 0;
  db.transaction(() => {
    for (const row of rows) {
      let payload: { decisions?: unknown };
      try { payload = JSON.parse(row.payload) as { decisions?: unknown }; } catch { continue; }
      if (!Array.isArray(payload.decisions)) continue;
      let changed = false;
      payload.decisions = payload.decisions.map((decision) => {
        if (typeof decision !== 'string') return decision;
        try {
          const details = JSON.parse(decision) as { changedFiles?: unknown; changedCount?: unknown };
          if (!Array.isArray(details.changedFiles) || details.changedFiles.length <= CHECKPOINT_FILE_CAP) return decision;
          changed = true;
          return JSON.stringify({ ...details, changedCount: details.changedCount ?? details.changedFiles.length, changedFiles: details.changedFiles.slice(0, CHECKPOINT_FILE_CAP) });
        } catch { return decision; }
      });
      if (changed) { db.prepare('UPDATE checkpoints SET payload_json = ? WHERE id = ?').run(JSON.stringify(payload), row.id); capped++; }
    }
  })();
  return capped;
}

function pidAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } // exists, owned by someone else
}

function removeCorruptBackups(stateDir: string): number {
  // "weft.db.corrupt-<ISO time>" plus its -wal and -shm files; the newest KEEP_CORRUPT_BACKUPS are kept for inspection.
  const bases = [...new Set(readdirSync(stateDir).filter((name) => name.startsWith('weft.db.corrupt-')).map((name) => name.replace(/-(?:wal|shm)$/, '')))].sort().reverse();
  let removed = 0;
  for (const base of bases.slice(KEEP_CORRUPT_BACKUPS)) {
    for (const name of readdirSync(stateDir).filter((entry) => entry === base || entry === `${base}-wal` || entry === `${base}-shm`)) {
      rmSync(join(stateDir, name), { force: true });
      removed++;
    }
  }
  return removed;
}

function removeStaleLocks(stateDir: string, now: number): number {
  let removed = 0;
  for (const name of readdirSync(stateDir).filter((entry) => entry.endsWith('.background.lock'))) {
    const path = join(stateDir, name);
    try {
      if (now - statSync(path).mtimeMs < STALE_LOCK_MS) continue;
      let pid: unknown;
      try { pid = (JSON.parse(readFileSync(path, 'utf8')) as { pid?: unknown }).pid; } catch { pid = undefined; }
      if (pidAlive(pid)) continue;
      unlinkSync(path);
      removed++;
    } catch { /* Locked by a process, or already gone: leave it. */ }
  }
  return removed;
}

function removeSweepGate(stateDir: string, now: number): number {
  // Nothing writes sweep-gate/ any more; files there are leftovers from an earlier release.
  const dir = join(stateDir, 'sweep-gate');
  if (!existsSync(dir)) return 0;
  let removed = 0;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    try { if (now - statSync(path).mtimeMs >= STALE_SWEEP_GATE_MS) { unlinkSync(path); removed++; } } catch { /* ignore */ }
  }
  if (!readdirSync(dir).length) rmSync(dir, { recursive: true, force: true });
  return removed;
}

function removeRepoStamps(stateDir: string, registeredRepoIds: string[]): number {
  // hook-head-<sha1(repo id)> remembers the HEAD a repo was last indexed at; a repo that is no longer registered has no use for it.
  const known = new Set(registeredRepoIds.map((id) => `hook-head-${createHash('sha1').update(id).digest('hex')}`));
  let removed = 0;
  for (const name of readdirSync(stateDir).filter((entry) => entry.startsWith('hook-head-'))) {
    if (known.has(name)) continue;
    try { unlinkSync(join(stateDir, name)); removed++; } catch { /* ignore */ }
  }
  return removed;
}

/**
 * Runs every prune step once. Safe to call on any open database whose schema is current (the CLI and the detached
 * maintenance job both migrate first). Each step is independent: one failing step does not stop the others.
 */
export function runMaintenance(db: Database.Database, stateDir: string, options: MaintenanceOptions = {}): MaintenanceReport {
  const now = options.now ?? Date.now();
  const days = options.retentionDays ?? 90;
  const report: MaintenanceReport = { toolCallsPruned: 0, feedbackPruned: 0, checkpointsCapped: 0, corruptBackupsRemoved: 0, lockFilesRemoved: 0, sweepGateFilesRemoved: 0, repoStampsRemoved: 0, incrementalVacuum: 'skipped', walCheckpoint: 'skipped' };
  Object.assign(report, pruneTelemetry(db, now, days));
  report.checkpointsCapped = capCheckpointFiles(db);
  if (options.filesystem !== false) {
    report.corruptBackupsRemoved = removeCorruptBackups(stateDir);
    report.lockFilesRemoved = removeStaleLocks(stateDir, now);
    report.sweepGateFilesRemoved = removeSweepGate(stateDir, now);
    const repos = (db.prepare('SELECT id FROM repositories').all() as Array<{ id: string }>).map((row) => row.id);
    report.repoStampsRemoved = removeRepoStamps(stateDir, repos);
  }
  // Conservative: only reclaims pages already free when auto_vacuum=INCREMENTAL (2). Report skipped instead of ok when disabled.
  try {
    const autoVacuum = Number(db.pragma('auto_vacuum', { simple: true }) ?? 0);
    if (autoVacuum === 2) {
      db.pragma('incremental_vacuum(200)');
      report.incrementalVacuum = 'ok';
    } else {
      report.incrementalVacuum = 'skipped';
    }
  } catch { /* leave it for the next run */ }
  try {
    const result = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
    report.walCheckpoint = result[0]?.busy ? 'busy' : 'truncated';
  } catch { report.walCheckpoint = 'busy'; }
  return report;
}

const stampPath = (stateDir: string) => join(stateDir, STAMP_FILE);
function lastRun(stateDir: string): number | undefined {
  try { return (JSON.parse(readFileSync(stampPath(stateDir), 'utf8')) as { lastRunAt?: number }).lastRunAt; }
  catch { return undefined; }
}

/** True when there is a database to tidy and the last run is at least a day old. Reads one small file; never opens the database. */
export function maintenanceDue(stateDir: string, now = Date.now()): boolean {
  if (!existsSync(databasePath(stateDir))) return false;
  const last = lastRun(stateDir);
  return last === undefined || now - last >= MAINTENANCE_INTERVAL_MS;
}

/**
 * Called from session start: when maintenance is due, starts `hook maintenance` as a detached child and returns at once.
 * The hook never waits for it.
 */
export function startMaintenanceIfDue(stateDir: string, cliPath: string | undefined = process.argv[1]): boolean {
  if (!cliPath || !maintenanceDue(stateDir)) return false;
  try { spawn(process.execPath, ['--no-warnings', cliPath, 'hook', 'maintenance'], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); return true; }
  catch { return false; }
}

/** The detached job: claims the day's run first (so concurrent sessions do not repeat it), then runs every step. */
export async function runMaintenanceIfDue(stateDir: string, options: { now?: number; configPath?: string } = {}): Promise<MaintenanceReport | undefined> {
  const now = options.now ?? Date.now();
  if (!maintenanceDue(stateDir, now)) return undefined;
  writeFileSync(stampPath(stateDir), `${JSON.stringify({ lastRunAt: now })}\n`, 'utf8');
  const { retentionDays } = await loadConfig(options.configPath);
  const db = openDatabase(stateDir, { busyTimeoutMs: MAINTENANCE_BUSY_TIMEOUT_MS });
  try {
    migrate(db, undefined, { vacuum: false });
    return runMaintenance(db, stateDir, { now, retentionDays });
  } finally { db.close(); }
}
