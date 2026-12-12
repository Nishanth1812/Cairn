// Regression tests for the indexer, lookup and ranking fixes. Black-box like the other suites: the built CLI runs against
// throwaway repositories and an isolated state directory, so nothing here touches the user's real Cairn state.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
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
  return { repo, home, env, run, search, generation, cleanup };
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

test('a finished index leaves no index or background lock files behind', () => {
  const fx = fixture('locks');
  try {
    mkdirSync(join(fx.repo, 'src'));
    writeFileSync(join(fx.repo, 'src', 'app.js'), 'export const zzLockProbe = 1;\n');
    assert.deepEqual(fx.search('zzLockProbe'), ['src/app.js']);
    const leftovers = readdirSync(dirname(stateDbPath(fx.home))).filter((name) => name.endsWith('.lock'));
    assert.deepEqual(leftovers, [], 'the background worker and the index writer must each remove their lock on exit');
  } finally { fx.cleanup(); }
});

test('lockfiles and data dumps are not indexed; small configuration JSON still is', () => {
  const fx = fixture('hygiene');
  try {
    mkdirSync(join(fx.repo, 'src'));
    writeFileSync(join(fx.repo, 'src', 'app.js'), 'export const zzHygieneSource = 1;\n');
    writeFileSync(join(fx.repo, 'yarn.lock'), '# zzHygieneLockfile\nresolved "https://example.invalid/pkg"\n');
    mkdirSync(join(fx.repo, 'data'));
    writeFileSync(join(fx.repo, 'data', 'metrics.csv'), 'name,value\nzzHygieneCsv,1\n');
    writeFileSync(join(fx.repo, 'tsconfig.json'), '{ "compilerOptions": { "zzHygieneConfig": true } }\n');
    writeFileSync(join(fx.repo, 'metrics.json'), `{"zzHygieneBigJson": ${'0123456789'.repeat(30_000)}}\n`);
    assert.deepEqual(fx.search('zzHygieneSource'), ['src/app.js']);
    assert.deepEqual(fx.search('zzHygieneLockfile'), [], 'a lockfile is never indexed');
    assert.deepEqual(fx.search('zzHygieneCsv'), [], 'CSV data dumps are never indexed');
    assert.deepEqual(fx.search('zzHygieneBigJson'), [], 'JSON over 256 KB is treated as a generated artifact');
    assert.deepEqual(fx.search('zzHygieneConfig'), ['tsconfig.json'], 'small configuration JSON stays searchable');
  } finally { fx.cleanup(); }
});

test('a definition is found when the query spells its name in another case', () => {
  const fx = fixture('case-definition');
  try {
    mkdirSync(join(fx.repo, 'src'));
    writeFileSync(join(fx.repo, 'src', 'context.js'), 'export function createContext(options) {\n  return { ...options };\n}\n');
    writeFileSync(join(fx.repo, 'src', 'usage.js'), 'export const notes = \'createcontext createcontext createcontext createcontext createcontext createcontext\';\n');
    const hits = JSON.parse(fx.run(['search', 'createcontext', '--json'])).data;
    assert.equal(hits[0].path, 'src/context.js', 'the declaration of createContext must outrank a file that only repeats the word');
  } finally { fx.cleanup(); }
});

test('context keeps at most two windows per file and never exceeds its budget, even when the first window is clipped', () => {
  const fx = fixture('packer');
  try {
    mkdirSync(join(fx.repo, 'src'));
    const sections = Array.from({ length: 12 }, (_, i) => `export function section${i}() {\n  return zzWindowProbe + ${i};\n}\n${'// filler line\n'.repeat(40)}`).join('');
    writeFileSync(join(fx.repo, 'src', 'sections.js'), sections);
    writeFileSync(join(fx.repo, 'src', 'other.js'), 'export const zzWindowProbeOther = zzWindowProbe;\n');
    const data = JSON.parse(fx.run(['context', 'zzWindowProbe', '--json'])).data;
    const windows = data.items.filter((item) => item.path === 'src/sections.js').length;
    assert.ok(windows <= 2, `expected at most 2 windows from one file, got ${windows}`);
    assert.ok(data.estimatedTokens <= data.budget);
    const tiny = JSON.parse(fx.run(['context', 'zzWindowProbe', '--budget', '24', '--json'])).data;
    assert.ok(tiny.estimatedTokens <= 24, `a 24-token budget was exceeded: ${tiny.estimatedTokens}`);
  } finally { fx.cleanup(); }
});

test('dense code is counted at about three characters per token, so packed output is not undercounted', () => {
  const fx = fixture('estimate');
  try {
    mkdirSync(join(fx.repo, 'src'));
    const body = Array.from({ length: 60 }, (_, i) => `  const value${i} = compute(input[${i}], options.limit * ${i}) + helper(values, { key: ${i} });`).join('\n');
    writeFileSync(join(fx.repo, 'src', 'dense.js'), `export function zzEstimateProbe(input, options, values) {\n${body}\n}\n`);
    const data = JSON.parse(fx.run(['context', 'zzEstimateProbe', '--budget', '1000', '--json'])).data;
    const characters = data.items.reduce((sum, item) => sum + item.safeText.length, 0);
    assert.ok(data.estimatedTokens >= Math.floor(characters / 3), `${data.estimatedTokens} tokens cannot hold ${characters} characters of code`);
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
