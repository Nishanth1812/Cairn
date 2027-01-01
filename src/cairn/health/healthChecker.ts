import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { loadConfig } from '../config/manager.js';
import { getUnmergedBranches, getWorkingTreeStatus, runGit } from '../core/gitstate/gitRunner.js';
import { refreshIndex } from '../indexer/refresh.js';
import { walkRepository } from '../indexer/walker.js';

export interface StaleBranch { name: string; lastCommitAt: string; daysSinceCommit: number }
export interface HealthReport {
  repoRoot: string;
  unmergedBranches: string[];
  staleBranches: StaleBranch[];
  todoCount: number;
  dirtyFilesCount: number;
}

const STALE_AFTER_DAYS = 14;
const MAX_TODO_SCAN_BYTES = 512 * 1024;
const TODO_PATTERN = /\b(?:TODO|FIXME)\b/gi;

function indexedTodoCount(db: Database.Database, repoId: string): number | null {
  const state = db.prepare('SELECT active_generation AS generation FROM repo_index_state WHERE repo_id = ?').get(repoId) as { generation: number | null } | undefined;
  if (state?.generation == null) return null;
  const rows = db.prepare(`
    SELECT c.file_id AS fileId, c.start_line AS startLine, c.safe_text AS safeText
    FROM chunks c JOIN files f ON f.id = c.file_id
    WHERE f.repo_id = ? AND f.generation_id = ? AND (c.safe_text LIKE '%TODO%' OR c.safe_text LIKE '%FIXME%')
    ORDER BY c.file_id, c.start_line
  `).iterate(repoId, state.generation) as IterableIterator<{ fileId: number; startLine: number; safeText: string }>;
  let count = 0;
  let currentFile = -1;
  let seenLines = new Set<number>();
  for (const row of rows) {
    if (row.fileId !== currentFile) { currentFile = row.fileId; seenLines = new Set(); }
    const lines = row.safeText.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const lineNo = row.startLine + i;
      if (seenLines.has(lineNo)) continue;
      seenLines.add(lineNo);
      count += lines[i]!.match(TODO_PATTERN)?.length ?? 0;
    }
  }
  return count;
}

export async function checkRepoHealth(repoRoot: string, db?: Database.Database, repoId?: string): Promise<HealthReport> {
  if (db && repoId) {
    const state = db.prepare('SELECT active_generation AS generation FROM repo_index_state WHERE repo_id = ?').get(repoId) as { generation: number | null } | undefined;
    if (state?.generation != null) {
      const { maxTrackedFiles } = await loadConfig();
      try { await refreshIndex(db, repoId, repoRoot, { reindex: true, maxFiles: maxTrackedFiles }); } catch { /* fall back to existing index or disk walk if busy */ }
    }
  }
  const indexedTodos = db && repoId ? indexedTodoCount(db, repoId) : null;
  const [unmergedBranches, workingTree, files] = await Promise.all([
    getUnmergedBranches(repoRoot),
    getWorkingTreeStatus(repoRoot),
    indexedTodos === null ? walkRepository(repoRoot) : Promise.resolve(null),
  ]);
  const now = Date.now();
  const branchData = await runGit(repoRoot, ['for-each-ref', '--format=%(refname:short)%00%(committerdate:iso-strict)', 'refs/heads']);
  if (branchData.exitCode !== 0) throw new Error(branchData.stderr.trim() || 'Unable to read Git branch dates');
  const staleBranches = branchData.stdout.split(/\r?\n/).flatMap((line) => {
    const [name, date] = line.split('\0');
    if (!name || !date || name === workingTree.branch) return [];
    const timestamp = Date.parse(date);
    if (!Number.isFinite(timestamp)) return [];
    const daysSinceCommit = Math.floor((now - timestamp) / 86_400_000);
    return daysSinceCommit > STALE_AFTER_DAYS ? [{ name, lastCommitAt: new Date(timestamp).toISOString(), daysSinceCommit }] : [];
  }).sort((a, b) => a.name.localeCompare(b.name));
  let todoCount = indexedTodos ?? 0;
  if (files) {
    for (const file of files) {
      // Unchanged files were not read by the walker. Generated or vendored blobs are skipped instead of read whole into memory.
      if (file.unchanged && file.sizeBytes > MAX_TODO_SCAN_BYTES) continue;
      const content = file.unchanged ? await readFile(join(repoRoot, file.path), 'utf8').catch(() => '') : file.content;
      todoCount += content.match(TODO_PATTERN)?.length ?? 0;
    }
  }
  const dirtyFilesCount = new Set([...workingTree.staged, ...workingTree.unstaged, ...workingTree.untracked]).size;
  return { repoRoot, unmergedBranches, staleBranches, todoCount, dirtyFilesCount };
}
