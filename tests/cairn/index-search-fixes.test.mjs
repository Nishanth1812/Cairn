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

test('wrapped signatures, enums, constants, C# and .mjs/.cjs/.mts/.cts register symbols and references', () => {
  const fx = fixture('symbols-langs');
  try {
    mkdirSync(join(fx.repo, 'src'));
    writeFileSync(join(fx.repo, 'src', 'defs.ts'), [
      'export enum ZzColorKind { Red, Blue }',
      'export function zzWrappedOwner(',
      '  firstArg: string,',
      '  secondArg: number,',
      '): number {',
      '  return zzCalleeTarget(secondArg);',
      '}',
      'export function zzCalleeTarget(n: number): number { return n + 1; }',
    ].join('\n'));
    writeFileSync(join(fx.repo, 'src', 'mod.mjs'), 'import { zzCalleeTarget } from "./defs.ts";\nexport function runMjs() { return zzCalleeTarget(1); }\n');
    writeFileSync(join(fx.repo, 'src', 'lib.rs'), 'pub const ZZ_RUST_LIMIT: usize = 42;\npub static ZZ_RUST_FLAG: bool = true;\n');
    writeFileSync(join(fx.repo, 'src', 'defs.h'), '#define ZZ_C_LIMIT 99\n#define ZZ_C_MACRO(x) ((x) + 1)\n');
    writeFileSync(join(fx.repo, 'src', 'config.py'), 'ZZ_PY_CONSTANT = 123\ndef zz_py_fn():\n  return ZZ_PY_CONSTANT\n');
    writeFileSync(join(fx.repo, 'src', 'Service.cs'), 'public class ZzCsharpService {\n  public int Run() { return Helper(); }\n  public int Helper() { return 1; }\n}\n');

    const kinds = (kind) => JSON.parse(fx.run(['search', '--kind', kind, '*', '--json'])).data.map((s) => s.name);
    assert.ok(kinds('type').includes('ZzColorKind'), 'TS enum should index as type');
    assert.ok(kinds('variable').includes('ZZ_RUST_LIMIT') && kinds('variable').includes('ZZ_RUST_FLAG'), 'Rust const/static should index');
    assert.ok(kinds('variable').includes('ZZ_C_LIMIT') && kinds('function').includes('ZZ_C_MACRO'), 'C #define should index');
    assert.ok(kinds('variable').includes('ZZ_PY_CONSTANT'), 'Python module variable should index');
    assert.ok(kinds('class').includes('ZzCsharpService') && kinds('method').includes('Run'), 'C# class and method should index');

    const wrapped = JSON.parse(fx.run(['search', '--kind', 'function', 'zzWrappedOwner', '--json'])).data[0];
    assert.equal(wrapped.startLine, 2);
    assert.equal(wrapped.endLine, 7, 'wrapped multiline signature must span through its closing brace');

    const refs = JSON.parse(fx.run(['search', '--refs', 'zzCalleeTarget', '--json'])).data;
    assert.ok(refs.some((r) => r.path === 'src/defs.ts' && r.groupName === 'zzWrappedOwner' && r.referenceKind === 'call'), 'call inside wrapped signature must attribute to owner');
    assert.ok(refs.some((r) => r.path === 'src/mod.mjs' && r.referenceKind === 'call'), '.mjs caller must appear in --refs');

    const csRefs = JSON.parse(fx.run(['search', '--refs', 'Helper', '--json'])).data;
    assert.ok(csRefs.some((r) => r.path === 'src/Service.cs' && r.groupName === 'Run'), 'C# references must appear in --refs');
  } finally { fx.cleanup(); }
});

test('template interpolation, multi-line imports, Python imports, CJS require and namespace re-exports register references', () => {
  const fx = fixture('ref-sites');
  try {
    mkdirSync(join(fx.repo, 'src'));
    writeFileSync(join(fx.repo, 'src', 'target.ts'), 'export function zzRefTarget() { return 1; }\n');
    writeFileSync(join(fx.repo, 'src', 'multi.ts'), [
      'import {',
      '  zzRefTarget,',
      '} from "./target";',
      'export function render() {',
      '  return `value=${zzRefTarget()}`;',
      '}',
    ].join('\n'));
    writeFileSync(join(fx.repo, 'src', 'cjs.js'), 'const { zzRefTarget } = require("./target");\nmodule.exports = zzRefTarget;\n');
    writeFileSync(join(fx.repo, 'src', 'barrel.ts'), 'export * as targetNs from "./target";\n');
    writeFileSync(join(fx.repo, 'src', 'py_mod.py'), 'def zz_py_target():\n  return 1\n');
    writeFileSync(join(fx.repo, 'src', 'py_use.py'), 'from py_mod import zz_py_target\n');

    const refs = JSON.parse(fx.run(['search', '--refs', 'zzRefTarget', '--json'])).data;
    assert.ok(refs.some((r) => r.path === 'src/multi.ts' && r.line === 2 && r.referenceKind === 'import'), 'multi-line import specifier must classify as import');
    assert.ok(refs.some((r) => r.path === 'src/multi.ts' && r.line === 5 && r.referenceKind === 'call'), 'template ${...} call must be detected');
    assert.ok(refs.some((r) => r.path === 'src/cjs.js' && r.line === 1 && r.referenceKind === 'import'), 'CommonJS require destructuring must classify as import');
    assert.ok(refs.some((r) => r.path === 'src/barrel.ts' && r.referenceKind === 're-export'), 'export * as ns must classify as re-export');

    const pyRefs = JSON.parse(fx.run(['search', '--refs', 'zz_py_target', '--json'])).data;
    assert.ok(pyRefs.some((r) => r.path === 'src/py_use.py' && r.referenceKind === 'import'), 'Python from ... import must classify as import');
  } finally { fx.cleanup(); }
});

test('reference edges rank nearby targets ahead of earlier alphabetical files', () => {
  const fx = fixture('edge-locality');
  try {
    for (const dir of ['a_far1', 'a_far2', 'a_far3', 'a_far4', 'a_far5', 'a_far6', 'z_local']) {
      mkdirSync(join(fx.repo, 'src', dir), { recursive: true });
      writeFileSync(join(fx.repo, 'src', dir, 'shared.ts'), `export function zzSharedLocal() { return "${dir}"; }\n`);
    }
    writeFileSync(join(fx.repo, 'src', 'z_local', 'caller.ts'), 'export function zzLocalCaller() { return zzSharedLocal(); }\n');
    assert.ok(fx.search('zzLocalCaller').includes('src/z_local/caller.ts'));

    const db = new Database(stateDbPath(fx.home), { readonly: true, fileMustExist: true });
    try {
      const targetPaths = db.prepare(`
        SELECT tf.path AS path
        FROM edges e
        JOIN symbols ss ON ss.id = e.source_symbol_id
        JOIN symbols ts ON ts.id = e.target_symbol_id
        JOIN files tf ON tf.id = ts.file_id
        WHERE ss.name = 'zzLocalCaller' AND ts.name = 'zzSharedLocal'
      `).all().map((r) => r.path);
      assert.ok(targetPaths.includes('src/z_local/shared.ts'), `expected same-directory target in top 5 edges, got ${JSON.stringify(targetPaths)}`);
    } finally { db.close(); }
  } finally { fx.cleanup(); }
});

test('exact search handles non-ASCII case folding and lookup bounds regex scan duration', async () => {
  const fx = fixture('unicode-timeout');
  try {
    mkdirSync(join(fx.repo, 'src'));
    writeFileSync(join(fx.repo, 'src', 'menu.ts'), 'export const drink = "CAFÉ";\n');
    const exact = JSON.parse(fx.run(['search', 'café', '--exact', '--json'])).data;
    assert.equal(exact.length, 1);
    assert.equal(exact[0].path, 'src/menu.ts');

    const { compileOptimizeModules, importBuilt } = await import('./optimize-helpers.mjs');
    const buildDir = compileOptimizeModules(['src/cairn/context/lookup.ts']);
    try {
      const { exactMatches } = await importBuilt(buildDir, 'lookup.js');
      writeFileSync(join(fx.repo, 'src', 'many.ts'), Array.from({ length: 120 }, (_, i) => `export const row${i} = ${i};`).concat('x'.repeat(60)).join('\n'));
      assert.deepEqual(fx.search('row99'), ['src/many.ts']);
      const db = new Database(stateDbPath(fx.home), { readonly: true, fileMustExist: true });
      try {
        const repoId = db.prepare('SELECT id FROM repositories').get().id;
        const started = Date.now(); // one exec() call on one line that would backtrack for hours
        assert.throws(() => exactMatches(db, repoId, '^(x|x)*y', { regex: true, maxMs: 300 }), /timed out after 300ms; simplify the pattern/i);
        assert.ok(Date.now() - started < 20_000);
        assert.equal(exactMatches(db, repoId, 'row9\\d+', { regex: true }).length, 10, 'the database stays usable after a timeout');
      } finally { db.close(); }
    } finally { rmSync(buildDir, { recursive: true, force: true }); }
  } finally { fx.cleanup(); }
});

test('retrieval benchmark baseline strips stopwords and requires significant terms', async () => {
  const fx = fixture('bench-baseline');
  try {
    mkdirSync(join(fx.repo, 'src'));
    writeFileSync(join(fx.repo, 'src', 'auth.ts'), 'export function validateSessionToken() { return true; }\n');
    writeFileSync(join(fx.repo, 'src', 'noise.ts'), '// the and for where is this file located\nexport const unrelated = 1;\n');
    assert.ok(fx.search('validateSessionToken').includes('src/auth.ts'));
    const { compileOptimizeModules, importBuilt } = await import('./optimize-helpers.mjs');
    const buildDir = compileOptimizeModules(['src/cairn/bench/retrieval.ts']);
    try {
      const { runRetrievalBenchmark } = await importBuilt(buildDir, 'bench/retrieval.js');
      const db = new Database(stateDbPath(fx.home), { readonly: true, fileMustExist: true });
      try {
        const repoId = db.prepare('SELECT id FROM repositories').get().id;
        const outDir = join(fx.home, 'bench-out');
        const report = await runRetrievalBenchmark(db, repoId, fx.repo, [
          { query: 'where is validateSessionToken', expectedTop3: ['src/auth.ts'], split: 'heldout' },
        ], outDir);
        assert.equal(report.heldout.queryCount, 1);
        assert.equal(report.tuning.queryCount, 0);
        assert.deepEqual(report.rows[0].baselineFiles, ['src/auth.ts'], 'noise.ts matching only stopwords must not enter the baseline');
      } finally { db.close(); }
    } finally { rmSync(buildDir, { recursive: true, force: true }); }
  } finally { fx.cleanup(); }
});
