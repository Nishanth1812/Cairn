import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { basename, delimiter, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { getUserPaths } from '../../config/paths.js';
import { loadConfig, saveConfig } from '../../config/manager.js';
import { setupWeft, type Harness } from '../../integrations/setup.js';
import { createTask, resumeTask, saveCheckpoint } from '../../memory/taskManager.js';
import { checkRepoHealth, type HealthReport } from '../../health/healthChecker.js';
import { generatePortfolioSummary } from '../../health/portfolio.js';
import { FileLimitExceeded, indexRepository, IndexingInProgress } from '../../indexer/indexer.js';
import { packContext } from '../../context/packer.js';
import { countSearchFiles, searchChunks, searchReferences } from '../../context/search.js';
import { rankCandidates } from '../../context/ranker.js';
import { parseIntent, generateDefaultIntent } from '../../core/intents/intentParser.js';
import { getGitRoot, getHeadCommit, getWorkingTreeStatus } from '../../core/gitstate/gitRunner.js';
import { computeWorkingTreeFingerprint } from '../../core/fingerprint/hasher.js';
import { normalizeCanonicalPath } from '../../config/paths.js';
import { fuzzyFindRepo } from '../../core/registry/repoRegistry.js';
import { syncClaudeInstructions, CLAUDE_CODE_GUIDELINES, installClaudeHooks, nodeCommand, uninstallClaudeHooks } from '../../integrations/claude-code/index.js';
import { runHookCommand } from '../hookCommand.js';
import { syncCodexInstructions, CODEX_GUIDELINES } from '../../integrations/codex/index.js';
import { checkInstructions } from '../../integrations/instructions.js';
import { formatSignals, getStats, lookupSignals } from '../../telemetry/stats.js';
import { recordToolCall } from '../../telemetry/toolCalls.js';
import { redactSafe } from '../../core/security/redactor.js';
import { estimateTokens } from '../../core/estimate/tokenEstimator.js';
import { migrateDevPulse } from '../../migration/devpulse/migrator.js';
import { openDatabase, repairCorruptDatabase } from '../../storage/db.js';
import { runMaintenance } from '../../storage/maintenance.js';
import { isStorageError, storageFailure } from '../../storage/storageErrors.js';
import { migrate } from '../../storage/migrator.js';
import type Database from 'better-sqlite3';
import { checkIntegrations } from '../../integrations/doctor.js';
import { runRetrievalBenchmark, type RetrievalQuery } from '../../bench/retrieval.js';
import { ensureRepoOnboarded, indexWithinLimit } from '../../onboarding/auto.js';
import { refreshIndex } from '../../indexer/refresh.js';
import { contextAnswer, formatContext, formatExact, formatHit, formatReferences, formatSearch, formatSymbols, searchRecord } from '../format.js';
import { exactMatches, searchPattern, SYMBOL_KINDS, symbolsByKind } from '../../context/lookup.js';
import { queryTerms } from '../../context/query.js';
import { onboardWorkspace } from '../../onboarding/workspace.js';
import { runVerification, shellCommand } from '../../verification/runner.js';
import { suggestChecks } from '../../verification/suggest.js';
import { recordVerification } from '../../memory/taskManager.js';
import { performance } from 'node:perf_hooks';

type Result = { code: number; data?: unknown; warnings?: string[]; errors?: string[]; status?: string };
class CommandError extends Error { constructor(message: string, readonly exitCode: number) { super(message); } }
function fail(message: string, code: number): never { throw new CommandError(message, code); }
const paths = getUserPaths();
const dbFile = join(paths.state, 'weft.db');
const PRIVATE_DIR = { recursive: true, mode: 0o700 }; // these folders hold code excerpts and queries
let databaseElapsed = 0;
// A group holding one repeated atom, itself repeated: `(a+)+`, `(\w*)*`, `([a-z]+)+`. Such patterns backtrack exponentially on near-miss lines.
const NESTED_QUANTIFIER = /\((?:\?:)?(?:\\?.|\[[^\]]*\])[+*]\)[+*{]/;
function checkRegexPattern(pattern: string): void {
  try { searchPattern(pattern); } catch (error) { fail(`Invalid --regex pattern: ${(error as Error).message}`, 2); }
  // The search itself stops at a time limit; the common mistake is refused up front with advice instead of a wait.
  if (NESTED_QUANTIFIER.test(pattern)) fail(`--regex pattern "${pattern}" repeats a quantified group, such as (a+)+, which can take minutes on near-miss lines. Use a+ or a flat pattern instead.`, 2);
}

function reportTiming(phase: string, elapsed: number): void {
  if (process.env.CAIRN_TIMING === '1') process.stderr.write(`CAIRN_TIMING ${phase}=${elapsed.toFixed(1)}ms\n`);
}

function database(required = true): Database.Database {
  if (required && !existsSync(dbFile)) fail('Cairn Context is not initialized. Run `cairn context init` first.', 3);
  const started = performance.now();
  const db = openDatabase(paths.state);
  try { migrate(db); databaseElapsed = performance.now() - started; } catch (error) { db.close(); throw error; }
  return db;
}

/** Everything before a `--`: words after it are a command or query text, never options. */
function optionsOf(args: string[]): string[] {
  const separator = args.indexOf('--');
  return separator < 0 ? args : args.slice(0, separator);
}
function option(args: string[], name: string, fallback?: string): string | undefined {
  const at = optionsOf(args).indexOf(name);
  if (at < 0) return fallback;
  const value = args[at + 1];
  if (!value || value.startsWith('--')) fail(`${name} requires a value`, 2);
  return value;
}
function positional(args: string[]): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    // A valued flag consumes the next word only when it is a value, so `--refs` with no symbol does not swallow `--limit`.
    if (args[i] === '--') return [...values, ...args.slice(i + 1)];
    if (VALUE_FLAGS.has(args[i]!)) { if (args[i + 1] !== undefined && !args[i + 1]!.startsWith('--')) i++; continue; }
    if (!args[i]!.startsWith('--')) values.push(args[i]!);
  }
  return values;
}
function requireCount(value: string | undefined, label: string, fallback: number): number {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) fail(`${label} must be a positive integer`, 2);
  return number;
}
// Registration stores the realpath of the git root, so lookups must canonicalize the
// same way: Windows runners report cwds under 8.3 short names (RUNNER~1\...), which
// would never string-match the long path stored at register time.
function canonicalize(path: string): string {
  try { return realpathSync.native(path); } catch {
    try { return realpathSync(path); } catch { return path; }
  }
}
// The enclosing git checkout, so a command run from a subfolder finds its repo; falls back to the folder itself.
function gitRootOf(dir: string): string {
  const start = canonicalize(resolve(dir));
  for (let current = start; ; current = resolve(current, '..')) {
    if (existsSync(join(current, '.git'))) return current;
    if (resolve(current, '..') === current) return start;
  }
}
function repoRow(db: Database.Database, query?: string): { id: string; root_path: string; display_name: string } {
  const root = gitRootOf(process.cwd());
  const rows = db.prepare('SELECT id, root_path, display_name FROM repositories ORDER BY display_name').all() as Array<{ id: string; root_path: string; display_name: string }>;
  const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();
  const same = (a: string, b: string) => norm(a) === norm(b);
  if (!query) {
    const here = rows.find((row) => same(row.root_path, root));
    if (here) return here;
    if (!rows.length) fail('No repositories are registered. Run `cairn context repos register` first.', 3);
    fail(`Current directory is not registered: ${root}. Run from inside a git repo (it is indexed on first use), from a folder that holds git repos to search them all, or register it with \`cairn context repos register\`.`, 3);
  }
  // An exact name or id wins; a case-only match is used only when it is the sole candidate, so "API" never silently picks "api-2" or "Api".
  const exact = rows.find((row) => row.id === query || row.display_name === query || same(row.root_path, resolve(query)));
  if (exact) return exact;
  const folded = rows.filter((row) => row.display_name.toLowerCase() === query.toLowerCase());
  if (folded.length === 1) return folded[0]!;
  if (folded.length > 1) fail(`Repository name is ambiguous: ${query} matches ${folded.map((row) => row.display_name).join(', ')}. Use the exact name.`, 2);
  fail(`Repository not found: ${query}`, 3);
}
function allRepos(db: Database.Database) {
  return db.prepare('SELECT id, root_path AS rootPath, display_name AS name, created_at AS registeredAt FROM repositories ORDER BY display_name').all() as Array<{ id: string; rootPath: string; name: string; registeredAt: string }>;
}
function duration(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const match = /^(\d+)([smhdw])$/i.exec(value);
  if (!match) fail('--since must be a duration such as 7d or 2h', 2);
  const factors: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
  return new Date(Date.now() - Number(match[1]) * factors[match[2]!.toLowerCase()]!).toISOString();
}
function isHarness(value: string | undefined): value is Harness { return ['claude-code', 'codex', 'opencode', 't3'].includes(value ?? ''); }
function commandOnPath(name: string): boolean {
  const extensions = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  return (process.env.PATH ?? '').split(delimiter).some((dir) => extensions.some((extension) => existsSync(join(dir, `${name}${extension}`))));
}

async function checkpointTask(db: Database.Database, id: string): Promise<Result> {
  const task = db.prepare('SELECT repo_id FROM tasks WHERE id = ?').get(id) as { repo_id: string } | undefined;
  if (!task) fail(`Task not found: ${id}`, 3);
  const repo = repoRow(db, task.repo_id);
  const git = await getWorkingTreeStatus(repo.root_path);
  const head = await getHeadCommit(repo.root_path);
  const fingerprint = computeWorkingTreeFingerprint(git, head ?? '', git.branch);
  return { code: 0, data: saveCheckpoint(db, { taskId: id, workingTreeFingerprint: fingerprint, ...(head ? { revision: head } : {}) }) };
}

export async function runCommand(args: string[], compactOutput = false): Promise<Result> {
  const [group, sub, ...rest] = args;
  validateFlags(args);
  // `context verify` is the verify command; a bare `context verify` stays a search for the word.
  if (group === 'context' && sub === 'verify' && (args.includes('--') || args.includes('--suggest'))) return runCommand(['verify', ...args.slice(2)], compactOutput);
  if (group === 'verify') {
    const separator = args.indexOf('--'), commandWords = separator < 0 ? [] : args.slice(separator + 1);
    const command = commandWords.length ? shellCommand(commandWords) : '';
    const displayCommand = commandWords.length <= 1 ? command : commandWords.map((word) => /[\s"]/.test(word) ? JSON.stringify(word) : word).join(' ');
    const root = await getGitRoot(process.cwd()); if (!root) fail('Current directory is not a Git repository.', 3);
    const db = database();
    try {
      const repo = repoRow(db), status = await getWorkingTreeStatus(root);
      if (!command || optionsOf(args).includes('--suggest')) return { code: 0, data: await suggestChecks(root, [...status.staged, ...status.unstaged, ...status.untracked]) };
      const taskId = option(args, '--task'), timeout = option(args, '--timeout');
      const timeoutMs = timeout === undefined ? undefined : requireCount(timeout, '--timeout', 120) * 1000;
      if (timeoutMs && timeoutMs > 2 ** 31 - 1) fail('--timeout is too large; the limit is 2147483 seconds.', 2); // the longest timer Node can set
      let task = taskId ? db.prepare('SELECT id FROM tasks WHERE id = ? AND repo_id = ?').get(taskId, repo.id) as { id: string } | undefined
        : db.prepare("SELECT id FROM tasks WHERE repo_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1").get(repo.id) as { id: string } | undefined;
      if (taskId && !task) fail(`Task not found for this repository: ${taskId}`, 3);
      if (!task) task = createTask(db, repo.id, 'Verification');
      const record = await runVerification(root, command, { timeoutMs, displayCommand });
      if (!db.prepare('SELECT 1 FROM checkpoints WHERE task_id = ? LIMIT 1').get(task.id)) {
        const current = await getWorkingTreeStatus(root), head = await getHeadCommit(root), fingerprint = computeWorkingTreeFingerprint(current, head ?? '', current.branch);
        saveCheckpoint(db, { taskId: task.id, workingTreeFingerprint: fingerprint, ...(head ? { revision: head } : {}) });
      }
      recordVerification(db, task.id, record);
      return { code: record.exitCode, data: record };
    } finally { db.close(); }
  }
  if (group === 'init') {
    for (const dir of [paths.config, paths.instructions, paths.state, paths.cache]) await mkdir(dir, PRIVATE_DIR);
    const config = await loadConfig();
    if (!existsSync(join(paths.config, 'config.json'))) await saveConfig(config);
    const db = database(false); db.close();
    const intentPath = join(paths.instructions, 'intent.md');
    if (!existsSync(intentPath)) await writeFile(intentPath, generateDefaultIntent(), 'utf8');
    return { code: 0, data: { initialized: true, paths } };
  }
  if (group === 'setup') {
    const home = process.env.HOME ?? process.env.USERPROFILE ?? process.cwd();
    const selected = (option(args, '--harness', 'claude-code,codex,opencode') ?? '').split(',');
    if (selected.some((value) => !['claude-code', 'codex', 'opencode', 't3'].includes(value))) fail('--harness must be claude-code,codex,opencode,or t3', 2);
    const dryRun = args.includes('--dry-run'), uninstall = args.includes('--uninstall');
    const data = await setupWeft({ home, harnesses: selected as Harness[], dryRun, uninstall, hooks: args.includes('--hooks'), toolHints: args.includes('--tool-hints') });
    if (!dryRun) { const config = await loadConfig(); config.autoOnboard = !uninstall; await saveConfig(config); }
    return { code: 0, data };
  }
  if (group === 'auto') {
    const action = sub;
    if (!['on', 'off', 'status'].includes(action ?? '')) fail('Use `cairn context auto on|off|status`.', 2);
    const config = await loadConfig();
    if (action !== 'status') { config.autoOnboard = action === 'on'; await saveConfig(config); }
    return { code: 0, data: { autoOnboard: config.autoOnboard } };
  }
  if (group === 'doctor') {
    if (!existsSync(dbFile) && !args.includes('--repair')) fail('Cairn Context is not initialized. Run `cairn context init` first.', 3);
    const preflight = await repairCorruptDatabase(paths.state, args.includes('--repair'));
    if (preflight.integrity !== 'ok' && !preflight.backup && preflight.integrity !== 'missing') {
      const home = process.env.HOME ?? process.env.USERPROFILE ?? process.cwd();
      const integrations = await checkIntegrations(home);
      return { code: 6, data: { node: process.version, database: preflight.integrity, repositories: null, weftOnPath: commandOnPath('cairn'), integrations }, warnings: [`SQLite quick_check: ${preflight.integrity}`, 'Run `cairn context doctor --repair` to move the damaged database aside and create a fresh one.'] };
    }
    const db = database(false);
    try {
      const integrity = db.pragma('quick_check', { simple: true }) as string;
      const warnings = integrity === 'ok' ? [] : [`SQLite quick_check: ${integrity}`];
      const home = process.env.HOME ?? process.env.USERPROFILE ?? process.cwd();
      const integrations = await checkIntegrations(home);
      const hooksLog = await readFile(join(paths.state, 'hooks.log'), 'utf8').then(value => value.trim().slice(-500)).catch(() => '');
      const data = { node: process.version, database: integrity, repairedFrom: preflight.backup ?? null, hookLog: hooksLog, repositories: allRepos(db).length, weftOnPath: commandOnPath('cairn'), integrations };
      const lines = [...integrations.map((item) => `${item.id}: ${item.status}${item.detail ? ` (${item.detail})` : ''}${item.fix ? `; fix: ${item.fix}` : ''}`)];
      if (compactOutput) return { code: warnings.length ? 6 : 0, data: lines.join('\n'), warnings };
      return { code: warnings.length ? 6 : 0, data, warnings };
    } finally { db.close(); }
  }
  if (group === 'hook') return runHookCommand(sub);
  if (group === 'hooks') {
    const options = { projectRoot: process.cwd(), home: process.env.HOME ?? process.env.USERPROFILE, global: args.includes('--global'), dryRun: args.includes('--dry-run') };
    // Calling node on the real CLI path skips the npm shim (~270ms per hook on Windows); --portable keeps plain `weft`.
    if (sub === 'install') return { code: 0, data: await installClaudeHooks({ ...options, toolHints: args.includes('--tool-hints'), bin: args.includes('--portable') || !process.argv[1] ? 'cairn context' : nodeCommand(realpathSync(resolve(process.argv[1]))) }) };
    if (sub === 'uninstall') return { code: 0, data: await uninstallClaudeHooks(options) };
    fail('Use `cairn context hooks install|uninstall [--global] [--dry-run]`.', 2);
  }
  if (group === 'onboard') {
    const target = positional(args.slice(1))[0] ?? process.cwd();
    // Without --harness both instruction files are written (the default). With it, only the files those harnesses read:
    // claude-code reads CLAUDE.md; codex and opencode read AGENTS.md; t3 gets both, as `setup` does.
    const harnessFlag = option(args, '--harness');
    const harnesses = (harnessFlag ?? 'claude-code,codex').split(',');
    if (harnesses.some((value) => !isHarness(value))) fail('--harness must be claude-code, codex, opencode, or t3 (comma-separated)', 2);
    const wantsClaude = harnessFlag === undefined || harnesses.some((value) => value === 'claude-code' || value === 't3');
    const wantsAgents = harnessFlag === undefined || harnesses.some((value) => value === 'codex' || value === 'opencode' || value === 't3');
    const registered = await runCommand(['repos', 'register', target]);
    const repo = registered.data as { id: string };
    const indexed = await runCommand(['index', repo.id]);
    const root = await getGitRoot(target); if (!root) fail(`Not a Git repository: ${target}`, 3);
    const instructions = [
      ...(wantsClaude ? [await syncClaudeInstructions(root, CLAUDE_CODE_GUIDELINES)] : []),
      ...(wantsAgents ? [await syncCodexInstructions(root, CODEX_GUIDELINES)] : []),
    ];
    return { code: 0, data: { registered: registered.data, indexed: indexed.data, instructions } };
  }
  if (group === 'instructions') {
    const action = sub;
    if (action !== 'sync' && action !== 'check') fail('Use `cairn context instructions sync` or `check`.', 2);
    const root = await getGitRoot(process.cwd()); if (!root) fail('Current directory is not a Git repository.', 3);
    const dry = args.includes('--dry-run') || action === 'check';
    const checks = await Promise.all([
      action === 'check' ? checkInstructions(join(root, 'CLAUDE.md'), CLAUDE_CODE_GUIDELINES) : syncClaudeInstructions(root, CLAUDE_CODE_GUIDELINES, dry),
      action === 'check' ? checkInstructions(join(root, 'AGENTS.md'), CODEX_GUIDELINES) : syncCodexInstructions(root, CODEX_GUIDELINES, dry),
    ]);
    // `check` and `sync --dry-run` exit 4 while files differ; a real `sync` has written them, so it exits 0.
    const drift = action === 'check' ? checks.filter((item) => 'matches' in item && !item.matches).length : dry ? checks.filter((item) => 'modified' in item && item.modified).length : 0;
    return { code: drift ? 4 : 0, data: checks, warnings: drift ? [`${drift} instruction file(s) ${action === 'check' ? 'need synchronization' : 'would change'}.`] : [] };
  }
  if (group === 'repos') {
    if (sub === 'list') { const db = database(); try { return { code: 0, data: allRepos(db) }; } finally { db.close(); } }
    if (sub === 'register') {
      const db = database(false);
      try {
        const target = positional(rest)[0] ?? process.cwd(); const gitRoot = await getGitRoot(target); if (!gitRoot) fail(`Not a Git repository: ${target}`, 3);
        const rootPath = await normalizeCanonicalPath(gitRoot);
        // Two checkouts named "api" register as "api" and "api-2", as auto-onboarding does; an explicit --name must be unique.
        const explicitName = option(rest, '--name'), base = explicitName ?? basename(rootPath);
        const registered = db.transaction(() => {
          const existing = db.prepare('SELECT id, root_path, display_name FROM repositories WHERE lower(root_path) = lower(?)').get(rootPath) as { id: string; root_path: string; display_name: string } | undefined;
          if (existing) return { code: 0, data: existing };
          const taken = db.prepare('SELECT 1 FROM repositories WHERE display_name = ?');
          let name = base;
          if (explicitName !== undefined && taken.get(name)) fail(`Repository name already registered: ${name}`, 2);
          for (let n = 2; taken.get(name); n++) name = `${base}-${n}`;
          const id = randomUUID(); const now = new Date().toISOString();
          db.prepare('INSERT INTO repositories (id, root_path, display_name, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)').run(id, rootPath, name, now, now);
          return { code: 0, data: { id, rootPath, name } };
        }).immediate();
        return registered;
      } finally { db.close(); }
    }
    if (sub === 'unregister') {
      const name = positional(rest)[0]; if (!name) fail('Usage: cairn context repos unregister <repo>', 2);
      const db = database(); try { const repo = repoRow(db, name); db.prepare('DELETE FROM repositories WHERE id = ?').run(repo.id); return { code: 0, data: { unregistered: repo.display_name } }; } finally { db.close(); }
    }
    if (sub === 'fuzzy') {
      const query = positional(rest).join(' '); if (!query) fail('Usage: cairn context repos fuzzy <query>', 2);
      const db = database(); try { const rows = allRepos(db); const result = fuzzyFindRepo(query, rows.map(({ name, rootPath, registeredAt }) => ({ name, rootPath, registeredAt }))); return { code: result.match ? 0 : 4, data: result, warnings: result.match ? [] : ['No unique repository match.'] }; } finally { db.close(); }
    }
    if (sub === 'status') {
      const db = database(); try { const repo = repoRow(db, positional(rest)[0]); const git = await getWorkingTreeStatus(repo.root_path); const index = db.prepare('SELECT active_generation FROM repo_index_state WHERE repo_id = ?').get(repo.id); const config = db.prepare('SELECT config_json FROM repositories WHERE id = ?').get(repo.id) as { config_json: string }; const note = (JSON.parse(config.config_json) as { weftOnboardingNote?: string }).weftOnboardingNote; return { code: 0, data: { repo, git, index, ...(note ? { onboardingNote: note } : {}) } }; } finally { db.close(); }
    }
    fail('Use `cairn context repos register|unregister|list|fuzzy|status`.', 2);
  }
  if (group === 'index') {
    const db = database(); try {
      const repo = repoRow(db, positional(args.slice(1))[0]);
      const config = await loadConfig();
      const note = await indexWithinLimit(repo.root_path, config.maxTrackedFiles, db, repo.id);
      if (note) return { code: 0, data: { skipped: true, note } };
      try {
        return { code: 0, data: await indexRepository(db, repo.id, repo.root_path, { force: args.includes('--force'), maxFiles: config.maxTrackedFiles }) };
      } catch (error) {
        if (error instanceof FileLimitExceeded) return { code: 0, data: { skipped: true, note: error.message } };
        throw error;
      }
    } finally { db.close(); }
  }
  if (group === 'search' || group === 'context') {
    // `--refs <symbol>` takes the symbol inline; `search "<symbol>" --refs`, the form agents were taught, takes it from the query words.
    const options = optionsOf(args), refsAt = options.indexOf('--refs');
    const refsMode = refsAt >= 0;
    const refsInline = refsMode && options[refsAt + 1] !== undefined && !options[refsAt + 1]!.startsWith('--') ? options[refsAt + 1] : undefined;
    if (refsMode && group !== 'search') fail('--refs is available with search only.', 2);
    const values = positional(args.slice(1));
    if (!values.length && refsInline === undefined) fail(refsMode ? 'Usage: cairn context search --refs <symbol> [repo], or cairn context search "<symbol>" --refs [repo]' : `Usage: cairn context ${group} <query> [repo]`, 2);
    await mkdir(paths.state, PRIVATE_DIR); // first use on a fresh machine needs no separate init
    const db = database(false); try {
      const explicitRepo = option(args, '--repo');
      const last = values.at(-1);
      const cwdRepo = (() => { try { return repoRow(db); } catch { return undefined; } })();
      const namesRepo = !explicitRepo && last !== undefined && values.length > (refsInline !== undefined ? 0 : 1) && !!db.prepare('SELECT 1 FROM repositories WHERE display_name = ? OR id = ?').get(last, last);
      // Inside any git checkout the trailing word is part of the query ("user login" run in repo login searches both words); elsewhere it selects the repo.
      const checkout = gitRootOf(process.cwd()), insideGit = existsSync(join(checkout, '.git'));
      const repoIndex = namesRepo && !insideGit ? values.length - 1 : -1;
      const repoArg = explicitRepo ?? (repoIndex < 0 ? undefined : values[repoIndex]);
      const query = refsInline ?? values.filter((_value, index) => index !== repoIndex).join(' ');
      if (!query) fail(`Usage: cairn context ${group} <query> [repo]`, 2);
      if (group === 'search' && options.includes('--regex')) checkRegexPattern(query); // before any indexing: a bad pattern costs nothing
      const indexingNotices: string[] = []; // lines printed as warnings with the result, not failures
      if (namesRepo && insideGit) indexingNotices.push(`"${last}" is part of the query because this folder is inside ${cwdRepo?.display_name ?? basename(checkout)}; use --repo ${last} to search that repository.`);
      if (namesRepo && !insideGit) indexingNotices.push(`Searching repository ${last}: the last word was taken as the repository name. Use --repo to choose another.`);
      let repos: Array<ReturnType<typeof repoRow>>;
      try { repos = [repoRow(db, repoArg)]; } catch (error) {
        // An unregistered git checkout (a new clone or worktree) is registered and indexed on first use instead of failing.
        if (repoArg) throw error;
        if (!insideGit) {
          // A plain folder that holds repos (a workspace) is searched across all of them.
          repos = (await onboardWorkspace(db, process.cwd(), { spawnIndex: false })).map((child) => repoRow(db, child.id));
          if (!repos.length) throw error;
        } else {
          const onboarding = await ensureRepoOnboarded(process.cwd(), { spawnIndex: false });
          const reason = 'reason' in onboarding ? onboarding.reason : undefined; // 'registered': another process finished first
          if (reason === 'disabled') fail(`${checkout} is not registered, and automatic registration is off. Run \`cairn context repos register\` here, or \`cairn context auto on\`.`, 3);
          if (reason === 'protected') fail(`${checkout} is a home, system or temporary folder, which is not indexed automatically. Run \`cairn context repos register\` here to index it anyway.`, 3);
          repos = [repoRow(db, undefined)];
        }
      }
      // The tracked-file limit applies on every path and before any refresh: an over-limit repo that is not indexed yet is
      // reported at once, instead of starting a background index that exits and leaves the search waiting.
      const maxTrackedFiles = (await loadConfig()).maxTrackedFiles, usable: typeof repos = [], skipped: string[] = [];
      for (const candidate of repos) {
        const indexed = db.prepare('SELECT active_generation AS generation FROM repo_index_state WHERE repo_id = ?').get(candidate.id) as { generation: number | null } | undefined;
        const note = indexed?.generation == null ? await indexWithinLimit(candidate.root_path, maxTrackedFiles, db, candidate.id) : null;
        if (note) skipped.push(`${candidate.display_name}: ${note} Raise maxTrackedFiles in ${join(paths.config, 'config.json')} and retry.`); else usable.push(candidate);
      }
      if (!usable.length) fail(skipped.join(' '), 3);
      repos = usable;
      indexingNotices.push(...skipped);
      const refreshStarted = performance.now();
      for (const repo of repos) {
        try { await refreshIndex(db, repo.id, repo.root_path, { reindex: true, maxFiles: maxTrackedFiles }); }
        catch (error) {
          if (error instanceof FileLimitExceeded) {
            indexingNotices.push(`${repo.display_name}: ${error.message} Raise maxTrackedFiles in ${join(paths.config, 'config.json')} and retry.`);
            continue;
          }
          if (!(error instanceof IndexingInProgress)) throw error;
          const state = db.prepare('SELECT active_generation FROM repo_index_state WHERE repo_id = ?').get(repo.id) as { active_generation: number | null } | undefined;
          if (state?.active_generation == null) return { code: 0, data: error.message };
          indexingNotices.push(`Indexing ${repo.display_name} in the background; the lock wait expired, so results below use the last ready generation and may be stale. Retry shortly.`);
        }
      }
      reportTiming('db_open', databaseElapsed);
      reportTiming('refresh', performance.now() - refreshStarted);
      const queryStarted = performance.now();
      const multi = repos.length > 1; // a workspace: results carry the repo name as a path prefix
      const prefixed = <T extends { path: string }>(repo: (typeof repos)[number], item: T): T => multi ? { ...item, path: `${repo.display_name}/${item.path}` } : item;
      // Records the call for adoption, with the tokens the agent actually received.
      // Same key format the PreToolUse hook uses ("<session_id>-<agent_id>"); the agent id is not in the env, so subagents count under their session.
      const sessionId = process.env.CLAUDE_CODE_SESSION_ID;
      const session = sessionId ? `${sessionId}-` : null;
      // Tokens are counted on what the agent receives: the printed text, or the JSON payload under --json.
      const respond = <T>(data: T, text: string, found: Array<{ path: string }> = [], omitted = 0): Result => {
        const shown = text || (refsMode ? `No references. --refs needs a symbol defined in the repository; for any other text use search --exact "${query}".` : 'No matches.');
        reportTiming('query_pack', performance.now() - queryStarted);
        try { recordToolCall(db, { repoId: multi ? null : repos[0]!.id, tool: group, session, returnedTokens: estimateTokens(compactOutput ? shown : JSON.stringify(data)), ms: Math.round(performance.now() - queryStarted), query: redactSafe(query), paths: multi ? undefined : [...new Set(found.map((item) => item.path))] }); }
        catch (error) { if (isStorageError(error)) throw storageFailure(paths.state, error, 64 * 1024); /* Other telemetry failures must not interrupt the session. */ }
        const warnings = [...indexingNotices, ...(omitted ? [`${omitted} more results omitted (raise --limit or --budget)`] : [])];
        return { code: 0, data: compactOutput && group === 'search' ? shown : data, ...(warnings.length ? { warnings } : {}) };
      };
      const limit = requireCount(option(args, '--limit'), '--limit', refsMode ? 100 : 20);
      const budget = requireCount(option(args, '--budget'), '--budget', group === 'context' ? 1000 : 1500);
      // Every lookup mode stops at the token budget, so a broad query cannot return tens of thousands of tokens; the first item always fits.
      const fit = <T>(items: T[], text: (item: T) => string): T[] => { let used = 0; const kept: T[] = []; for (const item of items) { used += estimateTokens(text(item)); if (kept.length && used > budget) break; kept.push(item); } return kept; };
      // Always ranks a wide set of candidates, so --limit only cuts the list and never changes its order.
      const rankedHits = () => repos.flatMap((repo) => rankCandidates(searchChunks(db, repo.id, query, Math.max(100, limit)), query).map((hit) => prefixed(repo, hit))).sort((a, b) => b.score - a.score);
      if (group === 'search' && refsMode) {
        // Inline form: only an optional repo may follow. Query-word form: exactly one word is the symbol, plus an optional repo.
        const extra = values.length - (repoIndex < 0 ? 0 : 1);
        if (refsInline !== undefined ? extra > 0 : extra !== 1 || /\s/.test(query)) fail('Usage: cairn context search --refs <symbol> [repo], or cairn context search "<symbol>" --refs [repo]', 2);
        const all = repos.flatMap((repo) => searchReferences(db, repo.id, query).map((hit) => prefixed(repo, hit)));
        const shown = fit(all.slice(0, limit), (hit) => `${hit.path}:${hit.line} [${hit.referenceKind}] ${hit.groupName}`);
        const formatted = formatReferences(shown, all.length);
        return respond(shown, formatted, shown, all.length - shown.length);
      }
      if (group === 'search' && (options.includes('--exact') || options.includes('--regex'))) {
        const regex = options.includes('--regex'), within = option(args, '--path')?.replace(/\\/g, '/').toLowerCase();
        const all = repos.flatMap((repo) => exactMatches(db, repo.id, query, { regex, within, pathPrefix: multi ? `${repo.display_name}/` : '' }).map((match) => prefixed(repo, match)));
        // This mode promises every match, so only a budget the caller asked for cuts it below --limit.
        const limited = all.slice(0, requireCount(option(args, '--limit'), '--limit', 100)), shownMatches = option(args, '--budget') === undefined ? limited : fit(limited, (match) => formatExact([match], 1));
        const formatted = formatExact(shownMatches, all.length, all.slice(shownMatches.length));
        return respond(shownMatches, formatted, shownMatches, all.length - shownMatches.length);
      }
      const kind = group === 'search' ? option(args, '--kind') : undefined;
      if (kind) {
        if (!SYMBOL_KINDS.includes(kind)) fail(`--kind for search must be one of ${SYMBOL_KINDS.join(', ')}`, 2);
        // The query's words narrow the list to matching names or paths; `*` lists every symbol of the kind.
        const terms = query === '*' ? [] : (query.match(/[\p{L}\p{N}_]+/gu) ?? []);
        const all = repos.flatMap((repo) => symbolsByKind(db, repo.id, kind, terms).map((hit) => prefixed(repo, hit))), shownHits = fit(all.slice(0, requireCount(option(args, '--limit'), '--limit', 100)), (hit) => formatSymbols([hit], 1));
        return respond(shownHits, formatSymbols(shownHits, all.length), shownHits, all.length - shownHits.length);
      }
      const words = queryTerms(query), kindOf = (word: string) => SYMBOL_KINDS.find((symbolKind) => [symbolKind, `${symbolKind}s`, `${symbolKind}es`].includes(word.toLocaleLowerCase()));
      const isDefinitionWord = (word: string) => /^definitions?$/i.test(word);
      const inferredKind = group === 'search' && words.some(isDefinitionWord) ? words.map(kindOf).find(Boolean) : undefined;
      if (inferredKind) {
        const terms = words.filter((term) => !kindOf(term) && !isDefinitionWord(term));
        const pathTerms = terms.filter((term) => /^(?:frontend|backend|app|routes?|pages?|components?)$/i.test(term));
        const all = repos.flatMap((repo) => symbolsByKind(db, repo.id, inferredKind, terms).filter((hit) => pathTerms.every((term) => hit.path.toLocaleLowerCase().includes(term.toLocaleLowerCase()))).map((hit) => prefixed(repo, hit))), shownHits = fit(all.slice(0, requireCount(option(args, '--limit'), '--limit', 100)), (hit) => formatSymbols([hit], 1));
        return respond(shownHits, formatSymbols(shownHits, all.length), shownHits, all.length - shownHits.length);
      }
      if (group === 'search') {
        const ranked = rankedHits();
        const hits = fit(ranked.filter((hit, index) => ranked.findIndex(other => other.path === hit.path) === index).slice(0, limit), (hit) => formatHit(hit, query));
        const total = repos.reduce((count, repo) => count + countSearchFiles(db, repo.id, query), 0);
        const omitted = Math.max(0, total - hits.length);
        const formatted = `${formatSearch(hits, query)}${omitted ? `\n\n... ${omitted} more results (raise --limit or --budget)` : ''}`;
        return respond(hits.map((hit) => searchRecord(hit, query)), formatted, hits, omitted);
      }
      const results = rankedHits();
      const contextPaths = new Set(results.filter((hit, index) => results.findIndex(other => other.path === hit.path) === index).slice(0, 2).map(hit => hit.path));
      const contextHits = compactOutput ? results.filter(hit => contextPaths.has(hit.path)) : results;
      const packed = packContext(contextHits, budget, query);
      const answer = contextAnswer(packed.items, query);
      return respond({ ...packed, answer }, formatContext(packed.items, query), packed.items, packed.omittedCount);
    } finally { db.close(); }
  }
  if (group === 'task') {
    const db = database(); try {
      if (sub === 'start') {
        const explicitRepo = option(rest, '--repo');
        const parts = positional(rest);
        const checkout = gitRootOf(process.cwd()), insideGit = existsSync(join(checkout, '.git'));
        const repos = allRepos(db);
        const last = parts.at(-1);
        const normPath = (p: string) => p.replace(/\\/g, '/').toLowerCase();
        const canonicalLast = last ? normPath(canonicalize(resolve(last))) : '';
        const resolvedLast = last ? normPath(resolve(last)) : '';
        const target = !explicitRepo && last && parts.length > 1
          ? repos.find((repo) => repo.id === last || normPath(repo.rootPath) === canonicalLast || normPath(repo.rootPath) === resolvedLast || (!insideGit && repo.name.toLowerCase() === last.toLowerCase()))
          : undefined;
        const title = (target ? parts.slice(0, -1) : parts).join(' ');
        if (!title) fail('Usage: cairn context task start <title> [--repo <repo>]', 2);
        return { code: 0, data: createTask(db, repoRow(db, explicitRepo ?? target?.id).id, title) };
      }
      if (sub === 'resume') { const id = positional(rest)[0]; if (!id) fail('Usage: cairn context task resume <id>', 2); const task = db.prepare('SELECT repo_id FROM tasks WHERE id = ?').get(id) as { repo_id: string } | undefined; if (!task) fail(`Task not found: ${id}`, 3); const repo = repoRow(db, task.repo_id); const git = await getWorkingTreeStatus(repo.root_path); const fingerprint = computeWorkingTreeFingerprint(git, await getHeadCommit(repo.root_path) ?? '', git.branch); return { code: 0, data: resumeTask(db, id, fingerprint) }; }
      if (sub === 'checkpoint') { const id = positional(rest)[0]; if (!id) fail('Usage: cairn context task checkpoint <id>', 2); return await checkpointTask(db, id); }
      fail('Use `cairn context task start|resume|checkpoint`.', 2);
    } finally { db.close(); }
  }
  if (group === 'checkpoint') {
    const id = sub; if (!id) fail('Usage: cairn context checkpoint <id>', 2);
    const db = database(); try { return await checkpointTask(db, id); } finally { db.close(); }
  }
  if (group === 'intent') {
    const path = join(paths.instructions, 'intent.md');
    if (sub === 'show') { if (!existsSync(path)) fail('intent.md is missing. Run `cairn context init` first.', 3); return { code: 0, data: parseIntent(await readFile(path, 'utf8')) }; }
    if (sub === 'edit') { await mkdir(paths.instructions, PRIVATE_DIR); if (!existsSync(path)) await writeFile(path, generateDefaultIntent(), 'utf8'); const editor = process.env.EDITOR ?? process.env.VISUAL; if (!editor) fail('$EDITOR is not set.', 3); await new Promise<void>((resolvePromise, reject) => { const child = spawn(editor, [path], { stdio: 'inherit' }); child.once('error', reject); child.once('exit', (code: number | null) => code === 0 ? resolvePromise() : reject(new Error(`Editor exited with code ${code}`))); }); return { code: 0, data: { path } }; }
    fail('Use `cairn context intent show|edit`.', 2);
  }
  if (group === 'health') { const db = database(); try { const repo = repoRow(db, positional(args.slice(1))[0]); const data = await checkRepoHealth(repo.root_path); return { code: findings(data) ? 4 : 0, data, warnings: findings(data) ? ['Health findings were reported.'] : [] }; } finally { db.close(); } }
  if (group === 'portfolio') { const db = database(); try { const repos = allRepos(db).map((repo) => ({ name: repo.name, rootPath: repo.rootPath, registeredAt: repo.registeredAt })); const data = await generatePortfolioSummary(repos); return { code: findings(data.totals) ? 4 : 0, data }; } finally { db.close(); } }
  if (group === 'feedback' && positional(args.slice(1))[0] === 'resolve' && !option(args, '--kind')) {
    const ids = positional(args.slice(1)).slice(1).map(Number);
    if (!ids.length || ids.some((id) => !Number.isInteger(id))) fail('Usage: cairn context feedback resolve <id> [<id>...]', 2);
    const db = database(); try {
      const update = db.prepare('UPDATE lookup_feedback SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL'), now = new Date().toISOString();
      return { code: 0, data: { resolved: ids.filter((id) => update.run(now, id).changes) } };
    } finally { db.close(); }
  }
  if (group === 'feedback' && positional(args.slice(1))[0] === 'replay' && !option(args, '--kind')) {
    const db = database(); try {
      const row = db.prepare('SELECT repo_id AS repoId, query, note FROM lookup_feedback WHERE id = ?').get(Number(positional(args.slice(1))[1])) as { repoId: string | null; query: string | null; note: string } | undefined;
      if (!row?.query || !row.repoId) fail('That report has no query and repository to replay.', 3);
      const ranked = rankCandidates(searchChunks(db, row.repoId, row.query, 20), row.query);
      const now = formatSearch(ranked.filter((hit, index) => ranked.findIndex((other) => other.path === hit.path) === index).slice(0, 5), row.query);
      return { code: 0, data: `Report: ${row.note}\nQuery: ${row.query}\n\nRanked results now:\n${now || '(nothing)'}` };
    } finally { db.close(); }
  }
  if (group === 'feedback' && positional(args.slice(1))[0] === 'list' && !option(args, '--kind')) {
    const db = database(); try {
      const since = duration(option(args, '--since'));
      const all = args.includes('--all') ? 1 : 0;
      const rows = db.prepare('SELECT f.id AS id, f.kind AS kind, f.observed_at AS at, r.display_name AS repo, f.query AS query, f.note AS note, f.returned AS returned, f.resolved_at AS resolvedAt FROM lookup_feedback f LEFT JOIN repositories r ON r.id = f.repo_id WHERE (? IS NULL OR f.observed_at>=?) AND (? = 1 OR f.resolved_at IS NULL) ORDER BY f.id DESC LIMIT ?')
        .all(since ?? null, since ?? null, all, requireCount(option(args, '--limit'), '--limit', 20)) as Array<{ id: number; kind: string; at: string; repo: string | null; query: string | null; note: string; returned: string | null; resolvedAt: string | null }>;
      if (!compactOutput) return { code: 0, data: rows };
      const reports = rows.map((row) => `#${row.id} ${row.kind} ${row.at.slice(0, 10)} ${row.repo ?? '-'}${row.resolvedAt ? ' (resolved)' : ''}\n  query: ${row.query ?? '-'}\n  ${row.note}${row.returned ? `\n  returned: ${(JSON.parse(row.returned) as string[]).slice(0, 5).join(', ')}` : ''}`).join('\n\n') || 'No open feedback.';
      return { code: 0, data: [reports, ...formatSignals(lookupSignals(db, since))].join('\n\n') };
    } finally { db.close(); }
  }
  if (group === 'feedback') {
    // Filed reports are kept for `feedback list`/`replay` and for the stats quality counters.
    const note = positional(args.slice(1)).join(' ').trim(), kind = option(args, '--kind'), query = option(args, '--query'), session = option(args, '--session');
    if (!note || !['miss', 'bad_output', 'error'].includes(kind ?? '') || !query) fail('Usage: cairn context feedback "<what went wrong>" --kind miss|bad_output|error --query "<the cairn context search you ran>" [--session <key>] [--repo <name>]', 2);
    if (note.length < 20 || note.split(/\s+/).length < 4) fail('Feedback needs what went wrong in at least four words and 20 characters, e.g. the query and what came back.', 2); // a one-word note carries no information for the review loop
    const db = database(); try {
      // Feedback must answer a lookup this Claude session really ran through Cairn Context, so a made-up query cannot be filed as evidence.
      // Lookups record "<session id>-". A key may also carry an agent id, and either id can hold hyphens, so compare by prefix.
      // Without a session key (Codex has none) the search must have run in the last hour.
      const ran = session
        ? db.prepare("SELECT 1 FROM tool_calls WHERE tool IN ('search', 'context') AND query = ? AND session <> '' AND substr(?, 1, length(session)) = session LIMIT 1").get(redactSafe(query), `${session}-`)
        : db.prepare("SELECT 1 FROM tool_calls WHERE tool IN ('search', 'context') AND query = ? AND observed_at >= ? LIMIT 1").get(redactSafe(query), new Date(Date.now() - 60 * 60 * 1000).toISOString());
      if (!ran) fail('No Cairn Context search or context with that query ran in this session. Run cairn context search "<query>" first, then file the feedback with the same --query.', 3);
      const returned = db.prepare("SELECT paths FROM tool_calls WHERE tool IN ('search', 'context') AND query = ? ORDER BY id DESC LIMIT 1").get(redactSafe(query!)) as { paths: string | null } | undefined;
      let repoId: string | null = null;
      try { repoId = repoRow(db, option(args, '--repo')).id; } catch { /* Feedback is kept even when the repo is not registered. */ }
      const row = db.prepare('INSERT INTO lookup_feedback (repo_id, session, kind, query, note, observed_at, returned) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(repoId, session ?? null, kind, query === undefined ? null : redactSafe(query), redactSafe(note), new Date().toISOString(), returned?.paths ?? null);
      return { code: 0, data: { recorded: Number(row.lastInsertRowid), kind } };
    } finally { db.close(); }
  }
  if (group === 'stats') {
    const db = database(); try {
      const stats = getStats(db, duration(option(args, '--since')));
      return { code: 0, data: compactOutput
        ? `Adoption: ${stats.adoption.percent == null ? 'incomplete (native sweep counts require --tool-hints)' : `${stats.adoption.percent}%`} of observed lookups through Cairn Context (${stats.adoption.weftCalls} search/context, ${stats.adoption.nativeCalls ?? 'unavailable'} Grep/Glob/Bash search/whole-file Read)
Cairn Context returned: ${stats.toolTokens.returned} tokens
Prompt hook: ${stats.promptHook.injections} injections, ${stats.promptHook.returned} tokens
Read a returned file after a lookup: ${stats.observability.followThroughPercent === 'measured' ? `${stats.quality.followThroughPercent}%` : 'n/a (needs --tool-hints)'}
Fell back to a sweep after a lookup: ${stats.observability.fallbackPercent === 'measured' ? `${stats.quality.fallbackPercent}%` : 'n/a (needs --tool-hints)'}; feedback filed: ${stats.quality.feedback.miss} miss, ${stats.quality.feedback.bad_output} bad output, ${stats.quality.feedback.error} error`
        : stats };
    } finally { db.close(); }
  }
  if (group === 'bench' && sub === 'retrieval') {
    const db = database();
    try {
      const repo = repoRow(db, option(rest, '--repo'));
      const indexStarted = Date.now();
      await indexRepository(db, repo.id, repo.root_path);
      const indexMs = Date.now() - indexStarted;
      const queryFile = join(process.cwd(), 'tests', 'cairn', 'golden', 'queries.json');
      if (!existsSync(queryFile)) fail(`Golden query file not found: ${queryFile}`, 3);
      const queries = (JSON.parse(await readFile(queryFile, 'utf8')) as RetrievalQuery[]).filter((query) => query.repo ? query.repo === repo.display_name : resolve(repo.root_path) === resolve(process.cwd()));
      const report = await runRetrievalBenchmark(db, repo.id, repo.root_path, queries, join(paths.state, 'benchmarks'), indexMs);
      return { code: 0, data: report };
    } finally { db.close(); }
  }
  if (group === 'bench') fail('Use `cairn context bench retrieval [--repo <name>] [--json]`.', 2);
  if (group === 'clean') {
    const db = database(); try {
      const scope = option(args, '--scope', 'indexes'); if (!['indexes', 'all'].includes(scope!)) fail('--scope must be indexes or all', 2);
      const rows = db.prepare(`SELECT g.id FROM index_generations g LEFT JOIN repo_index_state s ON s.repo_id = g.repo_id
        WHERE g.id != COALESCE(s.active_generation, -1) AND (g.status != 'ready' OR datetime(g.completed_at) < datetime('now', '-7 days'))
        AND g.id NOT IN (SELECT id FROM index_generations newer WHERE newer.repo_id = g.repo_id AND newer.status = 'ready' AND newer.id != COALESCE(s.active_generation, -1) ORDER BY newer.id DESC LIMIT 1)`).all() as Array<{ id: number }>;
      const { retentionDays } = await loadConfig();
      const oldTelemetry = scope === 'all' ? (db.prepare('SELECT COUNT(*) AS count FROM tool_calls WHERE observed_at < ?').get(new Date(Date.now() - retentionDays * 86_400_000).toISOString()) as { count: number }).count : 0;
      const dryRun = args.includes('--dry-run');
      if (!dryRun && !args.includes('--yes')) fail('Confirmation required; rerun with --yes.', 5);
      let maintenance;
      if (!dryRun) {
        const del = db.prepare('DELETE FROM index_generations WHERE id = ?');
        db.transaction(() => {
          for (const row of rows) del.run(row.id);
        })();
        if (scope === 'all') maintenance = runMaintenance(db, paths.state, { retentionDays });
        db.exec('VACUUM');
      }
      return { code: 0, data: { removed: dryRun ? 0 : rows.length + oldTelemetry, planned: rows.length + oldTelemetry, dryRun, ...(maintenance ? { maintenance } : {}) } };
    } finally { db.close(); }
  }
  if (group === 'migrate' && sub === 'devpulse') {
    const source = option(args, '--source') ?? process.env.DEVPULSE_CONFIG ?? join(process.env.HOME ?? process.env.USERPROFILE ?? process.cwd(), '.devpulse');
    const sourceDir = basename(source).toLowerCase() === 'config.toml' ? resolve(source, '..') : source;
    if (!existsSync(sourceDir)) fail(`DevPulse source not found: ${sourceDir}`, 3);
    const data = await migrateDevPulse({ sourcePath: source, dryRun: args.includes('--dry-run') });
    return { code: data.warnings.length ? 4 : 0, data, warnings: data.warnings };
  }
  fail(`Unknown command: ${group ?? ''}`, 2);
}

const VALUE_FLAGS = new Set(['--name', '--limit', '--budget', '--scope', '--since', '--source', '--harness', '--repo', '--task', '--timeout', '--kind', '--refs', '--query', '--session', '--path']);
export const KNOWN_FLAGS = new Set([...VALUE_FLAGS, '--force', '--repair', '--dry-run', '--yes', '--global', '--suggest', '--uninstall', '--portable', '--exact', '--regex', '--all', '--tool-hints', '--hooks']);

function validateFlags(args: string[]): void {
  const valueFlags = VALUE_FLAGS;
  const known = KNOWN_FLAGS;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') break;
    if (!arg.startsWith('--')) continue;
    if (!known.has(arg)) fail(`Unknown option: ${arg}`, 2);
    // --refs may stand alone: `search "<symbol>" --refs` takes its symbol from the query words.
    if (valueFlags.has(arg) && arg !== '--refs' && (!args[i + 1] || args[i + 1]!.startsWith('--'))) fail(`${arg} requires a value`, 2);
  }
}

function findings(value: HealthReport | { unmergedBranches: number; staleBranches: number; todoCount: number; dirtyFilesCount: number }): number {
  const report = value as HealthReport;
  if (Array.isArray(report.unmergedBranches)) return Number(report.unmergedBranches.length + report.staleBranches.length + report.todoCount + report.dirtyFilesCount > 0);
  const totals = value as { unmergedBranches: number; staleBranches: number; todoCount: number; dirtyFilesCount: number };
  return Number(totals.unmergedBranches + totals.staleBranches + totals.todoCount + totals.dirtyFilesCount > 0);
}
