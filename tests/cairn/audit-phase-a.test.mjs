// Regression tests for Phase A audit fixes: checkpoint preservation, case-insensitive --refs & prompt symbols,
// LIKE wildcard escaping, repo instruction symlink confinement, task start targeting, file limit with untracked files,
// and unescaped verify display commands.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { cliFixture } from './cliFixture.mjs';
import { isolatedHome } from './isolatedHome.mjs';
import { stateDbPath } from './stateDb.mjs';

test('checkpoint CLI and Stop hook preserve prior objective, findings, decisions, and nextAction (COR-1)', () => {
  const fx = cliFixture('checkpoint-memory', { 'app.js': 'export const v = 1;\n' });
  try {
    fx.json(['repos', 'register', fx.repo]);
    const task = fx.json(['task', 'start', 'Refactor auth']).data;
    fx.json(['task', 'checkpoint', task.id]);
    // Seed rich checkpoint memory directly in SQLite (as an agent or prior checkpoint would have).
    fx.withDb((db) => {
      const row = db.prepare('SELECT id, payload_json AS p FROM checkpoints WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(task.id);
      const seeded = {
        ...JSON.parse(row.p),
        objective: 'Keep OAuth tokens out of logs',
        findings: [{ text: 'Found token leak in middleware.ts', evidence: [{ path: 'app.js', startLine: 1, endLine: 1, hash: 'abc' }] }],
        decisions: ['Redact headers before logging'],
        nextAction: 'Add middleware unit test',
      };
      db.prepare('UPDATE checkpoints SET payload_json = ? WHERE id = ?').run(JSON.stringify(seeded), row.id);
    });
    // Change working tree and run both CLI checkpoint forms + Stop hook.
    fx.write({ 'app.js': 'export const v = 2;\n' });
    fx.json(['task', 'checkpoint', task.id]);
    let resumed = fx.json(['task', 'resume', task.id]).data;
    assert.equal(resumed.checkpoint.objective, 'Keep OAuth tokens out of logs');
    assert.equal(resumed.checkpoint.findings.length, 1);
    assert.equal(resumed.checkpoint.findings[0].text, 'Found token leak in middleware.ts');
    assert.deepEqual(resumed.checkpoint.decisions, ['Redact headers before logging']);
    assert.equal(resumed.checkpoint.nextAction, 'Add middleware unit test');
    assert.equal(resumed.isStale, false);

    fx.write({ 'app.js': 'export const v = 3;\n' });
    fx.json(['checkpoint', task.id]);
    resumed = fx.json(['task', 'resume', task.id]).data;
    assert.equal(resumed.checkpoint.objective, 'Keep OAuth tokens out of logs');
    assert.equal(resumed.checkpoint.nextAction, 'Add middleware unit test');

    fx.write({ 'app.js': 'export const v = 4;\n' });
    const stop = fx.run(['hook', 'stop']);
    assert.equal(stop.code, 0, stop.err);
    resumed = fx.json(['task', 'resume', task.id]).data;
    assert.equal(resumed.checkpoint.objective, 'Keep OAuth tokens out of logs');
    assert.equal(resumed.checkpoint.findings[0].text, 'Found token leak in middleware.ts');
    assert.equal(resumed.checkpoint.nextAction, 'Add middleware unit test');
    assert.ok(resumed.checkpoint.decisions.includes('Redact headers before logging'), 'human decision preserved');
    assert.ok(resumed.checkpoint.decisions.some((d) => d.includes('"changedFiles"')), 'hook snapshot recorded');
    assert.equal(resumed.isStale, false);
  } finally { fx.cleanup(); }
});

test('--refs and prompt hook match symbols case-insensitively and escape LIKE wildcards (COR-3, COR-4, SEC-09)', () => {
  const fx = cliFixture('case-refs', {
    'src/def.ts': 'export function ComputeTotal() { return 1; }\n',
    'src/use.ts': "import { ComputeTotal } from './def';\nexport const x = ComputeTotal();\n",
    'src/alpha_beta.ts': 'export const ab = 1;\n',
    'src/alphaXbeta.ts': 'export const axb = 2;\n',
  });
  try {
    fx.json(['index']);
    const refsUpper = fx.json(['search', '--refs', 'ComputeTotal']).data;
    const refsLower = fx.json(['search', '--refs', 'computetotal']).data;
    assert.ok(refsUpper.some((hit) => hit.path === 'src/use.ts'));
    assert.deepEqual(refsLower, refsUpper);

    const promptHit = fx.run(['hook', 'user-prompt-submit'], { input: JSON.stringify({ cwd: fx.repo, prompt: 'Please inspect computeTotal in the codebase' }) });
    assert.equal(promptHit.code, 0, promptHit.err);
    assert.match(promptHit.out, /src\/def\.ts:1.*ComputeTotal/);

    // Wildcard `_` in prompt file name must not match `alphaXbeta.ts`.
    const likeProbe = fx.run(['hook', 'user-prompt-submit'], { input: JSON.stringify({ cwd: fx.repo, prompt: 'Please check alpha_beta.ts for ComputeTotal issues' }) });
    assert.match(likeProbe.out, /src\/alpha_beta\.ts/);
    assert.doesNotMatch(likeProbe.out, /alphaXbeta\.ts/);
  } finally { fx.cleanup(); }
});

test('onboard and instructions sync refuse symlinked instruction files in a repo (SEC-04)', (t) => {
  const fx = cliFixture('symlink-guard', { 'src/a.js': 'export const a = 1;\n' });
  const outside = mkdtempSync(join(tmpdir(), 'cairn-outside-'));
  try {
    const secret = join(outside, 'outside.md');
    writeFileSync(secret, 'DO NOT TOUCH\n');
    try { symlinkSync(secret, join(fx.repo, 'CLAUDE.md'), 'file'); }
    catch (error) {
      if (error.code === 'EPERM') { t.skip('creating symlinks needs privileges on this machine'); return; }
      throw error;
    }
    const sync = fx.run(['instructions', 'sync']);
    assert.notEqual(sync.code, 0);
    assert.match(sync.err, /symlinked instruction files/i);
    assert.equal(readFileSync(secret, 'utf8'), 'DO NOT TOUCH\n');
  } finally {
    fx.cleanup();
    rmSync(outside, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 });
  }
});

test('task start inside a repo does not steal a trailing repo name, and path targeting works on Windows (COR-2, ARCH-02)', () => {
  const { home, cli, remove } = isolatedHome('task-target');
  const outside = mkdtempSync(join(tmpdir(), 'cairn-task-out-'));
  try {
    const alpha = join(home, 'alpha');
    const login = join(home, 'login');
    for (const dir of [alpha, login]) {
      mkdirSync(dir, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: dir });
    }
    assert.equal(cli(['init']).status, 0);
    assert.equal(cli(['repos', 'register', alpha]).status, 0);
    assert.equal(cli(['repos', 'register', login]).status, 0);

    const inside = JSON.parse(cli(['task', 'start', 'fix', 'login', '--json'], { cwd: alpha }).stdout);
    assert.equal(inside.ok, true);
    assert.equal(inside.data.title, 'fix login');
    const db = new Database(stateDbPath(home), { readonly: true });
    try {
      const alphaRow = db.prepare("SELECT id FROM repositories WHERE display_name = 'alpha'").get();
      const loginRow = db.prepare("SELECT id FROM repositories WHERE display_name = 'login'").get();
      assert.equal(inside.data.repoId, alphaRow.id);

      // Explicit --repo still targets login from inside alpha.
      const explicit = JSON.parse(cli(['task', 'start', 'fix', 'login', '--repo', 'login', '--json'], { cwd: alpha }).stdout);
      assert.equal(explicit.data.repoId, loginRow.id);
      assert.equal(explicit.data.title, 'fix login');

      // Outside a git checkout, passing a repo path (including Windows backslashes) selects that repo.
      const byPath = JSON.parse(cli(['task', 'start', 'ship', 'patch', login, '--json'], { cwd: outside }).stdout);
      assert.equal(byPath.ok, true);
      assert.equal(byPath.data.repoId, loginRow.id);
      assert.equal(byPath.data.title, 'ship patch');
    } finally { db.close(); }
  } finally {
    remove();
    rmSync(outside, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 });
  }
});

test('maxTrackedFiles counts untracked files too, and verify stores unescaped command text (COR-7, COR-8)', () => {
  const { home, env, cli, configDir, remove } = isolatedHome('file-limit');
  try {
    const repo = join(home, 'untracked-big');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    writeFileSync(join(repo, 'tracked.js'), 'export const t = 1;\n');
    execFileSync('git', ['add', 'tracked.js'], { cwd: repo });
    for (let i = 0; i < 6; i++) writeFileSync(join(repo, `u${i}.js`), `export const u${i} = ${i};\n`);
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ version: 1, autoOnboard: true, maxTrackedFiles: 3 }));
    assert.equal(cli(['init']).status, 0);
    assert.equal(cli(['repos', 'register', repo]).status, 0);
    const out = cli(['search', 'u1', '--json'], { cwd: repo });
    assert.equal(out.status, 3, out.stdout + out.stderr);
    assert.match(JSON.parse(out.stdout).errors[0], /more than 3 tracked files/);

    // Verify stores readable command without cmd.exe caret escaping.
    const verify = spawnSync(process.execPath, ['--no-warnings', resolve('dist/context.js'), 'verify', '--json', '--', 'node', '-e', 'console.log("hi & bye")'], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(verify.status, 0, verify.stderr);
    const record = JSON.parse(verify.stdout).data;
    assert.doesNotMatch(record.command, /\^"/);
    assert.match(record.command, /console\.log/);
  } finally { remove(); }
});
