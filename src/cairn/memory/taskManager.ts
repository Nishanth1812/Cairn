import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { VerificationRecord } from '../verification/runner.js';
import { redactDeep } from '../core/security/redactor.js';

export interface Task {
  id: string; repoId: string; title: string; status: 'active' | 'blocked' | 'complete'; createdAt: string; updatedAt: string;
}

export interface CheckpointInput {
  taskId: string;
  workingTreeFingerprint: string;
  objective?: string;
  status?: Task['status'];
  findings?: Array<{ text: string; evidence: Array<{ path: string; startLine?: number; endLine?: number; hash: string }>; verifiedAt?: string }>;
  decisions?: string[];
  verification?: Array<{ command: string; result: string; at: string }>;
  nextAction?: string;
  revision?: string;
  importedNotePayload?: string;
  verificationRecords?: VerificationRecord[];
}

export interface Checkpoint {
  id: string;
  schemaVersion: number;
  createdAt: string;
  taskId: string;
  workingTreeFingerprint: string;
  objective: string;
  status: Task['status'];
  findings: Array<{ text: string; evidence: Array<{ path: string; startLine?: number; endLine?: number; hash: string }>; verifiedAt?: string }>;
  decisions: string[];
  verification: Array<{ command: string; result: string; at: string }>;
  nextAction: string;
  revision?: string;
  importedNotePayload?: string;
  verificationRecords?: VerificationRecord[];
}

export interface ResumeTaskResult {
  task: Task;
  checkpoint: Checkpoint | null;
  isStale: boolean;
  staleEvidence: string[];
  verificationText?: string;
}

const now = () => new Date().toISOString();

export function createTask(db: Database.Database, repoId: string, title: string): Task {
  const timestamp = now();
  const task: Task = { id: randomUUID(), repoId, title, status: 'active', createdAt: timestamp, updatedAt: timestamp };
  db.prepare('INSERT INTO tasks (id, repo_id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(task.id, task.repoId, task.title, task.status, task.createdAt, task.updatedAt);
  return task;
}

function isHookSnapshotDecision(decision: string): boolean {
  try {
    const parsed = JSON.parse(decision) as Record<string, unknown>;
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.branch === 'string' && Array.isArray(parsed.changedFiles) && typeof parsed.lastCommit === 'string');
  } catch {
    return false;
  }
}

/** Replaces any prior automatic hook snapshot entry while keeping human/agent decisions intact. */
export function mergeHookDecisions(existingDecisions: string[], detailsJson: string): string[] {
  return [...existingDecisions.filter((decision) => !isHookSnapshotDecision(decision)), detailsJson];
}

function insertMergedCheckpoint(db: Database.Database, input: CheckpointInput, previousRow: { payloadJson: string; revision: string | null } | undefined): Checkpoint {
  const existing = previousRow ? JSON.parse(previousRow.payloadJson) as Partial<Checkpoint> : undefined;
  const merged = {
    taskId: input.taskId,
    workingTreeFingerprint: input.workingTreeFingerprint,
    objective: input.objective ?? existing?.objective ?? '',
    status: input.status ?? existing?.status ?? 'active',
    findings: input.findings ?? existing?.findings ?? [],
    decisions: input.decisions ?? existing?.decisions ?? [],
    verification: input.verification ?? existing?.verification ?? [],
    nextAction: input.nextAction ?? existing?.nextAction ?? '',
    ...(input.revision !== undefined ? { revision: input.revision } : existing?.revision !== undefined ? { revision: existing.revision } : previousRow?.revision ? { revision: previousRow.revision } : {}),
    ...(input.importedNotePayload !== undefined ? { importedNotePayload: input.importedNotePayload } : existing?.importedNotePayload !== undefined ? { importedNotePayload: existing.importedNotePayload } : {}),
    verificationRecords: [...(input.verificationRecords ?? existing?.verificationRecords ?? [])].slice(-5),
  };
  const payload = redactDeep(merged);
  const checkpoint: Checkpoint = { ...payload, id: randomUUID(), schemaVersion: 1, createdAt: now() };
  db.prepare(`INSERT INTO checkpoints (id, task_id, schema_version, revision, working_tree_fingerprint, payload_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    checkpoint.id, checkpoint.taskId, checkpoint.schemaVersion, checkpoint.revision ?? null,
    checkpoint.workingTreeFingerprint, JSON.stringify(payload), checkpoint.createdAt,
  );
  db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?').run(payload.status, checkpoint.createdAt, input.taskId);
  return checkpoint;
}

export function saveCheckpoint(db: Database.Database, input: CheckpointInput): Checkpoint {
  return db.transaction(() => {
    const previousRow = db.prepare('SELECT payload_json AS payloadJson, revision FROM checkpoints WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(input.taskId) as { payloadJson: string; revision: string | null } | undefined;
    return insertMergedCheckpoint(db, input, previousRow);
  }).immediate();
}

/** Atomically checks deduplication and merges a hook working-tree snapshot into the latest checkpoint inside one write transaction. */
export function saveHookCheckpoint(db: Database.Database, input: {
  taskId: string;
  workingTreeFingerprint: string;
  revision: string;
  hookDecision: string;
}): Checkpoint | null {
  return db.transaction(() => {
    const previousRow = db.prepare('SELECT working_tree_fingerprint AS fingerprint, revision, payload_json AS payloadJson FROM checkpoints WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(input.taskId) as { fingerprint: string; revision: string | null; payloadJson: string } | undefined;
    if (previousRow?.fingerprint === input.workingTreeFingerprint && previousRow.revision === input.revision) return null;
    const existing = previousRow ? JSON.parse(previousRow.payloadJson) as Partial<Checkpoint> : undefined;
    const latest = existing?.verificationRecords?.at(-1);
    return insertMergedCheckpoint(db, {
      taskId: input.taskId,
      workingTreeFingerprint: input.workingTreeFingerprint,
      revision: input.revision,
      decisions: mergeHookDecisions(existing?.decisions ?? [], input.hookDecision),
      ...(latest ? { verification: [{ command: latest.command, result: latest.exitCode === 0 ? 'passed' : `failed (exit ${latest.exitCode})`, at: latest.ranAt }] } : {}),
    }, previousRow);
  }).immediate();
}

export function recordVerification(db: Database.Database, taskId: string, record: VerificationRecord): void {
  const row = db.prepare('SELECT payload_json AS payloadJson FROM checkpoints WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(taskId) as { payloadJson: string } | undefined;
  const payload = row ? JSON.parse(row.payloadJson) as CheckpointInput : { taskId, workingTreeFingerprint: '', objective: '', status: 'active' as const, findings: [], decisions: [], verification: [], nextAction: '' };
  payload.verificationRecords = [...(payload.verificationRecords ?? []), record].slice(-5);
  saveCheckpoint(db, payload);
}

export function latestVerification(db: Database.Database, taskId: string): VerificationRecord | undefined {
  const row = db.prepare('SELECT payload_json AS payloadJson FROM checkpoints WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(taskId) as { payloadJson: string } | undefined;
  return row ? (JSON.parse(row.payloadJson) as CheckpointInput).verificationRecords?.at(-1) : undefined;
}

export function resumeTask(db: Database.Database, taskId: string, currentFingerprint: string): ResumeTaskResult {
  const row = db.prepare('SELECT id, repo_id AS repoId, title, status, created_at AS createdAt, updated_at AS updatedAt FROM tasks WHERE id = ?').get(taskId) as Task | undefined;
  if (!row) throw new Error(`Task not found: ${taskId}`);
  const checkpointRow = db.prepare(`SELECT id, schema_version AS schemaVersion, revision, working_tree_fingerprint AS workingTreeFingerprint,
      payload_json AS payloadJson, created_at AS createdAt FROM checkpoints WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`)
    .get(taskId) as { id: string; schemaVersion: number; revision: string | null; workingTreeFingerprint: string; payloadJson: string; createdAt: string } | undefined;
  if (!checkpointRow) return { task: row, checkpoint: null, isStale: false, staleEvidence: [] };
  const checkpoint: Checkpoint = {
    ...JSON.parse(checkpointRow.payloadJson) as Omit<Checkpoint, 'id' | 'schemaVersion' | 'createdAt'>,
    id: checkpointRow.id, schemaVersion: checkpointRow.schemaVersion, createdAt: checkpointRow.createdAt,
    workingTreeFingerprint: checkpointRow.workingTreeFingerprint, revision: checkpointRow.revision ?? undefined,
  };
  const isStale = checkpoint.workingTreeFingerprint !== currentFingerprint;
  const staleEvidence = isStale ? [...new Set(checkpoint.findings.flatMap(finding => finding.evidence.map(evidence => evidence.path)))] : [];
  const latest = checkpoint.verificationRecords?.at(-1);
  const verificationText = latest ? `Verification: ${latest.command} — ${latest.exitCode === 0 ? 'passed' : `failed (exit ${latest.exitCode})`}, exit ${latest.exitCode}${latest.exitCode === 0 ? '' : `\n${latest.outputTail}`}` : undefined;
  return { task: row, checkpoint, isStale, staleEvidence, ...(verificationText ? { verificationText } : {}) };
}
