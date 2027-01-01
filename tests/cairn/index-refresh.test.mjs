// How a lookup brings the index up to date: branch switches, symlinks, newly defined names, other repositories in the same database.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { cliFixture } from './cliFixture.mjs';

test('switching branches patches the index in place instead of rebuilding it', () => {
  const fx = cliFixture('branch', { 'a.js': 'export function onMain() { return 1; }\n', 'b.js': 'export function shared() { return 2; }\n' });
  try {
    fx.git('add', '-A'); fx.git('commit', '-qm', 'main');
    assert.equal(fx.json(['search', 'onMain']).data[0].path, 'a.js');
    const generation = fx.generation();
    fx.git('checkout', '-q', '-b', 'other');
    fx.write({ 'a.js': 'export function onOther() { return 3; }\n', 'new.js': 'export function addedOnOther() { return 4; }\n' });
    fx.git('add', '-A'); fx.git('commit', '-qm', 'other');
    assert.equal(fx.json(['search', 'addedOnOther']).data[0].path, 'new.js');
    fx.git('checkout', '-q', 'main');
    assert.deepEqual(fx.json(['search', 'addedOnOther']).data, []);
    assert.equal(fx.json(['search', 'onMain']).data[0].path, 'a.js');
    assert.equal(fx.generation(), generation, 'a small branch switch must not rebuild the index');
  } finally { fx.cleanup(); }
});

test('an indexed file replaced by a symlink out of the repository is dropped, not followed', (t) => {
  const fx = cliFixture('symlink', { 'a.js': 'export function insideRepo() { return 1; }\n' });
  try {
    assert.equal(fx.json(['search', 'insideRepo']).data.length, 1);
    const outside = join(fx.root, 'outside.js'), file = join(fx.repo, 'a.js'), before = statSync(fx.repo);
    writeFileSync(outside, 'export const outsideRepoSecret = "leaked";\n');
    rmSync(file);
    try { symlinkSync(outside, file); } catch (error) { if (error.code === 'EPERM') return t.skip('creating symlinks needs a privilege here'); throw error; }
    utimesSync(fx.repo, before.atime, before.mtime); // hides the change from the folder check, so only the file check can catch it
    assert.deepEqual(fx.json(['search', 'outsideRepoSecret']).data, []);
    assert.deepEqual(fx.json(['search', 'insideRepo']).data, []);
  } finally { fx.cleanup(); }
});

test('--refs finds existing callers when an edit first defines a short or common name', () => {
  const files = { 'caller.js': 'export function main() { return ok() + get(); }\n', 'def.js': 'export function other() { return 1; }\n' };
  for (let i = 0; i < 55; i++) files[`filler${i}.js`] = `export function filler${i}() { return ${i}; }\n`;
  const fx = cliFixture('short-names', files);
  try {
    fx.json(['search', 'filler1']);
    const generation = fx.generation();
    fx.write({ 'def.js': 'export function ok() { return 1; }\nexport function get() { return 2; }\n' });
    for (const name of ['ok', 'get']) assert.deepEqual(fx.json(['search', '--refs', name]).data.map((hit) => hit.path), ['caller.js'], name);
    assert.equal(fx.generation(), generation, 'the edit must have been patched, or this test proves nothing');
  } finally { fx.cleanup(); }
});

test('rebuilding one repository leaves the text of the others searchable and the text index consistent', () => {
  const fx = cliFixture('two-repos', { 'a.js': 'export function firstRepoNeedle() { return 1; }\n' });
  try {
    const second = fx.addRepo('second', { 'b.js': 'export function secondRepoNeedle() { return 2; }\n' });
    fx.json(['search', 'firstRepoNeedle']);
    fx.json(['search', 'secondRepoNeedle'], { cwd: second });
    assert.equal(fx.run(['index', '--force']).code, 0);
    assert.equal(fx.json(['search', 'secondRepoNeedle'], { cwd: second }).data[0].path, 'b.js');
    assert.equal(fx.json(['search', 'firstRepoNeedle']).data[0].path, 'a.js');
    fx.withDb((db) => {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chunk_fts WHERE chunk_fts MATCH ?').get('"needle"').n, 2, 'the replaced generation must leave no text behind');
      db.prepare("INSERT INTO chunk_fts(chunk_fts, rank) VALUES('integrity-check', 1)").run(); // throws when the index and its rows disagree
      const plan = (sql) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => row.detail).join();
      assert.match(plan('SELECT 1 FROM symbols WHERE parent_id = 1'), /idx_symbols_parent/);
      assert.match(plan("SELECT id FROM symbols WHERE name COLLATE NOCASE = 'x'"), /idx_symbols_name_nocase/);
    });
  } finally { fx.cleanup(); }
});

test('clean --scope all keeps lookups newer than the configured retention', () => {
  const fx = cliFixture('retention', { 'a.js': 'export function kept() { return 1; }\n' });
  try {
    fx.run(['init']);
    const configFile = readdirSync(fx.home, { recursive: true }).map((name) => join(fx.home, String(name))).find((path) => path.endsWith('config.json') && existsSync(path));
    writeFileSync(configFile, JSON.stringify({ ...JSON.parse(readFileSync(configFile, 'utf8')), retentionDays: 365 }));
    const add = (days) => fx.withDb((db) => db.prepare("INSERT INTO tool_calls (tool, returned_tokens, observed_at) VALUES ('search', 1, ?)").run(new Date(Date.now() - days * 86_400_000).toISOString()));
    add(120); add(400);
    assert.equal(fx.json(['clean', '--scope', 'all', '--dry-run']).data.planned, 1);
    assert.equal(fx.json(['clean', '--scope', 'all', '--yes']).data.removed, 1);
    assert.equal(fx.withDb((db) => db.prepare('SELECT COUNT(*) AS n FROM tool_calls').get().n), 1);
  } finally { fx.cleanup(); }
});

test('when tracked files cannot be counted, the message names the real cause', () => {
  const fx = cliFixture('no-git', { 'a.js': 'export const x = 1;\n' });
  try {
    const path = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH');
    const result = fx.run(['search', 'x'], { env: { [path]: fx.home } });
    assert.equal(result.code, 3, result.out);
    assert.match(result.err, /git was not found on PATH/);
  } finally { fx.cleanup(); }
});

test('index patches a small change in place, and --force still rebuilds', () => {
  const f = cliFixture('index-patch', { 'src/store.ts': 'export function get() {\n  return 1;\n}\n', 'src/caller.ts': 'export function useStore() {\n  return get();\n}\n' });
  try {
    const links = () => f.withDb((db) => db.prepare("SELECT COUNT(*) AS n FROM edges e JOIN symbols s ON s.id = e.target_symbol_id WHERE s.name = 'get'").get().n);
    assert.equal(f.run(['repos', 'register', f.repo]).code, 0);
    const first = f.json(['index']).data.generationId;
    assert.equal(links(), 1);
    f.write({ 'src/store.ts': 'export function get() {\n  return 2; // patchedMarker\n}\n' });
    const patched = f.json(['index']).data;
    assert.equal(patched.generationId, first);
    assert.equal(patched.reusedFiles, patched.files - 1);
    assert.match(f.run(['search', '--exact', 'patchedMarker']).out, /src\/store\.ts:2/);
    assert.equal(links(), 1);
    assert.notEqual(f.json(['index', '--force']).data.generationId, first);
    assert.equal(links(), 1);
  } finally { f.cleanup(); }
});
