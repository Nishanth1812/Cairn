// Black-box test: one registered repo whose folder is gone is reported as missing, and the rest of the portfolio still runs.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';

const BIN = resolve('dist/context.js');
const base = resolve('.test-tmp'); // inside the checkout: the system temp dir is a protected path for auto-onboarding
mkdirSync(base, { recursive: true });
const root = mkdtempSync(join(base, 'portfolio-'));
const home = mkdtempSync(join(tmpdir(), 'cairn-home-'));
const env = { ...process.env, CLAUDE_CODE_SESSION_ID: undefined, HOME: home, USERPROFILE: home, APPDATA: join(home, 'r'), LOCALAPPDATA: join(home, 'l'), XDG_CONFIG_HOME: join(home, 'c'), XDG_STATE_HOME: join(home, 's'), XDG_CACHE_HOME: join(home, 'k') };
const present = join(root, 'present');
const gone = join(root, 'gone');
const hook = (cwd) => spawnSync('node', ['--no-warnings', resolve('dist/context.js'), 'hook', 'session-start'], { cwd, env, input: JSON.stringify({ session_id: 'portfolio', cwd }), encoding: 'utf8' });

before(() => {
  for (const dir of [present, gone]) { mkdirSync(dir, { recursive: true }); execFileSync('git', ['init', '-q'], { cwd: dir }); writeFileSync(join(dir, 'a.js'), '// TODO: tidy\n'); }
  mkdirSync(join(home, 't'), { recursive: true });
  spawnSync('node', ['--no-warnings', BIN, 'init'], { env, encoding: 'utf8' });
  hook(present);
  hook(gone);
});
after(() => { rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); rmSync(home, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); });

test('a registered folder that no longer exists is flagged, and the other repos are still reported', () => {
  rmSync(gone, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 });
  const result = spawnSync('node', ['--no-warnings', BIN, 'portfolio', '--json'], { cwd: root, env, encoding: 'utf8' });
  assert.equal(result.status, 4, 'one TODO is a finding (exit 4), not a crash');
  const data = JSON.parse(result.stdout).data;
  assert.equal(data.totals.repositories, 2);
  assert.equal(data.totals.missing, 1);
  assert.equal(data.totals.checked, 1);
  assert.equal(data.totals.failed, 0);
  const statuses = Object.fromEntries(data.repositories.map((entry) => [entry.repo.rootPath.split('/').pop(), entry.status]));
  assert.deepEqual(statuses, { present: 'ok', gone: 'missing' });
  assert.equal(data.repositories.find((entry) => entry.status === 'ok').health.todoCount, 1);
});
