// Repository management, indexing, tasks, verification, health, feedback, stats, bench, clean, and migrate commands.
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { basename, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { loadConfig } from '../../config/manager.js';
import { normalizeCanonicalPath } from '../../config/paths.js';
import { runRetrievalBenchmark, type RetrievalQuery } from '../../bench/retrieval.js';
import { rankCandidates } from '../../context/ranker.js';
import { searchChunks } from '../../context/search.js';
import { computeWorkingTreeFingerprint } from '../../core/fingerprint/hasher.js';
import { getGitRoot, getHeadCommit, getWorkingTreeStatus } from '../../core/gitstate/gitRunner.js';
import { generateDefaultIntent, parseIntent } from '../../core/intents/intentParser.js';
import { fuzzyFindRepo } from '../../core/registry/repoRegistry.js';
import { redactSafe } from '../../core/security/redactor.js';
import { checkRepoHealth, type HealthReport } from '../../health/healthChecker.js';
import { generatePortfolioSummary } from '../../health/portfolio.js';
import { FileLimitExceeded, indexRepository } from '../../indexer/indexer.js';
import { createTask, recordVerification, resumeTask, saveCheckpoint } from '../../memory/taskManager.js';
import { migrateDevPulse } from '../../migration/devpulse/migrator.js';
import { indexWithinLimit } from '../../onboarding/auto.js';
import { runMaintenance } from '../../storage/maintenance.js';
import { formatSignals, getStats, lookupSignals } from '../../telemetry/stats.js';
import { runVerification, shellCommand } from '../../verification/runner.js';
import { suggestChecks } from '../../verification/suggest.js';
import { formatSearch } from '../format.js';
import { allRepos, canonicalize, database, duration, fail, gitRootOf, option, optionsOf, paths, positional, PRIVATE_DIR, repoRow, requireCount, validateFlags, withMigrateWarnings, type Result } from './shared.js';

function findings(value: HealthReport | { unmergedBranches: number; staleBranches: number; todoCount: number; dirtyFilesCount: number }): number {
  const report = value as HealthReport;
  if (Array.isArray(report.unmergedBranches)) return Number(report.unmergedBranches.length + report.staleBranches.length + report.todoCount + report.dirtyFilesCount > 0);
  const totals = value as { unmergedBranches: number; staleBranches: number; todoCount: number; dirtyFilesCount: number };
  return Number(totals.unmergedBranches + totals.staleBranches + totals.todoCount + totals.dirtyFilesCount > 0);
}

async function checkpointTask(db: Database.Database, id: string): Promise<Result> {
  const task = db.prepare('SELECT repo_id FROM tasks WHERE id = ?').get(id) as { repo_id: string } | undefined;
  if (!task) fail(`Task not found: ${id}`, 3);
  const repo = repoRow(db, task.repo_id);
  const git = await getWorkingTreeStatus(repo.root_path);
  const head = await getHeadCommit(repo.root_path);
  const fingerprint = computeWorkingTreeFingerprint(git, head ?? '', git.branch);
  return withMigrateWarnings({ code: 0, data: saveCheckpoint(db, { taskId: id, workingTreeFingerprint: fingerprint, ...(head ? { revision: head } : {}) }) });
}

export async function runManageCommand(args: string[], compactOutput = false): Promise<Result> {
  const [group, sub, ...rest] = args;
  validateFlags(args);
  if (group === 'verify') {
    const separator = args.indexOf('--'), commandWords = separator < 0 ? [] : args.slice(separator + 1);
    const command = commandWords.length ? shellCommand(commandWords) : '';
    const displayCommand = commandWords.length <= 1 ? command : commandWords.map((word) => /[\s"]/.test(word) ? JSON.stringify(word) : word).join(' ');
    const root = await getGitRoot(process.cwd()); if (!root) fail('Current directory is not a Git repository.', 3);
    const db = database();
    try {
      const repo = repoRow(db), status = await getWorkingTreeStatus(root);
      if (!command || optionsOf(args).includes('--suggest')) return withMigrateWarnings({ code: 0, data: await suggestChecks(root, [...status.staged, ...status.unstaged, ...status.untracked]) });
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
      return withMigrateWarnings({ code: record.exitCode, data: record });
    } finally { db.close(); }
  }
  if (group === 'repos') {
    if (sub === 'list') { const db = database(); try { return withMigrateWarnings({ code: 0, data: allRepos(db) }); } finally { db.close(); } }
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
        return withMigrateWarnings(registered);
      } finally { db.close(); }
    }
    if (sub === 'unregister') {
      const name = positional(rest)[0]; if (!name) fail('Usage: cairn context repos unregister <repo>', 2);
      const db = database(); try {
        const repo = repoRow(db, name);
        db.transaction(() => {
          // Clear active_generation explicitly before cascade deletion (active_generation FK is ON DELETE NO ACTION).
          db.prepare('UPDATE repo_index_state SET active_generation = NULL WHERE repo_id = ?').run(repo.id);
          db.prepare('DELETE FROM repositories WHERE id = ?').run(repo.id);
        }).immediate();
        return withMigrateWarnings({ code: 0, data: { unregistered: repo.display_name } });
      } finally { db.close(); }
    }
    if (sub === 'fuzzy') {
      const query = positional(rest).join(' '); if (!query) fail('Usage: cairn context repos fuzzy <query>', 2);
      const db = database(); try { const rows = allRepos(db); const result = fuzzyFindRepo(query, rows.map(({ name, rootPath, registeredAt }) => ({ name, rootPath, registeredAt }))); return withMigrateWarnings({ code: result.match ? 0 : 4, data: result, warnings: result.match ? [] : ['No unique repository match.'] }); } finally { db.close(); }
    }
    if (sub === 'status') {
      const db = database(); try { const repo = repoRow(db, positional(rest)[0]); const git = await getWorkingTreeStatus(repo.root_path); const index = db.prepare('SELECT active_generation FROM repo_index_state WHERE repo_id = ?').get(repo.id); const config = db.prepare('SELECT config_json FROM repositories WHERE id = ?').get(repo.id) as { config_json: string }; const note = (JSON.parse(config.config_json) as { weftOnboardingNote?: string }).weftOnboardingNote; return withMigrateWarnings({ code: 0, data: { repo, git, index, ...(note ? { onboardingNote: note } : {}) } }); } finally { db.close(); }
    }
    fail('Use `cairn context repos register|unregister|list|fuzzy|status`.', 2);
  }
  if (group === 'index') {
    const db = database(); try {
      const repo = repoRow(db, positional(args.slice(1))[0]);
      const config = await loadConfig();
      const note = await indexWithinLimit(repo.root_path, config.maxTrackedFiles, db, repo.id);
      if (note) return withMigrateWarnings({ code: 0, data: { skipped: true, note } });
      try {
        return withMigrateWarnings({ code: 0, data: await indexRepository(db, repo.id, repo.root_path, { force: args.includes('--force'), maxFiles: config.maxTrackedFiles }) });
      } catch (error) {
        if (error instanceof FileLimitExceeded) return withMigrateWarnings({ code: 0, data: { skipped: true, note: error.message } });
        throw error;
      }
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
        return withMigrateWarnings({ code: 0, data: createTask(db, repoRow(db, explicitRepo ?? target?.id).id, title) });
      }
      if (sub === 'resume') { const id = positional(rest)[0]; if (!id) fail('Usage: cairn context task resume <id>', 2); const task = db.prepare('SELECT repo_id FROM tasks WHERE id = ?').get(id) as { repo_id: string } | undefined; if (!task) fail(`Task not found: ${id}`, 3); const repo = repoRow(db, task.repo_id); const git = await getWorkingTreeStatus(repo.root_path); const fingerprint = computeWorkingTreeFingerprint(git, await getHeadCommit(repo.root_path) ?? '', git.branch); return withMigrateWarnings({ code: 0, data: resumeTask(db, id, fingerprint) }); }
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
  if (group === 'health') { const db = database(); try { const repo = repoRow(db, positional(args.slice(1))[0]); const data = await checkRepoHealth(repo.root_path, db, repo.id); return withMigrateWarnings({ code: findings(data) ? 4 : 0, data, warnings: findings(data) ? ['Health findings were reported.'] : [] }); } finally { db.close(); } }
  if (group === 'portfolio') { const db = database(); try { const repos = allRepos(db).map((repo) => ({ name: repo.name, rootPath: repo.rootPath, registeredAt: repo.registeredAt })); const data = await generatePortfolioSummary(repos); return withMigrateWarnings({ code: findings(data.totals) ? 4 : 0, data }); } finally { db.close(); } }
  if (group === 'feedback' && positional(args.slice(1))[0] === 'resolve' && !option(args, '--kind')) {
    const ids = positional(args.slice(1)).slice(1).map(Number);
    if (!ids.length || ids.some((id) => !Number.isInteger(id))) fail('Usage: cairn context feedback resolve <id> [<id>...]', 2);
    const db = database(); try {
      const update = db.prepare('UPDATE lookup_feedback SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL'), now = new Date().toISOString();
      return withMigrateWarnings({ code: 0, data: { resolved: ids.filter((id) => update.run(now, id).changes) } });
    } finally { db.close(); }
  }
  if (group === 'feedback' && positional(args.slice(1))[0] === 'replay' && !option(args, '--kind')) {
    const db = database(); try {
      const row = db.prepare('SELECT repo_id AS repoId, query, note FROM lookup_feedback WHERE id = ?').get(Number(positional(args.slice(1))[1])) as { repoId: string | null; query: string | null; note: string } | undefined;
      if (!row?.query || !row.repoId) fail('That report has no query and repository to replay.', 3);
      const ranked = rankCandidates(searchChunks(db, row.repoId, row.query, 20), row.query);
      const now = formatSearch(ranked.filter((hit, index) => ranked.findIndex((other) => other.path === hit.path) === index).slice(0, 5), row.query);
      return withMigrateWarnings({ code: 0, data: `Report: ${row.note}\nQuery: ${row.query}\n\nRanked results now:\n${now || '(nothing)'}` });
    } finally { db.close(); }
  }
  if (group === 'feedback' && positional(args.slice(1))[0] === 'list' && !option(args, '--kind')) {
    const db = database(); try {
      const since = duration(option(args, '--since'));
      const all = args.includes('--all') ? 1 : 0;
      const rows = db.prepare('SELECT f.id AS id, f.kind AS kind, f.observed_at AS at, r.display_name AS repo, f.query AS query, f.note AS note, f.returned AS returned, f.resolved_at AS resolvedAt FROM lookup_feedback f LEFT JOIN repositories r ON r.id = f.repo_id WHERE (? IS NULL OR f.observed_at>=?) AND (? = 1 OR f.resolved_at IS NULL) ORDER BY f.id DESC LIMIT ?')
        .all(since ?? null, since ?? null, all, requireCount(option(args, '--limit'), '--limit', 20)) as Array<{ id: number; kind: string; at: string; repo: string | null; query: string | null; note: string; returned: string | null; resolvedAt: string | null }>;
      if (!compactOutput) return withMigrateWarnings({ code: 0, data: rows });
      const reports = rows.map((row) => `#${row.id} ${row.kind} ${row.at.slice(0, 10)} ${row.repo ?? '-'}${row.resolvedAt ? ' (resolved)' : ''}\n  query: ${row.query ?? '-'}\n  ${row.note}${row.returned ? `\n  returned: ${(JSON.parse(row.returned) as string[]).slice(0, 5).join(', ')}` : ''}`).join('\n\n') || 'No open feedback.';
      return withMigrateWarnings({ code: 0, data: [reports, ...formatSignals(lookupSignals(db, since))].join('\n\n') });
    } finally { db.close(); }
  }
  if (group === 'feedback') {
    const note = positional(args.slice(1)).join(' ').trim(), kind = option(args, '--kind'), query = option(args, '--query'), session = option(args, '--session');
    if (!note || !['miss', 'bad_output', 'error'].includes(kind ?? '') || !query) fail('Usage: cairn context feedback "<what went wrong>" --kind miss|bad_output|error --query "<the cairn context search you ran>" [--session <key>] [--repo <name>]', 2);
    if (note.length < 20 || note.split(/\s+/).length < 4) fail('Feedback needs what went wrong in at least four words and 20 characters, e.g. the query and what came back.', 2);
    const db = database(); try {
      const ran = session
        ? db.prepare("SELECT 1 FROM tool_calls WHERE tool IN ('search', 'context') AND query = ? AND session <> '' AND substr(?, 1, length(session)) = session LIMIT 1").get(redactSafe(query), `${session}-`)
        : db.prepare("SELECT 1 FROM tool_calls WHERE tool IN ('search', 'context') AND query = ? AND observed_at >= ? LIMIT 1").get(redactSafe(query), new Date(Date.now() - 60 * 60 * 1000).toISOString());
      if (!ran) fail('No Cairn Context search or context with that query ran in this session. Run cairn context search "<query>" first, then file the feedback with the same --query.', 3);
      const returned = db.prepare("SELECT paths FROM tool_calls WHERE tool IN ('search', 'context') AND query = ? ORDER BY id DESC LIMIT 1").get(redactSafe(query!)) as { paths: string | null } | undefined;
      let repoId: string | null = null;
      try { repoId = repoRow(db, option(args, '--repo')).id; } catch { /* Feedback is kept even when the repo is not registered. */ }
      const row = db.prepare('INSERT INTO lookup_feedback (repo_id, session, kind, query, note, observed_at, returned) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(repoId, session ?? null, kind, query === undefined ? null : redactSafe(query), redactSafe(note), new Date().toISOString(), returned?.paths ?? null);
      return withMigrateWarnings({ code: 0, data: { recorded: Number(row.lastInsertRowid), kind } });
    } finally { db.close(); }
  }
  if (group === 'stats') {
    const db = database(); try {
      const stats = getStats(db, duration(option(args, '--since')));
      return withMigrateWarnings({ code: 0, data: compactOutput
        ? `Adoption: ${stats.adoption.percent == null ? 'incomplete (native sweep counts require --tool-hints)' : `${stats.adoption.percent}%`} of observed lookups through Cairn Context (${stats.adoption.cairnCalls} search/context, ${stats.adoption.nativeCalls ?? 'unavailable'} Grep/Glob/Bash search/whole-file Read)
Cairn Context returned: ${stats.toolTokens.returned} tokens
Prompt hook: ${stats.promptHook.injections} injections, ${stats.promptHook.returned} tokens
Read a returned file after a lookup: ${stats.observability.followThroughPercent === 'measured' ? `${stats.quality.followThroughPercent}%` : 'n/a (needs --tool-hints)'}
Fell back to a sweep after a lookup: ${stats.observability.fallbackPercent === 'measured' ? `${stats.quality.fallbackPercent}%` : 'n/a (needs --tool-hints)'}; feedback filed: ${stats.quality.feedback.miss} miss, ${stats.quality.feedback.bad_output} bad output, ${stats.quality.feedback.error} error`
        : stats });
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
      return withMigrateWarnings({ code: 0, data: report });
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
      let vacuumed = false;
      if (!dryRun) {
        const del = db.prepare('DELETE FROM index_generations WHERE id = ?');
        db.transaction(() => {
          for (const row of rows) del.run(row.id);
        })();
        if (scope === 'all') maintenance = runMaintenance(db, paths.state, { retentionDays });
        const pageCount = Number(db.pragma('page_count', { simple: true }) ?? 0);
        const freelistCount = Number(db.pragma('freelist_count', { simple: true }) ?? 0);
        const autoVacuum = Number(db.pragma('auto_vacuum', { simple: true }) ?? 0);
        // Only run a full exclusive VACUUM when `--force` is passed or reclaimed free pages exceed 20% (and at least 1,000 pages).
        if (args.includes('--force') || (freelistCount >= 1000 && pageCount > 0 && freelistCount / pageCount >= 0.2)) {
          db.exec('VACUUM');
          vacuumed = true;
        } else if (autoVacuum === 2 && freelistCount > 0) {
          db.pragma(`incremental_vacuum(${Math.min(freelistCount, 2000)})`);
        }
      }
      return withMigrateWarnings({ code: 0, data: { removed: dryRun ? 0 : rows.length + oldTelemetry, planned: rows.length + oldTelemetry, dryRun, vacuumed, ...(maintenance ? { maintenance } : {}) } });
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
