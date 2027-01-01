// Two processes first-running against one fresh state directory must both succeed and leave one ledger row per migration.
// An edited, already-applied migration is a warning; a version this build does not know still fails.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { stateDbPath } from './stateDb.mjs';

const BIN = resolve('dist/context.js');
const homes = [];
const makeEnv = () => {
  const home = mkdtempSync(join(tmpdir(), 'cairn-race-'));
  homes.push(home);
  return { ...process.env, CLAUDE_CODE_SESSION_ID: undefined, HOME: home, USERPROFILE: home, APPDATA: join(home, 'r'), LOCALAPPDATA: join(home, 'l'), XDG_CONFIG_HOME: join(home, 'c'), XDG_STATE_HOME: join(home, 's'), XDG_CACHE_HOME: join(home, 'k') };
};
const runAsync = (env, args) => new Promise((done) => {
  const child = spawn('node', ['--no-warnings', BIN, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('close', (code) => done({ code, stderr }));
});
const ledger = (home) => {
  const db = new Database(stateDbPath(home), { readonly: true, fileMustExist: true });
  try { return db.prepare('SELECT version, checksum FROM schema_migrations ORDER BY version').all(); } finally { db.close(); }
};

after(() => { for (const home of homes) rmSync(home, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); });

test('two processes creating the same fresh state both succeed and write each migration once', async () => {
  for (let round = 0; round < 3; round++) {
    const env = makeEnv();
    mkdirSync(join(env.HOME, 't'), { recursive: true });
    const [first, second] = await Promise.all([runAsync(env, ['init']), runAsync(env, ['init'])]);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(second.code, 0, second.stderr);
    const rows = ledger(env.HOME);
    assert.deepEqual(rows.map((row) => row.version), Array.from({ length: 17 }, (_, index) => index + 1), `round ${round}`);
  }
});

test('an applied migration whose text changed is a warning, not a lockout', () => {
  const env = makeEnv();
  assert.equal(spawnSync('node', ['--no-warnings', BIN, 'init'], { env, encoding: 'utf8' }).status, 0);
  const db = new Database(stateDbPath(env.HOME));
  try { db.prepare('UPDATE schema_migrations SET checksum = ? WHERE version = 11').run('0'.repeat(64)); } finally { db.close(); }
  const result = spawnSync('node', ['--no-warnings', BIN, 'repos', 'list'], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /migration 11 text differs from the one applied/);
  const jsonResult = spawnSync('node', ['--no-warnings', BIN, 'repos', 'list', '--json'], { env, encoding: 'utf8' });
  assert.equal(jsonResult.status, 0, jsonResult.stderr);
  const envelope = JSON.parse(jsonResult.stdout);
  assert.ok(envelope.warnings.some((w) => /migration 11 text differs from the one applied/.test(w)), JSON.stringify(envelope.warnings));
});

test('a database written by a newer Cairn Context still refuses to run', () => {
  const env = makeEnv();
  assert.equal(spawnSync('node', ['--no-warnings', BIN, 'init'], { env, encoding: 'utf8' }).status, 0);
  const db = new Database(stateDbPath(env.HOME));
  try { db.prepare("INSERT INTO schema_migrations (version, applied_at, checksum) VALUES (99, 'now', 'x')").run(); } finally { db.close(); }
  const result = spawnSync('node', ['--no-warnings', BIN, 'repos', 'list', '--json'], { env, encoding: 'utf8' });
  assert.equal(result.status, 6);
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.status, 'integrity_violation');
  assert.match(envelope.errors[0], /schema version 99 is newer than this Cairn supports/);
});
