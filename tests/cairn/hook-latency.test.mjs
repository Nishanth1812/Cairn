// Black-box tests for hook latency and failure reporting: a hook never waits long on a busy database, never opens the
// database for commands that are not searches, logs what it drops, and keeps hooks.log bounded.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { stateDbPath } from './stateDb.mjs';

const BIN = resolve('dist/context.js');
const base = resolve('.test-tmp'); // inside the checkout: the system temp dir is a protected path for auto-onboarding
mkdirSync(base, { recursive: true });
const repo = mkdtempSync(join(base, 'latency-repo-'));
const home = mkdtempSync(join(tmpdir(), 'cairn-home-'));
const env = { ...process.env, CLAUDE_CODE_SESSION_ID: undefined, HOME: home, USERPROFILE: home, APPDATA: join(home, 'r'), LOCALAPPDATA: join(home, 'l'), XDG_CONFIG_HOME: join(home, 'c'), XDG_STATE_HOME: join(home, 's'), XDG_CACHE_HOME: join(home, 'k') };
const dbPath = stateDbPath(home);
const stateDir = dirname(dbPath);
const hooksLog = join(stateDir, 'hooks.log');
const cli = (args, input, cwd = repo) => spawnSync('node', ['--no-warnings', BIN, ...args], { cwd, env, input, encoding: 'utf8' });
const pretool = (tool_name, tool_input, cwd = repo) => cli(['hook', 'pre-tool-use'], JSON.stringify({ session_id: 'latency', cwd, tool_name, tool_input }));
const prompt = (text) => cli(['hook', 'user-prompt-submit'], JSON.stringify({ session_id: 'prompt', cwd: repo, prompt: text }));

before(() => {
  mkdirSync(join(repo, '.git'));
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src', 'billing.js'), 'export function computeInvoiceTotal(items) {\n  return items.reduce((sum, item) => sum + item.price, 0);\n}\n');
  writeFileSync(join(repo, 'src', 'config.js'), 'export const settings = {};\n');
});
after(() => { for (const dir of [repo, home]) rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); });

test('a shell command that is not a search returns at once and never creates the database', () => {
  const isolated = join(home, 'no-db-yet');
  const result = spawnSync('node', ['--no-warnings', BIN, 'hook', 'pre-tool-use'], { cwd: repo, env: { ...env, WEFT_STATE_DIR: isolated }, input: JSON.stringify({ session_id: 'build', cwd: repo, tool_name: 'Bash', tool_input: { command: 'npm test' } }), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(existsSync(join(isolated, 'weft.db')), false, 'no database opened for a plain command');
});

test('while another process holds the write lock, a sweep hook gives up quickly and says so in hooks.log', async () => {
  assert.equal(cli(['init']).status, 0);
  assert.equal(cli(['search', 'computeInvoiceTotal']).status, 0);
  // A competing writer holds the lock, as an indexer does while it writes.
  // Held for 30 s: the CLI would wait 5 s per write, and the hook must return long before the lock is released.
  const holder = spawn('node', ['-e', `const D = require('better-sqlite3'); const db = new D(${JSON.stringify(dbPath)}); db.exec('BEGIN IMMEDIATE'); console.log('locked'); setTimeout(() => { db.exec('COMMIT'); db.close(); }, 30000);`], { cwd: resolve('.'), stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise((done, fail) => { holder.stdout.once('data', () => done()); holder.once('exit', fail); });
    const started = Date.now();
    const result = pretool('Grep', { pattern: 'computeInvoiceTotal' });
    const elapsed = Date.now() - started;
    assert.equal(result.status, 0, result.stderr);
    // Measured ~1.2 s alone; a bound of 10 s leaves room for a loaded test run and still rules out a 5 s wait per write.
    assert.ok(elapsed < 10000, `hook took ${elapsed} ms while the database was locked`);
    assert.match(readFileSync(hooksLog, 'utf8'), /locked|busy/i, 'the skipped write is logged, not silent');
  } finally { holder.kill(); }
});

test('hooks.log stays bounded: the oldest lines go, the newest line is kept', () => {
  mkdirSync(stateDir, { recursive: true });
  const filler = Array.from({ length: 6000 }, (_, index) => `2026-01-01T00:00:00.000Z old line ${index} ${'x'.repeat(40)}`).join('\n') + '\n';
  writeFileSync(hooksLog, filler, 'utf8');
  assert.ok(statSync(hooksLog).size > 256 * 1024, 'the fixture is larger than the limit');
  cli(['hook', 'no-such-event']);
  const text = readFileSync(hooksLog, 'utf8');
  assert.ok(statSync(hooksLog).size <= 256 * 1024, `hooks.log is ${statSync(hooksLog).size} bytes`);
  assert.match(text, /Unknown hook event: no-such-event\n$/);
  assert.doesNotMatch(text, /old line 0 /, 'oldest lines were dropped');
});

test('a hook payload that is not JSON is logged instead of silently dropped', () => {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(hooksLog, '');
  const result = cli(['hook', 'user-prompt-submit'], '{not json');
  assert.equal(result.status, 0);
  assert.match(readFileSync(hooksLog, 'utf8'), /user-prompt-submit: payload is not JSON/);
});

test('a prompt names a file only by a distinctive base name, never by a common word', () => {
  assert.equal(cli(['search', 'computeInvoiceTotal']).status, 0);
  // The prompt gate needs a name-shaped token first (computeInvoiceTotal); then plain words may match a unique base name.
  const distinctive = prompt('Please check the billing logic in computeInvoiceTotal before the release goes out.');
  assert.match(distinctive.stdout, /src\/billing\.js/);
  const common = prompt('Please review the config handling in computeInvoiceTotal before the release goes out.');
  assert.doesNotMatch(common.stdout, /src\/config\.js/, 'config is a common name and must not match a file on its own');
});

test('a search hook outside any repository touches nothing', () => {
  const outside = mkdtempSync(join(base, 'latency-outside-'));
  try {
    const result = pretool('Grep', { pattern: 'anything' }, outside);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
  } finally { rmSync(outside, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); }
});
