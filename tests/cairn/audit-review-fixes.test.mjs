// Regression tests for every finding from the Claude Sonnet 5.6 end-to-end review:
// H1 (planted icacls.exe), H2 (session-start with auto off / protected dir), H3 (non-ASCII uppercase path),
// M1 (clean-tree fast path after in-place index patch), M2 (repo growing past maxTrackedFiles still patches edits),
// M3 (tracked files under build/dist or excluded by info/exclude stay indexed), M4 (doctor exits 4 on stale block),
// plus in-repo CLAUDE.md -> AGENTS.md symlink tolerance and project .claude/settings.json symlink refusal.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { cliFixture } from './cliFixture.mjs';
import { isolatedHome } from './isolatedHome.mjs';
import { stateDbPath } from './stateDb.mjs';

const BIN = resolve('bin/cairn.mjs');
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

test('H1: a planted icacls.exe in the working directory is never executed', { skip: process.platform !== 'win32' && 'Windows-only executable search behavior' }, () => {
  const work = mkdtempSync(join(tmpdir(), 'cairn-icacls-cwd-'));
  const home = mkdtempSync(join(tmpdir(), 'cairn-icacls-home-'));
  try {
    // Plant a canary icacls.exe (copy of whoami.exe — harmless if ever run, or better, check icacls.cmd / icacls.exe via exit behavior).
    // Even stronger: copy cmd.exe or write a tiny marker-creating .exe? Using System32\whoami.exe as icacls.exe would fail /inheritance:r
    // and leave the state dir with inherited ACEs; verify the real System32\icacls.exe ran and restricted the state dir!
    copyFileSync(join(process.env.SystemRoot, 'System32', 'whoami.exe'), join(work, 'icacls.exe'));
    const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, 'r'), LOCALAPPDATA: join(home, 'l'), XDG_CONFIG_HOME: join(home, 'c'), XDG_STATE_HOME: join(home, 's'), XDG_CACHE_HOME: join(home, 'k') };
    const res = spawnSync(process.execPath, [BIN, 'context', 'init'], { cwd: work, env, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const stateDir = join(home, 'l', 'weft', 'state');
    const acl = spawnSync(join(process.env.SystemRoot, 'System32', 'icacls.exe'), [stateDir], { encoding: 'utf8' });
    assert.equal(acl.status, 0);
    assert.doesNotMatch(acl.stdout, /\(I\)/, 'real System32 icacls.exe must have stripped inherited ACEs');
    assert.doesNotMatch(acl.stdout, /CodexSandboxUsers|Everyone|BUILTIN\\Users/i, 'real System32 icacls.exe must have restricted the state dir');
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 });
    rmSync(home, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 });
  }
});

test('H2: session-start still injects context for registered repos when autoOnboard is off or repo is in TEMP', () => {
  const { home, cli, remove } = isolatedHome('h2-session');
  const tempRepo = mkdtempSync(join(tmpdir(), 'cairn-h2-temp-'));
  try {
    git(tempRepo, 'init', '-q', '-b', 'main');
    writeFileSync(join(tempRepo, 'a.js'), 'export const a = 1;\n');
    git(tempRepo, 'add', '-A');
    git(tempRepo, 'commit', '-q', '-m', 'init');
    assert.equal(cli(['init']).status, 0);
    assert.equal(cli(['hook', 'maintenance']).status, 0);
    assert.equal(cli(['repos', 'register', tempRepo]).status, 0);

    // Explicitly registered repo inside TEMP (protected dir) still gets session-start output.
    const inTemp = cli(['hook', 'session-start'], { cwd: tempRepo, input: '{}' });
    assert.equal(inTemp.status, 0, inTemp.stderr);
    assert.match(inTemp.stdout, /Repo cairn-h2-temp-/);

    // Turning auto-onboarding off must not silence session-start for already-registered repos.
    assert.equal(cli(['auto', 'off']).status, 0);
    const withAutoOff = cli(['hook', 'session-start'], { cwd: tempRepo, input: '{}' });
    assert.equal(withAutoOff.status, 0, withAutoOff.stderr);
    assert.match(withAutoOff.stdout, /Repo cairn-h2-temp-/);
  } finally {
    remove();
    rmSync(tempRepo, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 });
  }
});

test('H3: hooks find registered repositories whose paths contain non-ASCII uppercase characters', () => {
  const { home, cli, remove } = isolatedHome('h3-unicode');
  try {
    const repo = join(home, 'Émile-proj');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'invoice.js'), 'export function computeUnicodeTotal() { return 7; }\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');
    assert.equal(cli(['init']).status, 0);
    assert.equal(cli(['hook', 'maintenance']).status, 0);
    assert.equal(cli(['repos', 'register', repo]).status, 0);
    assert.equal(cli(['index'], { cwd: repo }).status, 0);

    const promptOut = cli(['hook', 'user-prompt-submit'], { cwd: repo, input: JSON.stringify({ cwd: repo, prompt: 'Where is computeUnicodeTotal implemented?' }) });
    assert.equal(promptOut.status, 0, promptOut.stderr);
    assert.match(promptOut.stdout, /invoice\.js:1.*computeUnicodeTotal/);

    const startOut = cli(['hook', 'session-start'], { cwd: repo, input: '{}' });
    assert.equal(startOut.status, 0, startOut.stderr);
    assert.match(startOut.stdout, /Repo Émile-proj \|/);
  } finally { remove(); }
});

test('M1: clean-tree fast path does not serve stale results after edit -> context index -> revert', () => {
  const files = {};
  for (let i = 0; i < 510; i++) files[`src/m${i}.js`] = `export const v${i} = ${i};\n`;
  files['src/target.js'] = 'export function originalCleanNeedle() { return 1; }\n';
  const fx = cliFixture('m1-clean-fastpath', files);
  try {
    fx.git('add', '-A');
    fx.git('commit', '-q', '-m', 'initial 511 files');
    fx.json(['repos', 'register', fx.repo]);
    fx.json(['index']);
    // Confirm initial clean index has originalCleanNeedle and git_clean = 1.
    assert.equal(fx.json(['search', 'originalCleanNeedle', '--exact']).data.length, 1);
    // Edit in place, run `context index` (which patches small changes in place), then revert to HEAD.
    writeFileSync(join(fx.repo, 'src', 'target.js'), 'export function editedTemporaryNeedle() { return 2; }\n');
    fx.json(['index']);
    assert.equal(fx.json(['search', 'editedTemporaryNeedle', '--exact']).data.length, 1);
    fx.git('checkout', '--', 'src/target.js');
    // Now working tree is clean at HEAD again: search must NOT return editedTemporaryNeedle!
    assert.equal(fx.json(['search', 'editedTemporaryNeedle', '--exact']).data.length, 0);
    assert.equal(fx.json(['search', 'originalCleanNeedle', '--exact']).data.length, 1);
  } finally { fx.cleanup(); }
});

test('M2: a repo that grows past maxTrackedFiles still patches edits to already-indexed files', () => {
  const { home, cli, configDir, remove } = isolatedHome('m2-overlimit-patch');
  try {
    const repo = join(home, 'grow-repo');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'a.js'), 'export function beforeGrowNeedle() { return 1; }\n');
    writeFileSync(join(repo, 'b.js'), 'export const b = 2;\n');
    assert.equal(cli(['init']).status, 0);
    assert.equal(cli(['hook', 'maintenance']).status, 0);
    assert.equal(cli(['repos', 'register', repo]).status, 0);
    assert.equal(cli(['index'], { cwd: repo }).status, 0);

    // Lower maxTrackedFiles to 3 and add 5 new untracked files plus edit existing a.js.
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ version: 1, autoOnboard: true, maxTrackedFiles: 3 }));
    for (let i = 0; i < 5; i++) writeFileSync(join(repo, `extra${i}.js`), `export const e${i} = ${i};\n`);
    writeFileSync(join(repo, 'a.js'), 'export function afterGrowNeedle() { return 99; }\n');

    const res = JSON.parse(cli(['search', 'afterGrowNeedle', '--exact', '--json'], { cwd: repo }).stdout);
    assert.equal(res.ok, true);
    assert.equal(res.data.length, 1, 'edited file must be patched even when repo grew past maxTrackedFiles');
    assert.equal(res.data[0].path, 'a.js');
    assert.ok(res.warnings.some((w) => /more than 3 tracked files/.test(w)), JSON.stringify(res.warnings));
  } finally { remove(); }
});

test('M3: git-tracked files under build/, dist/, or info/exclude remain indexed', () => {
  const fx = cliFixture('m3-tracked-parity', {
    'src/app.js': 'export const appVal = 1;\n',
    'build/tool.js': 'export function trackedBuildTool() { return 1; }\n',
    'dist/kept.js': 'export function trackedDistKept() { return 2; }\n',
    'excluded-but-tracked.js': 'export function trackedDespiteExclude() { return 3; }\n',
    'excluded-untracked.js': 'export function untrackedExcluded() { return 4; }\n',
  });
  try {
    fx.git('add', 'src/app.js', 'build/tool.js', 'dist/kept.js', 'excluded-but-tracked.js');
    fx.git('commit', '-q', '-m', 'track build, dist, and excluded file');
    writeFileSync(join(fx.repo, '.git', 'info', 'exclude'), 'excluded-but-tracked.js\nexcluded-untracked.js\n');
    fx.json(['search', 'trackedBuildTool']);
    assert.equal(fx.json(['search', 'trackedBuildTool', '--exact']).data.length, 1);
    assert.equal(fx.json(['search', 'trackedDistKept', '--exact']).data.length, 1);
    assert.equal(fx.json(['search', 'trackedDespiteExclude', '--exact']).data.length, 1);
    assert.equal(fx.json(['search', 'untrackedExcluded', '--exact']).data.length, 0);
  } finally { fx.cleanup(); }
});

test('M4: doctor exits 4 when an instruction block is stale even if another harness is installed', () => {
  const { home, cli, remove } = isolatedHome('m4-stale-doctor');
  try {
    mkdirSync(join(home, '.codex'), { recursive: true });
    assert.equal(cli(['init']).status, 0);
    assert.equal(cli(['setup', '--harness', 'claude-code,codex']).status, 0);
    assert.equal(cli(['doctor']).status, 0);

    // Drift codex AGENTS.md while claude-code CLAUDE.md stays current.
    const codexAgents = join(home, '.codex', 'AGENTS.md');
    writeFileSync(codexAgents, readFileSync(codexAgents, 'utf8').replace('BEGIN WEFT MANAGED BLOCK -->\n', 'BEGIN WEFT MANAGED BLOCK -->\nold line\n'));
    const doc = cli(['doctor', '--json']);
    assert.equal(doc.status, 4, 'stale codex block must cause doctor to exit 4');
    const parsed = JSON.parse(doc.stdout);
    assert.equal(parsed.data.integrations.find((i) => i.id === 'codex instructions').status, 'stale');
  } finally { remove(); }
});

test('in-repo CLAUDE.md -> AGENTS.md symlink is skipped cleanly while project .claude/settings.json symlink is refused', (t) => {
  const fx = cliFixture('repo-symlink-cases', { 'src/a.js': 'export const a = 1;\n' });
  const outside = mkdtempSync(join(tmpdir(), 'cairn-settings-out-'));
  try {
    writeFileSync(join(fx.repo, 'AGENTS.md'), '# Repo notes\n');
    try { symlinkSync(join(fx.repo, 'AGENTS.md'), join(fx.repo, 'CLAUDE.md'), 'file'); }
    catch (error) {
      if (error.code === 'EPERM') { t.skip('creating symlinks needs privileges on this machine'); return; }
      throw error;
    }
    const sync = fx.run(['instructions', 'sync']);
    assert.equal(sync.code, 0, sync.err);
    assert.match(readFileSync(join(fx.repo, 'AGENTS.md'), 'utf8'), /BEGIN WEFT MANAGED BLOCK/);

    // Project-local .claude/settings.json symlink pointing outside repo must be refused.
    const externalSettings = join(outside, 'settings.json');
    writeFileSync(externalSettings, '{}\n');
    mkdirSync(join(fx.repo, '.claude'), { recursive: true });
    symlinkSync(externalSettings, join(fx.repo, '.claude', 'settings.json'), 'file');
    const install = fx.run(['hooks', 'install']);
    assert.notEqual(install.code, 0);
    assert.match(install.err, /symlinked project settings/i);
    assert.equal(readFileSync(externalSettings, 'utf8'), '{}\n');
  } finally {
    fx.cleanup();
    rmSync(outside, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 });
  }
});

test('health refreshes stale index before counting TODOs', () => {
  const fx = cliFixture('health-refresh', { 'src/a.js': 'export const clean = 1;\n' });
  try {
    fx.git('add', '-A');
    fx.git('commit', '-q', '-m', 'init');
    fx.json(['repos', 'register', fx.repo]);
    fx.json(['index']);
    assert.equal(fx.json(['health']).data.todoCount, 0);
    writeFileSync(join(fx.repo, 'src', 'a.js'), '// TODO: fix this\nexport const clean = 2;\n');
    const report = JSON.parse(fx.run(['health', '--json']).out).data;
    assert.equal(report.todoCount, 1);
  } finally { fx.cleanup(); }
});

test('ignored folders with tracked placeholders do not leak untracked siblings or nested files into the index', () => {
  const fx = cliFixture('tracked-only-ignored-dir', {
    '.gitignore': 'dist/\nlogs/\n',
    'src/app.js': 'export const visibleApp = 1;\n',
    'dist/.gitkeep': '// trackedDistPlaceholder\n',
    'logs/README.md': '# trackedLogsReadme\n',
  });
  try {
    fx.git('add', '.gitignore', 'src/app.js');
    fx.git('add', '-f', 'dist/.gitkeep', 'logs/README.md');
    fx.git('commit', '-q', '-m', 'add tracked placeholders inside ignored folders');
    writeFileSync(join(fx.repo, 'dist', 'bundle.js'), 'export function leakedDistBundle() { return 1; }\n');
    mkdirSync(join(fx.repo, 'logs', 'deep'), { recursive: true });
    writeFileSync(join(fx.repo, 'logs', 'deep', 'dump.js'), 'export function leakedNestedLogDump() { return 2; }\n');

    assert.equal(fx.json(['search', 'trackedDistPlaceholder', '--exact']).data.length, 1);
    assert.equal(fx.json(['search', 'trackedLogsReadme', '--exact']).data.length, 1);
    assert.equal(fx.json(['search', 'leakedDistBundle', '--exact']).data.length, 0);
    assert.equal(fx.json(['search', 'leakedNestedLogDump', '--exact']).data.length, 0);
  } finally { fx.cleanup(); }
});

test('health respects maxTrackedFiles and does not stall on never-indexed over-limit repos', () => {
  const { home, cli, configDir, remove } = isolatedHome('health-max-files');
  try {
    const repo = join(home, 'overlimit-health');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'a.js'), 'export const a = 1;\n');
    writeFileSync(join(repo, 'b.js'), 'export const b = 2;\n');
    assert.equal(cli(['init']).status, 0);
    assert.equal(cli(['hook', 'maintenance']).status, 0);
    assert.equal(cli(['repos', 'register', repo]).status, 0);
    assert.equal(cli(['index'], { cwd: repo }).status, 0);

    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ version: 1, autoOnboard: true, maxTrackedFiles: 3 }));
    writeFileSync(join(repo, 'c.js'), 'export const c = 3;\n');
    writeFileSync(join(repo, 'd.js'), 'export function overLimitHealthNeedle() { return 4; }\n');

    const health1 = cli(['health', '--json'], { cwd: repo });
    assert.ok(health1.status === 0 || health1.status === 4, health1.stderr);
    const searchAfterHealth = JSON.parse(cli(['search', 'overLimitHealthNeedle', '--exact', '--json'], { cwd: repo }).stdout);
    assert.equal(searchAfterHealth.data.length, 0, 'health must not index files past maxTrackedFiles');

    // Never-indexed over-limit registered repo must not stall waiting out the 10s background index budget.
    const repo2 = join(home, 'never-indexed-overlimit');
    mkdirSync(repo2, { recursive: true });
    git(repo2, 'init', '-q', '-b', 'main');
    for (let i = 0; i < 6; i++) writeFileSync(join(repo2, `f${i}.js`), `// TODO: item ${i}\nexport const f${i} = ${i};\n`);
    git(repo2, 'add', '-A');
    git(repo2, 'commit', '-q', '-m', 'init');
    assert.equal(cli(['repos', 'register', repo2]).status, 0);
    const started = Date.now();
    const res = cli(['health', '--json'], { cwd: repo2 });
    const elapsedMs = Date.now() - started;
    assert.ok(res.status === 0 || res.status === 4, res.stderr);
    assert.equal(JSON.parse(res.stdout).data.todoCount, 6);
    assert.ok(elapsedMs < 6000, `health on never-indexed over-limit repo took ${elapsedMs}ms (must not wait out 10s index budget)`);
  } finally { remove(); }
});

test('doctor accepts CRLF line endings inside current instruction files', () => {
  const { home, cli, remove } = isolatedHome('crlf-instructions');
  try {
    assert.equal(cli(['init']).status, 0);
    assert.equal(cli(['setup', '--harness', 'claude-code']).status, 0);
    const claudeMd = join(home, '.claude', 'CLAUDE.md');
    writeFileSync(claudeMd, readFileSync(claudeMd, 'utf8').replace(/\r?\n/g, '\r\n'));
    const doc = cli(['doctor', '--json']);
    assert.equal(doc.status, 0, doc.stdout + doc.stderr);
    const parsed = JSON.parse(doc.stdout);
    assert.equal(parsed.data.integrations.find((i) => i.id === 'claude-code instructions').status, 'installed');
  } finally { remove(); }
});

test('warm lookup does not fail or stall when git config changed while another process holds the SQLite write lock', () => {
  const fx = cliFixture('warm-lookup-db-lock', { 'src/a.js': 'export function lockedLookupNeedle() { return 42; }\n' });
  const dbPath = stateDbPath(fx.home);
  let holder;
  try {
    fx.git('add', '-A');
    fx.git('commit', '-q', '-m', 'init');
    fx.json(['repos', 'register', fx.repo]);
    fx.json(['index']);
    // Touch .git/config into the future so refreshIndexLocked sees a config mtime change.
    const future = new Date(Date.now() + 10_000);
    utimesSync(join(fx.repo, '.git', 'config'), future, future);

    // Hold a SQLite write lock in this process while running a read-only warm lookup in a child process.
    holder = new Database(dbPath);
    holder.exec('BEGIN IMMEDIATE');
    const started = Date.now();
    const res = fx.run(['search', 'lockedLookupNeedle', '--exact', '--json']);
    const elapsedMs = Date.now() - started;
    assert.equal(res.code, 0, `warm lookup must not fail when DB write lock is held: ${res.err}`);
    assert.equal(JSON.parse(res.out).data.length, 1);
    // recordToolCall waits up to its 5s busy_timeout before degrading; cacheExcludeMetaBestEffort uses busy_timeout=0 so total stays well below two 5s waits.
    assert.ok(elapsedMs < 8500, `warm lookup stalled ${elapsedMs}ms waiting on best-effort cache write`);
  } finally {
    try { holder?.exec('ROLLBACK'); } catch { /* ignore */ }
    try { holder?.close(); } catch { /* ignore */ }
    fx.cleanup();
  }
});

test('deleting global git config invalidates cached global excludes on next warm lookup', () => {
  const { home, cli, remove } = isolatedHome('delete-gitconfig-exclude');
  try {
    const repo = join(home, 'repo');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'keep.js'), 'export const keep = 1;\n');
    writeFileSync(join(repo, 'secret-note.tmp'), 'export function previouslyExcludedNeedle() { return 9; }\n');
    const globalIgnore = join(home, 'custom.ignore');
    writeFileSync(globalIgnore, '*.tmp\n');
    const gitconfig = join(home, '.gitconfig');
    writeFileSync(gitconfig, `[core]\n\texcludesFile = ${globalIgnore.replace(/\\/g, '/')}\n`);

    assert.equal(cli(['init']).status, 0);
    assert.equal(cli(['hook', 'maintenance']).status, 0);
    assert.equal(cli(['repos', 'register', repo]).status, 0);
    assert.equal(cli(['index'], { cwd: repo }).status, 0);
    assert.equal(JSON.parse(cli(['search', 'previouslyExcludedNeedle', '--exact', '--json'], { cwd: repo }).stdout).data.length, 0);

    // Deleting ~/.gitconfig removes core.excludesFile; next warm lookup must reindex and expose secret-note.tmp.
    rmSync(gitconfig, { force: true });
    const after = JSON.parse(cli(['search', 'previouslyExcludedNeedle', '--exact', '--json'], { cwd: repo }).stdout);
    assert.equal(after.data.length, 1, 'deleting ~/.gitconfig must trigger exclude refresh');
  } finally { remove(); }
});

test('a junction or symlink .git still indexes tracked files inside ignored folders', (t) => {
  const fx = cliFixture('junction-dot-git', {
    '.gitignore': 'gen/\n',
    'src/app.js': 'export const app = 1;\n',
    'gen/keep.js': 'export function junctionTrackedNeedle() { return 5; }\n',
  });
  const movedGit = join(fx.root, 'real-dotgit');
  try {
    fx.git('add', '.gitignore', 'src/app.js');
    fx.git('add', '-f', 'gen/keep.js');
    fx.git('commit', '-q', '-m', 'force-add ignored file');
    renameSync(join(fx.repo, '.git'), movedGit);
    try {
      symlinkSync(movedGit, join(fx.repo, '.git'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      if (error.code === 'EPERM') { t.skip('directory symlink/junction not permitted'); return; }
      throw error;
    }
    fx.json(['repos', 'register', fx.repo]);
    fx.json(['index']);
    assert.equal(fx.json(['search', 'junctionTrackedNeedle', '--exact']).data.length, 1);
  } finally {
    try { rmSync(join(fx.repo, '.git'), { force: true }); } catch { /* remove junction first */ }
    fx.cleanup();
  }
});
