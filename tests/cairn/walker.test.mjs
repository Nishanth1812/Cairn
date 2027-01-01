// Which files the repository walk picks up. Real git is the reference for .gitignore rules.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { cliFixture } from './cliFixture.mjs';

const indexedPaths = (fx) => fx.withDb((db) => db.prepare('SELECT f.path FROM files f JOIN repo_index_state s ON s.active_generation = f.generation_id ORDER BY f.path').all().map((row) => row.path));

test('.gitignore rules select the same files as git', () => {
  const rules = [
    '**/logs', '/rooted.js', 'dist/**', '[Bb]in/', 'Report[0-9].js', 'not[!a-c].js', 'a/**/deep.js', 'docs/*.md', '*.tmp', '!keep.tmp',
    '\\#literal.js', '\\!bang.js', 'spaced.js   ', '# comment', '', 'on?.js', '[z-a].js', 'build', '!nested/build', 'x{1,2}.js',
  ];
  const files = {};
  for (const path of [
    'main.js', 'logs/a.js', 'nested/logs/b.js', 'rooted.js', 'nested/rooted.js', 'dist/out.js', 'dist/sub/out.js', 'nested/dist/in.js',
    'Bin/c.js', 'bin2/c.js', 'nested/bin/d.js', 'Report1.js', 'ReportX.js', 'nota.js', 'notz.js', 'a/deep.js', 'a/b/c/deep.js', 'a/shallow.js',
    'docs/x.md', 'docs/sub/y.md', 'drop.tmp', 'keep.tmp', '#literal.js', '!bang.js', 'spaced.js', 'one.js', 'onto.js', 'build/x.js',
    'nested/build/y.js', 'x1.js', 'x{1,2}.js', 'nested/local.js', 'nested/deeper/local.js', 'nested/other.js',
  ]) files[path] = `export const value = ${JSON.stringify(path)};\n`;
  const fx = cliFixture('gitignore', files);
  try {
    writeFileSync(join(fx.repo, '.gitignore'), `\uFEFFfirst-rule.js\n${rules.join('\n')}\n`);
    fx.write({ 'first-rule.js': 'export const first = 1;\n', 'nested/.gitignore': '/local.js\n' });
    fx.json(['search', 'value']);
    const expected = fx.git('-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard').split('\n').filter((path) => path && !path.endsWith('.gitignore')).sort();
    assert.ok(expected.includes('main.js') && !expected.includes('logs/a.js') && !expected.includes('first-rule.js'));
    assert.deepEqual(indexedPaths(fx).sort(), expected);
  } finally { fx.cleanup(); }
});

test('a file that contains the replacement character is indexed; invalid UTF-8 is not', () => {
  const fx = cliFixture('encoding', { 'valid.js': 'export const replacementMark = "\uFFFD";\n' });
  try {
    writeFileSync(join(fx.repo, 'latin1.js'), Buffer.from('export const latinMark = "caf\xe9";\n', 'latin1'));
    assert.equal(fx.json(['search', 'replacementMark']).data[0].path, 'valid.js');
    assert.deepEqual(fx.json(['search', 'latinMark', '--exact']).data, []);
  } finally { fx.cleanup(); }
});

test('git info/exclude and core.excludesFile match git ls-files --exclude-standard', () => {
  const fx = cliFixture('exclude-stack', {
    'keep.js': 'export const keepMarker = 1;\n',
    'info-ignored.js': 'export const infoIgnoredMarker = 2;\n',
    'global-ignored.js': 'export const globalIgnoredMarker = 3;\n',
    'unignored-by-gitignore.js': 'export const negatedMarker = 4;\n',
  });
  try {
    writeFileSync(join(fx.repo, '.git', 'info', 'exclude'), 'info-ignored.js\nunignored-by-gitignore.js\n');
    const globalIgnore = join(fx.home, 'global-git-ignore');
    writeFileSync(globalIgnore, 'global-ignored.js\n');
    fx.git('config', 'core.excludesFile', globalIgnore);
    writeFileSync(join(fx.repo, '.gitignore'), '!unignored-by-gitignore.js\n');
    fx.json(['search', 'Marker']);
    const expected = fx.git('-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard').split('\n').filter((path) => path && !path.endsWith('.gitignore')).sort();
    assert.deepEqual(indexedPaths(fx).sort(), expected);
    assert.ok(expected.includes('keep.js'));
    assert.ok(expected.includes('unignored-by-gitignore.js'));
    assert.ok(!expected.includes('info-ignored.js'));
    assert.ok(!expected.includes('global-ignored.js'));
  } finally { fx.cleanup(); }
});

test('node_modules, dist, and build are skipped by default without .gitignore, while .gitignore negation overrides them', () => {
  const fx = cliFixture('default-skips', {
    'src/app.js': 'export const appMarker = 1;\n',
    'node_modules/pkg/index.js': 'export const depMarker = 2;\n',
    'dist/bundle.js': 'export const distMarker = 3;\n',
    'build/out.js': 'export const buildMarker = 4;\n',
  });
  try {
    fx.json(['search', 'Marker']);
    assert.deepEqual(indexedPaths(fx), ['src/app.js']);
    writeFileSync(join(fx.repo, '.gitignore'), '!/dist/\n');
    fx.json(['index', '--force']);
    assert.deepEqual(indexedPaths(fx).sort(), ['dist/bundle.js', 'src/app.js']);
  } finally { fx.cleanup(); }
});
