import { existsSync } from 'node:fs';
import { appendFile, lstat, mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { getUserPaths } from '../config/paths.js';
import { writeAtomic } from '../core/atomicWrite.js';
import { HOOK_BUSY_TIMEOUT_MS, openDatabase } from '../storage/db.js';
import { CHECKPOINT_FILE_CAP } from '../storage/maintenance.js';
import { migrate } from '../storage/migrator.js';
import { latestVerification, mergeHookDecisions, resumeTask, saveCheckpoint } from '../memory/taskManager.js';
import { runGit, type WorkingTreeStatus } from '../core/gitstate/gitRunner.js';
import { canonicalizePathSync, findGitRootSync } from '../core/gitstate/gitRoot.js';
import { computeWorkingTreeFingerprint } from '../core/fingerprint/hasher.js';
import { estimateTokens } from '../core/estimate/tokenEstimator.js';
import { redactSafe } from '../core/security/redactor.js';
import { runHookSafely } from '../integrations/claude-code/safeHook.js';
import type Database from 'better-sqlite3';

const MARKER = 'weft-hook';
const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'Stop', 'PreCompact'] as const;
type Event = typeof EVENTS[number];
type GitState = (root: string, kind: 'status' | 'head') => Promise<WorkingTreeStatus | string | null>;
export async function hookGitRoot(cwd: string): Promise<string | null> {
  return findGitRootSync(cwd);
}
// One `git status` spawn (~100ms on Windows) yields branch, HEAD and changes; memoised per root so status+head share it.
const realGitState: GitState = (() => {
  const cache = new Map<string, Promise<{ status: WorkingTreeStatus; head: string | null } | null>>();
  const load = (root: string) => {
    let hit = cache.get(root);
    if (!hit) {
      hit = runGit(root, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--ignore-submodules=dirty'], { timeoutMs: 1500 }).then((result) => {
        if (result.exitCode !== 0) return null;
        const staged: string[] = [], unstaged: string[] = [], untracked: string[] = [];
        let branch = 'HEAD', head: string | null = null;
        const entries = result.stdout.split('\0');
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i]!;
          if (entry.startsWith('# branch.oid ')) { const oid = entry.slice(13); head = oid === '(initial)' ? null : oid; }
          else if (entry.startsWith('# branch.head ')) { const name = entry.slice(14); branch = name === '(detached)' ? 'HEAD' : name; }
          else if (entry.startsWith('? ')) untracked.push(entry.slice(2));
          else if (entry[0] === '1' || entry[0] === '2' || entry[0] === 'u') {
            const x = entry[2] ?? '.', y = entry[3] ?? '.';
            if (x !== '.') staged.push(entry.split(' ').slice(entry[0] === '1' ? 8 : entry[0] === '2' ? 9 : 10).join(' '));
            if (y !== '.') unstaged.push(entry.split(' ').slice(entry[0] === '1' ? 8 : entry[0] === '2' ? 9 : 10).join(' '));
            if (entry[0] === '2') i++;
          }
        }
        return { status: { staged, unstaged, untracked, branch, clean: !staged.length && !unstaged.length && !untracked.length }, head };
      }).catch(() => null);
      cache.set(root, hit);
    }
    return hit;
  };
  return async (root, kind) => { const state = await load(root); return kind === 'head' ? state?.head ?? null : state?.status ?? null; };
})();
const slashPath = (p: string) => resolve(p).replace(/\\/g, '/');

// Starts the memoised git call now so it runs while the caller opens the database and checks onboarding.
export function prefetchGitState(cwd: string, stateDir?: string): void {
  hookGitRoot(cwd).then((root) => root && realGitState(root, 'status')).catch((error: unknown) => stateDir ? logHookFailure(stateDir, error) : undefined);
}

/** A hook database: short busy timeout, and no VACUUM (migration 11 can take seconds inside a hook). */
export function hookDatabase(stateDir: string): Database.Database {
  const db = openDatabase(stateDir, { busyTimeoutMs: HOOK_BUSY_TIMEOUT_MS });
  try { migrate(db, undefined, { vacuum: false }); return db; }
  catch (error) { db.close(); throw error; }
}
export function repoFor(db: Database.Database, cwd: string) {
  // Compare with SQLite lower() on both sides so non-ASCII capitals (e.g. É) are not lowercased only on the JS side.
  const raw = slashPath(cwd);
  const canonical = slashPath(canonicalizePathSync(cwd));
  const hit = db.prepare('SELECT id, root_path AS rootPath, display_name AS name FROM repositories WHERE lower(root_path) = lower(?) OR lower(root_path) = lower(?) LIMIT 1')
    .get(raw, canonical) as { id: string; rootPath: string; name: string } | undefined;
  if (hit) return hit;
  // Fallback for non-ASCII case differences on case-insensitive filesystems.
  const rawFold = raw.toLowerCase(), canonicalFold = canonical.toLowerCase();
  const rows = db.prepare('SELECT id, root_path AS rootPath, display_name AS name FROM repositories').all() as Array<{ id: string; rootPath: string; name: string }>;
  return rows.find((repo) => {
    const folded = slashPath(repo.rootPath).toLowerCase();
    return folded === rawFold || folded === canonicalFold;
  });
}
function latestTask(db: Database.Database, repoId: string) {
  return db.prepare("SELECT id, title FROM tasks WHERE repo_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1").get(repoId) as { id: string; title: string } | undefined;
}

// A checkpoint lists at most this many changed paths; the count says how many there were.
// The session-start context stays within this many tokens; when it does not fit, the least useful lines go first.
const CONTEXT_TOKEN_BUDGET = 400;

/** Repo-controlled text goes into the agent's context: control characters and line breaks become a space, and the length is capped. */
export const plain = (text: string, max: number): string => text.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').slice(0, max);

export async function runSessionStartHook(options: { cwd?: string; stateDir: string; gitState?: GitState; gitRoot?: (cwd: string) => Promise<string | null>; writeIndexMarker?: boolean; disableDetachedIndex?: boolean; budgetMs?: number; db?: Database.Database; repo?: { id: string; rootPath: string; name: string } }): Promise<string> {
  const run = async (): Promise<string> => {
    const cwd = resolve(options.cwd ?? process.cwd());
    const root = await (options.gitRoot ?? hookGitRoot)(cwd);
    if (!root) return '';
    const ownsDb = !options.db;
    const db = options.db ?? hookDatabase(options.stateDir);
    try {
      const repo = options.repo ?? repoFor(db, root);
      if (!repo) return '';
      const git = options.gitState ?? realGitState;
      const [status, head] = await Promise.all([git(root, 'status'), git(root, 'head')]);
      if (!status || typeof status === 'string') { await logHookFailure(options.stateDir, new Error(`session-start: git status unavailable in ${root}; no context injected`)); return ''; }
      const headId = typeof head === 'string' ? head : '';
      const marker = join(options.stateDir, `hook-head-${createHash('sha1').update(repo.id).digest('hex')}`);
      const previousHead = existsSync(marker) ? await readFile(marker, 'utf8').catch(() => '') : '';
      // Reindex in a detached child: awaiting it here kept the hook alive ~500ms on every session start.
      if (headId && previousHead !== headId && options.writeIndexMarker !== false && !options.disableDetachedIndex && process.argv[1]) {
        spawn(process.execPath, [process.argv[1], 'index', repo.id], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        await writeFile(marker, headId, 'utf8').catch(() => undefined);
      }
      const fingerprint = computeWorkingTreeFingerprint(status, headId, status.branch);
      const task = latestTask(db, repo.id);
      // Lines are kept in priority order: Repo and the search instruction always stay; under the budget, Files goes first, then Tests, Next, Resume.
      const lines: Array<{ text: string; dropRank: number }> = [{ text: `Repo ${plain(repo.name, 100)} | branch: ${JSON.stringify(plain(status.branch, 100))} | ${status.clean ? 'clean' : `dirty: ${new Set([...status.staged, ...status.unstaged, ...status.untracked]).size} files`}`, dropRank: Infinity }];
      if (task) {
        const resumed = resumeTask(db, task.id, fingerprint);
        const checkpoint = resumed.checkpoint;
        if (checkpoint) {
          const objective = plain((checkpoint.objective || task.title).replace(/\s+/g, ' '), 100);
          lines.push({ text: `Resume: ${redactSafe(objective)}${resumed.isStale ? ' (stale)' : ''}`, dropRank: 3 });
          if (checkpoint.nextAction) lines.push({ text: `Next: ${redactSafe(plain(checkpoint.nextAction.replace(/\s+/g, ' '), 100))}`, dropRank: 2 });
          const verification = latestVerification(db, task.id);
          if (verification) lines.push({ text: `Tests: ${verification.exitCode === 0 ? 'passed' : `FAILED (exit ${verification.exitCode})`} ${plain(verification.command, 100)}`, dropRank: 1 });
          const checkpointFiles = checkpoint.decisions.flatMap((decision) => {
            try { const parsed = JSON.parse(decision) as { changedFiles?: string[] }; return parsed.changedFiles ?? []; } catch { return []; }
          });
          const files = [...new Set([...status.staged, ...status.unstaged, ...status.untracked, ...checkpointFiles])].slice(0, 3);
          if (files.length) lines.push({ text: `Files: ${files.map((file) => plain(file, 200)).join(', ')}`, dropRank: 0 });
        }
      }
      lines.push({ text: 'Before any search across files, use `cairn context "<question>"`, or `cairn context search "<term>" --exact|--regex` for every match; then Read with offset and limit.', dropRank: Infinity });
      const render = () => lines.map((line) => line.text).join('\n');
      while (estimateTokens(render()) > CONTEXT_TOKEN_BUDGET) {
        const droppable = lines.filter((line) => line.dropRank !== Infinity);
        if (!droppable.length) break;
        const first = droppable.reduce((lowest, line) => (line.dropRank < lowest.dropRank ? line : lowest));
        lines.splice(lines.indexOf(first), 1);
      }
      return redactSafe(render());
    } finally { if (ownsDb) db.close(); }
  };
  const result = await runHookSafely(run, options.budgetMs, options.budgetMs, (error) => logHookFailure(options.stateDir, error));
  return typeof result === 'string' ? result : '';
}

export async function runCheckpointHook(options: { cwd?: string; stateDir: string; gitState?: GitState; gitRoot?: (cwd: string) => Promise<string | null>; budgetMs?: number }): Promise<void> {
  await runHookSafely(async () => {
    const cwd = resolve(options.cwd ?? process.cwd());
    const root = await (options.gitRoot ?? hookGitRoot)(cwd);
    if (!root) return;
    const db = hookDatabase(options.stateDir);
    try {
      const repo = repoFor(db, root); if (!repo) return;
      const task = latestTask(db, repo.id); if (!task) return;
      const git = options.gitState ?? realGitState;
      const [status, head] = await Promise.all([git(root, 'status'), git(root, 'head')]);
      if (!status || typeof status === 'string') return;
      const headId = typeof head === 'string' ? head : '';
      const fingerprint = computeWorkingTreeFingerprint(status, headId, status.branch);
      const previous = db.prepare('SELECT working_tree_fingerprint AS fingerprint, revision, payload_json AS payloadJson FROM checkpoints WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(task.id) as { fingerprint: string; revision: string | null; payloadJson: string } | undefined;
      if (previous?.fingerprint === fingerprint && previous.revision === headId) return;
      const existingDecisions = previous ? ((JSON.parse(previous.payloadJson) as { decisions?: string[] }).decisions ?? []) : [];
      const allChanged = [...new Set([...status.staged, ...status.unstaged, ...status.untracked])];
      const verification = latestVerification(db, task.id);
      // A long-running session can touch thousands of files; the checkpoint keeps a bounded list and the true count.
      const details = redactSafe(JSON.stringify({ branch: status.branch, changedFiles: allChanged.slice(0, CHECKPOINT_FILE_CAP), changedCount: allChanged.length, lastCommit: headId }));
      saveCheckpoint(db, {
        taskId: task.id,
        workingTreeFingerprint: fingerprint,
        revision: headId,
        decisions: mergeHookDecisions(existingDecisions, details),
        ...(verification ? { verification: [{ command: verification.command, result: verification.exitCode === 0 ? 'passed' : `failed (exit ${verification.exitCode})`, at: verification.ranAt }] } : {}),
      });
    } finally { db.close(); }
  }, options.budgetMs, options.budgetMs, (error) => logHookFailure(options.stateDir, error));
}

// hooks.log is a diagnostic trail, not an archive: once it passes the limit, the oldest lines go and the newest half stays.
export const HOOK_LOG_LIMIT_BYTES = 256 * 1024;
export async function logHookFailure(stateDir: string, error: unknown): Promise<void> {
  try {
    await mkdir(stateDir, { recursive: true });
    const path = join(stateDir, 'hooks.log');
    const message = error instanceof Error ? error.message : String(error);
    const line = `${new Date().toISOString()} ${redactSafe(message.slice(0, 500)).replace(/[\r\n]+/g, ' ')}\n`;
    const size = await stat(path).then((info) => info.size, () => 0);
    if (size + Buffer.byteLength(line) > HOOK_LOG_LIMIT_BYTES) {
      const kept: string[] = [];
      let bytes = Buffer.byteLength(line);
      const existing = (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).reverse();
      for (const entry of existing) {
        bytes += Buffer.byteLength(entry) + 1;
        if (bytes > HOOK_LOG_LIMIT_BYTES / 2) break;
        kept.push(entry);
      }
      const temp = `${path}.${process.pid}.tmp`;
      await writeFile(temp, `${kept.reverse().join('\n')}${kept.length ? '\n' : ''}${line}`, 'utf8');
      await rename(temp, path);
      return;
    }
    await appendFile(path, line, 'utf8');
  } catch { /* Hook diagnostics must never interrupt the host session. */ }
}

type Settings = { hooks?: Partial<Record<Event, Array<{ matcher?: string; hooks?: Array<Record<string, unknown>> }>>>; [key: string]: unknown };
/** `node "<path>"` for a hook command. Hosts run it in a POSIX shell, where `$`, backtick, `"` and `\` stay live inside double quotes. */
export function nodeCommand(path: string): string {
  const portable = process.platform === 'win32' ? path.replace(/\\/g, '/') : path;
  return `node "${portable.replace(/["$`\\]/g, '\\$&')}"`;
}
function hookEntry(event: Event, bin: string) { return { matcher: event === 'PreToolUse' ? 'Bash|PowerShell|Grep|Glob|Read' : '', hooks: [{ type: 'command', command: `${bin} hook ${event === 'SessionStart' ? 'session-start' : event === 'UserPromptSubmit' ? 'user-prompt-submit' : event === 'PreToolUse' ? 'pre-tool-use' : event === 'Stop' ? 'stop' : 'pre-compact'} # ${MARKER}` }] }; }
function isWeftHook(hook: Record<string, unknown>) { return typeof hook.command === 'string' && hook.command.includes(`# ${MARKER}`); }
type Entry = { matcher?: string; hooks?: Array<Record<string, unknown>> };
// Only an entry that removing Cairn's hook emptied is dropped; anything else, with or without a `hooks` array, is the user's.
function withoutWeftHooks(entry: Entry): Entry[] {
  if (!Array.isArray(entry?.hooks)) return [entry];
  const kept = entry.hooks.filter((hook) => !isWeftHook(hook));
  return kept.length === entry.hooks.length ? [entry] : kept.length ? [{ ...entry, hooks: kept }] : [];
}
/** settings.json without the byte-order mark PowerShell 5 writes (JSON.parse rejects it), or undefined when there is no file. */
export async function readSettingsText(path: string): Promise<string | undefined> {
  try { return (await readFile(path, 'utf8')).replace(/^\uFEFF/, ''); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}
async function assertConfinedProjectSettings(settingsPath: string, projectRoot: string): Promise<void> {
  const info = await lstat(settingsPath).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));
  if (info?.isSymbolicLink()) throw new Error(`Refusing to modify ${settingsPath}: symlinked project settings files are not followed.`);
  const realRoot = await realpath(resolve(projectRoot));
  const parent = dirname(resolve(settingsPath));
  const parentInfo = await lstat(parent).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));
  if (parentInfo?.isSymbolicLink()) throw new Error(`Refusing to modify ${settingsPath}: symlinked .claude directory inside a repository is not followed.`);
  if (parentInfo) {
    const rel = relative(realRoot, await realpath(parent));
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`Refusing to modify ${settingsPath}: resolved path leaves repository ${realRoot}.`);
  }
}

export async function installClaudeHooks(options: { projectRoot?: string; home?: string; global?: boolean; dryRun?: boolean; bin?: string; toolHints?: boolean } = {}) {
  const projectRoot = options.projectRoot ?? process.cwd();
  const path = options.global ? join(options.home ?? homedir(), '.claude', 'settings.json') : join(projectRoot, '.claude', 'settings.json');
  if (!options.global) await assertConfinedProjectSettings(path, projectRoot);
  const before = await readSettingsText(path);
  const settings = before === undefined ? {} : JSON.parse(before) as Settings;
  const updated: Settings = { ...settings, hooks: { ...settings.hooks } };
  for (const event of EVENTS) {
    const cleaned = (updated.hooks?.[event] ?? []).flatMap(withoutWeftHooks);
    if (event !== 'PreToolUse' || options.toolHints) cleaned.push(hookEntry(event, options.bin ?? 'cairn context'));
    if (cleaned.length) updated.hooks![event] = cleaned;
    else delete updated.hooks![event];
  }
  const content = `${JSON.stringify(updated, null, 2)}\n`;
  const modified = before !== content;
  if (modified && !options.dryRun) await writeAtomic(path, content);
  return { path, modified, dryRun: !!options.dryRun };
}

export async function uninstallClaudeHooks(options: { projectRoot?: string; home?: string; global?: boolean; dryRun?: boolean } = {}) {
  const projectRoot = options.projectRoot ?? process.cwd();
  const path = options.global ? join(options.home ?? homedir(), '.claude', 'settings.json') : join(projectRoot, '.claude', 'settings.json');
  if (!options.global) await assertConfinedProjectSettings(path, projectRoot);
  const before = await readSettingsText(path);
  if (before === undefined) return { path, modified: false };
  const settings = JSON.parse(before) as Settings;
  const hooks = { ...settings.hooks };
  let modified = false;
  for (const event of EVENTS) {
    const entries = hooks[event] ?? [];
    const cleaned = entries.flatMap(withoutWeftHooks);
    if (!entries.some((entry, index) => cleaned[index] !== entry)) continue;
    modified = true;
    if (cleaned.length) hooks[event] = cleaned;
    else delete hooks[event];
  }
  const updated: Settings = { ...settings, hooks };
  if (!Object.keys(hooks).length) delete updated.hooks;
  if (modified && !options.dryRun) await writeAtomic(path, `${JSON.stringify(updated, null, 2)}\n`);
  return { path, modified };
}

// The config resolver honours WEFT_STATE_DIR, so hooks and the CLI always share one database.
export function hookStateDir() { return getUserPaths().state; }
