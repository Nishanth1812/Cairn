// Setup, onboarding, instructions, hooks, and doctor commands.
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { loadConfig, saveConfig } from '../../config/manager.js';
import { commandOnPath } from '../../core/env.js';
import { getGitRoot } from '../../core/gitstate/gitRunner.js';
import { generateDefaultIntent } from '../../core/intents/intentParser.js';
import { checkWindowsDirectoryAcl, restrictDirectoryToOwnerSync } from '../../core/security/windowsAcl.js';
import { CLAUDE_CODE_GUIDELINES, installClaudeHooks, nodeCommand, syncClaudeInstructions, uninstallClaudeHooks } from '../../integrations/claude-code/index.js';
import { CODEX_GUIDELINES, syncCodexInstructions } from '../../integrations/codex/index.js';
import { checkIntegrations } from '../../integrations/doctor.js';
import { checkInstructions } from '../../integrations/instructions.js';
import { setupWeft, type Harness } from '../../integrations/setup.js';
import { repairCorruptDatabase } from '../../storage/db.js';
import { allRepos, database, dbFile, DEFAULT_HARNESSES, fail, isHarness, option, paths, positional, PRIVATE_DIR, validateFlags, withMigrateWarnings, type Result } from './shared.js';

const LARGE_DB_PROGRESS_BYTES = 32 * 1024 * 1024;
const LARGE_DB_WARN_BYTES = 100 * 1024 * 1024;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export async function runSetupDoctorCommand(args: string[], compactOutput = false): Promise<Result> {
  const [group, sub] = args;
  validateFlags(args);
  if (group === 'init') {
    for (const dir of [paths.config, paths.instructions, paths.state, paths.cache]) {
      const existed = existsSync(dir);
      await mkdir(dir, PRIVATE_DIR);
      if (!existed) restrictDirectoryToOwnerSync(dir);
    }
    const config = await loadConfig();
    if (!existsSync(join(paths.config, 'config.json'))) await saveConfig(config);
    const db = database(false); db.close();
    const intentPath = join(paths.instructions, 'intent.md');
    if (!existsSync(intentPath)) await writeFile(intentPath, generateDefaultIntent(), 'utf8');
    const data = { initialized: true, paths };
    if (compactOutput) {
      return withMigrateWarnings({ code: 0, data: `Initialized Cairn Context.\n  config: ${paths.config}\n  state:  ${paths.state}\nNext: run \`cairn context setup\` to install managed instructions.` });
    }
    return withMigrateWarnings({ code: 0, data });
  }
  if (group === 'setup') {
    const home = process.env.HOME ?? process.env.USERPROFILE ?? process.cwd();
    const selected = (option(args, '--harness', DEFAULT_HARNESSES.join(',')) ?? '').split(',');
    if (selected.some((value) => !isHarness(value))) fail('--harness must be claude-code,codex,opencode,or t3', 2);
    const dryRun = args.includes('--dry-run'), uninstall = args.includes('--uninstall');
    const data = await setupWeft({ home, harnesses: selected as Harness[], dryRun, uninstall, hooks: args.includes('--hooks'), toolHints: args.includes('--tool-hints') });
    if (!dryRun) { const config = await loadConfig(); config.autoOnboard = !uninstall; await saveConfig(config); }
    if (compactOutput) {
      const items = data as Array<{ path?: string; modified?: boolean }>;
      const changed = items.filter((item) => item.modified).length;
      const summary = [
        `${uninstall ? 'Uninstalled' : 'Updated'} Cairn setup (${selected.join(', ')})${dryRun ? ' [dry-run]' : ''}: ${changed} file(s) ${dryRun ? 'would change' : 'changed'}.`,
        ...items.filter((item) => item.path).map((item) => `  ${item.modified ? (dryRun ? 'would update' : 'updated') : 'unchanged'}: ${item.path}`),
      ];
      return { code: 0, data: summary.join('\n') };
    }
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
    const repair = args.includes('--repair');
    if (repair && !args.includes('--yes')) fail('Confirmation required; rerun with --repair --yes.', 5);
    if (!existsSync(dbFile) && !repair) fail('Cairn Context is not initialized. Run `cairn context init` first.', 3);
    const preflight = await repairCorruptDatabase(paths.state, repair, {
      onProgress: (sizeBytes) => {
        if (compactOutput && sizeBytes >= LARGE_DB_PROGRESS_BYTES) {
          process.stderr.write(`Checking SQLite database (${formatBytes(sizeBytes)})...\n`);
        }
      },
    });
    const onPath = commandOnPath('cairn');
    const home = process.env.HOME ?? process.env.USERPROFILE ?? process.cwd();
    if (preflight.integrity !== 'ok' && !preflight.backup && preflight.integrity !== 'missing') {
      const integrations = await checkIntegrations(home);
      const isBusy = /^unreadable \(SQLITE_(?:BUSY|LOCKED)/.test(preflight.integrity);
      const code = isBusy ? 1 : 6;
      const status = isBusy ? 'error' : 'integrity_violation';
      const data = { node: process.version, database: preflight.integrity, databaseSizeBytes: preflight.sizeBytes, repositories: null, cairnOnPath: onPath, weftOnPath: onPath, integrations };
      const warnings = isBusy
        ? [`SQLite database is busy (${preflight.integrity}); retry after other Cairn operations finish.`]
        : [`SQLite quick_check: ${preflight.integrity}`, 'Run `cairn context doctor --repair --yes` to move the damaged database aside and create a fresh one.'];
      if (compactOutput) {
        const lines = [
          `node: ${process.version}`,
          `database: ${preflight.integrity} (${formatBytes(preflight.sizeBytes)})`,
          `cairn on PATH: ${onPath ? 'yes' : 'no'}`,
          ...integrations.map((item) => `${item.id}: ${item.status}${item.detail ? ` (${item.detail})` : ''}${item.fix ? `; fix: ${item.fix}` : ''}`),
        ];
        return { code, status, data: lines.join('\n'), warnings };
      }
      return { code, status, data, warnings };
    }
    const db = database(false);
    try {
      // Only run quick_check again if the database was just replaced/created; otherwise reuse the single preflight result.
      const integrity = preflight.backup || preflight.integrity === 'missing'
        ? (db.pragma('quick_check(1)', { simple: true }) as string)
        : preflight.integrity;
      const warnings: string[] = [];
      if (integrity !== 'ok') warnings.push(`SQLite quick_check: ${integrity}`);
      if (preflight.sizeBytes >= LARGE_DB_WARN_BYTES) {
        warnings.push(`Database is ${formatBytes(preflight.sizeBytes)}; run \`cairn context clean --scope all --yes\` to prune old generations and telemetry.`);
      }
      const aclCheck = checkWindowsDirectoryAcl(paths.state);
      if (!aclCheck.safe) {
        warnings.push(`State directory ${paths.state} grants permissions to extra principals (${aclCheck.principals.join(', ')}); restrict ACLs to your user account.`);
      }
      const integrations = await checkIntegrations(home);
      const hooksLog = await readFile(join(paths.state, 'hooks.log'), 'utf8').then((value) => value.trim().slice(-500)).catch(() => '');
      const repoCount = allRepos(db).length;
      const anyInstructionsInstalled = integrations.some((item) => item.id.endsWith('instructions') && item.status === 'installed');
      const setupIssues = integrations.filter((item) =>
        item.status === 'conflict' ||
        item.status === 'stale' ||
        (item.id === 'claude-code hooks' && item.status === 'missing') ||
        (!anyInstructionsInstalled && item.id === 'claude-code instructions' && item.status === 'missing'),
      );
      if (setupIssues.length) warnings.push(`${setupIssues.length} required integration check(s) need attention.`);
      const code = integrity !== 'ok' ? 6 : setupIssues.length ? 4 : 0;
      const data = {
        node: process.version,
        database: integrity,
        databaseSizeBytes: preflight.sizeBytes,
        repairedFrom: preflight.backup ?? null,
        hookLog: hooksLog,
        repositories: repoCount,
        cairnOnPath: onPath,
        weftOnPath: onPath,
        integrations,
      };
      if (compactOutput) {
        const lines = [
          `node: ${process.version}`,
          `database: ${integrity} (${formatBytes(preflight.sizeBytes)}, ${repoCount} repositories)`,
          `cairn on PATH: ${onPath ? 'yes' : 'no'}`,
          ...integrations.map((item) => `${item.id}: ${item.status}${item.detail ? ` (${item.detail})` : ''}${item.fix ? `; fix: ${item.fix}` : ''}`),
          ...(hooksLog ? [`hooks.log (tail):\n${hooksLog}`] : []),
        ];
        return withMigrateWarnings({ code, data: lines.join('\n'), warnings });
      }
      return withMigrateWarnings({ code, data, warnings });
    } finally { db.close(); }
  }
  if (group === 'hooks') {
    const options = { projectRoot: process.cwd(), home: process.env.HOME ?? process.env.USERPROFILE, global: args.includes('--global'), dryRun: args.includes('--dry-run') };
    // Calling node on the real CLI path skips the npm shim (~270ms per hook on Windows); --portable keeps plain `cairn context`.
    if (sub === 'install') return { code: 0, data: await installClaudeHooks({ ...options, toolHints: args.includes('--tool-hints'), bin: args.includes('--portable') || !process.argv[1] ? 'cairn context' : nodeCommand(realpathSync(resolve(process.argv[1]))) }) };
    if (sub === 'uninstall') return { code: 0, data: await uninstallClaudeHooks(options) };
    fail('Use `cairn context hooks install|uninstall [--global] [--dry-run]`.', 2);
  }
  if (group === 'onboard') {
    const target = positional(args.slice(1))[0] ?? process.cwd();
    // Uses the same default harness list as `setup`; with --harness only the files those harnesses read are written.
    const harnessFlag = option(args, '--harness');
    const harnesses = (harnessFlag ?? DEFAULT_HARNESSES.join(',')).split(',');
    if (harnesses.some((value) => !isHarness(value))) fail('--harness must be claude-code, codex, opencode, or t3 (comma-separated)', 2);
    const wantsClaude = harnessFlag === undefined || harnesses.some((value) => value === 'claude-code' || value === 't3');
    const wantsAgents = harnessFlag === undefined || harnesses.some((value) => value === 'codex' || value === 'opencode' || value === 't3');
    const { runManageCommand } = await import('./manage.js');
    const registered = await runManageCommand(['repos', 'register', target]);
    const repo = registered.data as { id: string };
    const indexed = await runManageCommand(['index', repo.id]);
    const root = await getGitRoot(target); if (!root) fail(`Not a Git repository: ${target}`, 3);
    const instructions = [
      ...(wantsClaude ? [await syncClaudeInstructions(root, CLAUDE_CODE_GUIDELINES)] : []),
      ...(wantsAgents ? [await syncCodexInstructions(root, CODEX_GUIDELINES)] : []),
    ];
    return withMigrateWarnings({ code: 0, data: { registered: registered.data, indexed: indexed.data, instructions } });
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
  fail(`Unknown command: ${group ?? ''}`, 2);
}
