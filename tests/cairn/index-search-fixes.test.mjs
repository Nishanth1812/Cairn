// Regression tests for the indexer, lookup and ranking fixes. Black-box like the other suites: the built CLI runs against
// throwaway repositories and an isolated state directory, so nothing here touches the user's real Cairn state.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { stateDbPath } from './stateDb.mjs';

const BIN = resolve('dist/context.js');
const base = resolve('.test-tmp'); // inside the checkout: the system temp dir is a protected path for auto-onboarding
mkdirSync(base, { recursive: true });

function fixture(name) {
  const repo = mkdtempSync(join(base, `${name}-repo-`));
  const home = mkdtempSync(join(base, `${name}-home-`));
  execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'ignore' });
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, 'r'), LOCALAPPDATA: join(home, 'l'), XDG_CONFIG_HOME: join(home, 'c'), XDG_STATE_HOME: join(home, 's'), XDG_CACHE_HOME: join(home, 'k') };
  const run = (args) => execFileSync('node', ['--no-warnings', BIN, ...args], { cwd: repo, env, encoding: 'utf8' });
  const search = (query) => JSON.parse(run(['search', query, '--json'])).data.map((hit) => hit.path);
  // The active generation id: unchanged after a lookup means the change was patched in place, not rebuilt.
  const generation = () => {
    const db = new Database(stateDbPath(home), { readonly: true, fileMustExist: true });
    try { return db.prepare('SELECT active_generation AS generation FROM repo_index_state').get().generation; } finally { db.close(); }
  };
  const cleanup = () => { for (const dir of [repo, home]) rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); };
  return { repo, env, run, search, generation, cleanup };
}

test('a binary file no longer forces a full rebuild on every structural change', () => {
  const fx = fixture('skip-binary');
  try {
    mkdirSync(join(fx.repo, 'src'));
    mkdirSync(join(fx.repo, 'assets'));
    writeFileSync(join(fx.repo, 'src', 'app.js'), 'export const zzSkipBaseline = 1;\n');
    writeFileSync(join(fx.repo, 'assets', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]));
    assert.deepEqual(fx.search('zzSkipBaseline'), ['src/app.js']);
    const before = fx.generation();
    writeFileSync(join(fx.repo, 'src', 'added.js'), 'export const zzSkipAdded = 2;\n');
    assert.deepEqual(fx.search('zzSkipAdded'), ['src/added.js']);
    assert.equal(fx.generation(), before, 'a new file must be patched into the active generation, not rebuilt');
  } finally { fx.cleanup(); }
});

test('an oversized file is skipped by incremental patches as well as by the full walk', () => {
  const fx = fixture('oversize-patch');
  try {
    mkdirSync(join(fx.repo, 'src'));
    writeFileSync(join(fx.repo, 'src', 'app.js'), 'export const zzOversizeBaseline = 1;\n');
    assert.deepEqual(fx.search('zzOversizeBaseline'), ['src/app.js']);
    writeFileSync(join(fx.repo, 'src', 'huge.js'), `export const zzOversizeNeedle = 1;\n${'const filler = "padding padding padding";\n'.repeat(70_000)}`);
    assert.deepEqual(fx.search('zzOversizeNeedle'), [], 'a file over the 2 MB cap must not be read by a patch');
    assert.deepEqual(fx.search('zzOversizeBaseline'), ['src/app.js']);
  } finally { fx.cleanup(); }
});

// Denying data reads (not attributes) makes the file unreadable while stat still works, which is the failure this guards.
const lockDown = (file) => (process.platform === 'win32'
  ? execFileSync('icacls', [file, '/deny', `${process.env.USERNAME}:(RD)`], { stdio: 'ignore' })
  : chmodSync(file, 0o000));
const release = (file) => (process.platform === 'win32'
  ? execFileSync('icacls', [file, '/remove:d', process.env.USERNAME], { stdio: 'ignore' })
  : chmodSync(file, 0o644));
const skipUnreadable = process.platform === 'win32' ? false : (process.getuid?.() === 0 ? 'root can read any file' : false);

test('a file that cannot be read right now keeps its searchable row until it can be read again', { skip: skipUnreadable }, () => {
  const fx = fixture('unreadable');
  const file = join(fx.repo, 'src', 'keep.js');
  try {
    mkdirSync(join(fx.repo, 'src'));
    writeFileSync(file, 'export const zzKeepOldMarker = 1;\n');
    assert.deepEqual(fx.search('zzKeepOldMarker'), ['src/keep.js']);
    writeFileSync(file, 'export const zzKeepNewMarker = 22;\n');
    lockDown(file);
    try {
      assert.deepEqual(fx.search('zzKeepOldMarker'), ['src/keep.js'], 'an unreadable file must keep its last indexed row, not be deleted');
      assert.deepEqual(fx.search('zzKeepNewMarker'), [], 'the unreadable new content is not indexed yet');
    } finally { release(file); }
    assert.deepEqual(fx.search('zzKeepNewMarker'), ['src/keep.js'], 'the next lookup after the read succeeds picks up the change');
    assert.deepEqual(fx.search('zzKeepOldMarker'), []);
  } finally {
    try { release(file); } catch { /* already released */ }
    fx.cleanup();
  }
});
