// Black-box test of `doctor`: an output-compression hook in the Claude Code settings is reported, since it hides code from Read.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { stateDbPath } from './stateDb.mjs';

const BIN = resolve('dist/context.js');
const home = mkdtempSync(join(tmpdir(), 'cairn-home-'));
const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, 'r'), LOCALAPPDATA: join(home, 'l'), XDG_CONFIG_HOME: join(home, 'c'), XDG_STATE_HOME: join(home, 's'), XDG_CACHE_HOME: join(home, 'k') };
const doctor = (...args) => spawnSync('node', ['--no-warnings', BIN, 'doctor', ...args], { env, encoding: 'utf8' });

before(() => { execFileSync('node', ['--no-warnings', BIN, 'init'], { env, encoding: 'utf8' }); });
after(() => { rmSync(home, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); });

test('doctor reports health fields, exits non-zero before setup, exits 0 after setup, and flags caveman hooks', () => {
  const beforeSetup = doctor();
  assert.equal(beforeSetup.status, 4, 'missing required setup exits 4');
  assert.match(beforeSetup.stdout, /^node: v\d+/m);
  assert.match(beforeSetup.stdout, /^database: ok \(/m);
  assert.match(beforeSetup.stdout, /^cairn on PATH: (yes|no)$/m);
  assert.doesNotMatch(beforeSetup.stdout, /output compression/);

  assert.equal(spawnSync('node', ['--no-warnings', BIN, 'setup', '--harness', 'claude-code'], { env, encoding: 'utf8' }).status, 0);
  const afterSetup = doctor();
  assert.equal(afterSetup.status, 0, afterSetup.stdout + afterSetup.stderr);

  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: 'caveman shrink-hook' }] }] } }));
  const conflicted = doctor();
  assert.equal(conflicted.status, 4);
  assert.match(conflicted.stdout, /output compression: conflict .*body elided/);
  writeFileSync(join(home, '.claude', 'settings.json'), '{}\n');
});

test('cairn doctor passes its arguments on, requires --yes for --repair, and exits 6 on corrupt DB', () => {
  const cairn = (...args) => spawnSync('node', ['--no-warnings', resolve('bin/cairn.mjs'), 'doctor', ...args], { env, encoding: 'utf8' });
  assert.equal(JSON.parse(cairn('--json').stdout).data.database, 'ok');
  assert.match(cairn('--help').stdout, /--repair --yes/);
  assert.notEqual(cairn('--no-such-flag').status, 0, 'an unknown flag is not silently ignored');
  // Corrupt database returns exit 6 / integrity_violation.
  writeFileSync(stateDbPath(home), 'not a database');
  const corrupt = cairn('--json');
  assert.equal(corrupt.status, 6, corrupt.stdout + corrupt.stderr);
  assert.equal(JSON.parse(corrupt.stdout).status, 'integrity_violation');
  // --repair requires --yes for consistency with clean.
  const refused = cairn('--repair', '--json');
  assert.equal(refused.status, 5);
  const repaired = cairn('--repair', '--yes', '--json');
  assert.equal(repaired.status, 0, repaired.stdout + repaired.stderr);
  assert.ok(JSON.parse(repaired.stdout).data.repairedFrom);
});
