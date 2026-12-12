// Black-box tests for auto-onboarding scope: repos under the home folder are projects, the home folder itself is not,
// and a session start never starts an indexer for the repos it registers.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { stateDbPath } from './stateDb.mjs';

const BIN = resolve('dist/context.js');
// The home folder is a temp folder outside OS-protected /var on macOS and outside the git repo, so tests never touch the real one.
const scratchRoot = process.platform === 'darwin' ? (process.env.RUNNER_TEMP || resolve('..')) : tmpdir();
const home = mkdtempSync(join(scratchRoot, 'cairn-home-'));
const env = { ...process.env, CLAUDE_CODE_SESSION_ID: undefined, TEMP: join(home, 't'), TMP: join(home, 't'), TMPDIR: join(home, 't'), HOME: home, USERPROFILE: home, APPDATA: join(home, 'r'), LOCALAPPDATA: join(home, 'l'), XDG_CONFIG_HOME: join(home, 'c'), XDG_STATE_HOME: join(home, 's'), XDG_CACHE_HOME: join(home, 'k') };
const hook = (cwd, event) => spawnSync('node', ['--no-warnings', BIN, 'hook', event], { cwd, env, input: JSON.stringify({ session_id: 'scope', cwd }), encoding: 'utf8' });
const registered = () => {
  if (!existsSync(stateDbPath(home))) return [];
  const db = new Database(stateDbPath(home), { readonly: true, fileMustExist: true });
  try { return db.prepare('SELECT root_path AS rootPath FROM repositories').all().map((row) => row.rootPath); } finally { db.close(); }
};

before(() => {
  mkdirSync(join(home, 't'), { recursive: true });
  mkdirSync(join(home, 'code', 'app'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: join(home, 'code', 'app') }); // a real repository: session start reads its git status
  writeFileSync(join(home, 'code', 'app', 'index.js'), 'export const answer = 42;\n');
});
after(() => { rmSync(home, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); });

test('a repository under a folder in the home directory is onboarded like any other project', () => {
  const out = hook(join(home, 'code', 'app'), 'session-start');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /Repo app \|/);
  assert.ok(registered().some((path) => path.toLowerCase().endsWith('/code/app')), `registered: ${registered()}`);
});

test('the home directory itself is never registered, even when it is a git repository', () => {
  mkdirSync(join(home, '.git'), { recursive: true });
  const out = hook(home, 'session-start');
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, '');
  assert.equal(registered().some((path) => path.toLowerCase() === home.replace(/\\/g, '/').toLowerCase()), false);
});

test('a session start registers the repos it finds but starts no indexer for them', () => {
  const folder = join(home, 'code');
  mkdirSync(join(folder, 'web', '.git'), { recursive: true });
  mkdirSync(join(folder, 'api', '.git'), { recursive: true });
  const out = hook(folder, 'session-start');
  assert.equal(out.status, 0, out.stderr);
  // Hooks never start the indexer: no index generation exists for these repos until a lookup asks for one.
  const db = new Database(stateDbPath(home), { readonly: true, fileMustExist: true });
  try {
    const generations = db.prepare('SELECT COUNT(*) AS n FROM index_generations g JOIN repositories r ON r.id = g.repo_id WHERE r.root_path LIKE ?').get('%/code/%').n;
    assert.equal(generations, 0, 'a hook must not index the repos it registers');
  } finally { db.close(); }
});
