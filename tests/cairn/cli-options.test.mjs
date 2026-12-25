// How the CLI reads its arguments and reports results: `--`, repository words, limits, empty results, verify, feedback sessions.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { cliFixture } from './cliFixture.mjs';
import { loadSource } from './sourceModule.mjs';

let fx, outside; // outside: a folder that is not inside any git checkout
const files = {
  'src/style.css': ':root { --primary-color: red; }\n',
  'src/pipes.sh': 'a || b\nstart_one\nstart_two\n',
  'src/methods.ts': 'export class Backend {\n  open(): void {\n  }\n}\nexport interface Shape {\n}\nexport type Alias = string;\n',
  'docs/Notes.md': 'primary-color is documented here\n',
};
for (let i = 0; i < 40; i++) files[`src/widget${i}.js`] = `export function widget${i}() { return "shared needle text ${'pad '.repeat(i)}"; }\n`;
before(() => { outside = mkdtempSync(join(realpathSync.native(tmpdir()), 'cairn-options-')); fx = cliFixture('options', files); fx.json(['search', 'widget1']); });
after(() => { fx?.cleanup(); rmSync(outside, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); });
const paths = (args) => fx.json(args).data.map((hit) => hit.path);

test('words after -- are query text, even when they look like options', () => {
  assert.deepEqual(paths(['search', '--exact', '--', '--primary-color']), ['src/style.css']);
  assert.deepEqual(paths(['search', '--exact', '--', '--version']), []);
  assert.match(fx.run(['--', 'widget3', '--quiet']).out, /^$/, 'a leading -- only escapes the command name');
  assert.equal(fx.json(['--', 'doctor']).command, 'context');
  assert.equal(fx.run(['search', '--exact', '--primary-color']).code, 2);
});

test('--limit cuts the ranked list without changing its order', () => {
  const all = paths(['search', 'shared needle', '--limit', '30', '--budget', '100000']);
  assert.equal(all.length, 30);
  for (const limit of [1, 3, 10]) assert.deepEqual(paths(['search', 'shared needle', '--limit', String(limit), '--budget', '100000']), all.slice(0, limit));
});

test('--exact lists every match unless a budget is given', () => {
  assert.equal(fx.json(['search', 'shared needle text', '--exact']).data.length, 40);
  assert.ok(fx.json(['search', 'shared needle text', '--exact', '--budget', '100']).data.length < 10);
  assert.equal(fx.json(['search', 'shared needle text', '--exact', '--limit', '5']).data.length, 5);
});

test('a search that finds nothing says so in text and stays an empty list in JSON', () => {
  for (const args of [['search', 'zzznothing'], ['search', 'zzznothing', '--exact'], ['search', 'zzz+nothing', '--regex'], ['search', 'zzznothing', '--kind', 'class'], ['zzznothing']]) {
    const result = fx.run(args);
    assert.equal(result.code, 0, args.join(' '));
    assert.match(result.out, /^No matches\.\n$/, args.join(' '));
  }
  assert.match(fx.run(['search', '--refs', 'zzznothing']).out, /No references\. .*--exact "zzznothing"/);
  assert.deepEqual(fx.json(['search', 'zzznothing']).data, []);
  assert.deepEqual(fx.json(['search', '--refs', 'zzznothing']).data, []);
});

test('--regex reads escaped pipes like grep, but not when they are literal', () => {
  assert.equal(fx.json(['search', 'start_one\\|start_two', '--regex']).data.length, 2);
  assert.deepEqual(fx.json(['search', 'a \\|\\| b', '--regex']).data.map((hit) => hit.text), ['a || b']);
  assert.equal(fx.run(['search', 'start\\|?', '--regex']).code, 0);
  assert.equal(fx.run(['search', 'start(', '--regex']).code, 2);
});

test('--path narrows by any part of the path, whatever its case', () => {
  assert.deepEqual(paths(['search', 'primary-color', '--exact', '--path', 'DOCS/notes']), ['docs/Notes.md']);
  assert.deepEqual(paths(['search', 'primary-color', '--exact', '--path', 'nowhere']), []);
});

test('a "definitions" query uses every kind word to pick the kind, not to filter names', () => {
  assert.deepEqual(fx.json(['search', 'interface definitions']).data.map((hit) => hit.name), ['Shape']);
  assert.deepEqual(fx.json(['search', 'list of type definitions for alias']).data.map((hit) => hit.name), ['Alias']);
  assert.deepEqual(fx.json(['search', 'method definitions in methods']).data.map((hit) => hit.name), ['open']);
});

test('a failing command still prints its result', () => {
  const result = fx.run(['verify', '--', process.execPath, '-e', 'console.log("why it failed"); process.exit(3)']);
  assert.equal(result.code, 3);
  assert.match(result.out, /why it failed/);
  assert.equal(fx.run(['verify', '--quiet', '--', process.execPath, '-e', 'process.exit(3)']).out, '');
});

test('verify passes every argument through the shell unchanged', () => {
  const words = ['a&b', 'c|d', '<e>', '%PATH%', '$HOME', '`x`', '(f)', 'g;h', '^', '!', '*', "it's", 'say "hi" & go', 'tail\\', 'x y\\', '', '--json', '--version'];
  fx.write({ 'args.cjs': 'require("fs").writeFileSync("args.json", JSON.stringify(process.argv.slice(2)));\n' });
  const result = fx.run(['verify', '--json', '--', 'node', 'args.cjs', ...words]);
  assert.equal(result.code, 0, result.out + result.err);
  assert.deepEqual(JSON.parse(fx.run(['verify', '--json', '--', 'node', '-p', 'require("fs").readFileSync("args.json","utf8")']).out).data.outputTail.trim(), JSON.stringify(words));
});

test('shell quoting for the other platform', async () => {
  const { shellCommand } = await loadSource('verification/runner.ts');
  assert.equal(shellCommand(['npm test && echo ok'], 'linux'), 'npm test && echo ok');
  assert.equal(shellCommand(['echo', '$HOME', "it's", 'plain-1.0', ''], 'linux'), `echo '$HOME' 'it'\\''s' plain-1.0 ''`);
  assert.equal(shellCommand(['echo', 'two words', 'a&b', '%PATH%'], 'win32'), 'echo "two words" ^"a^&b^" ^"^%PATH^%^"');
});

test('verify --timeout sets the limit in seconds', () => {
  const slow = fx.run(['verify', '--timeout', '1', '--', process.execPath, '-e', 'setTimeout(() => {}, 60000)']);
  assert.equal(slow.code, 124);
  assert.match(slow.out, /Stopped after 1 s; allow more with --timeout <seconds>/);
  for (const bad of ['0', 'abc', '99999999999']) assert.equal(fx.run(['verify', '--timeout', bad, '--', 'node', '-v']).code, 2, bad);
});

test('a trailing repository name is a query word inside any git checkout, and a repository elsewhere', () => {
  const other = fx.addRepo('unregistered', { 'x.js': 'export function insideOther() { return "repo"; }\n' });
  const inside = fx.json(['search', 'insideOther', 'repo'], { cwd: other });
  assert.deepEqual(inside.data.map((hit) => hit.path), ['x.js']);
  assert.match(inside.warnings.join(), /"repo" is part of the query because this folder is inside unregistered/);
  assert.deepEqual(fx.json(['search', 'widget7', 'repo'], { cwd: outside }).data.map((hit) => hit.path)[0], 'src/widget7.js');
});

test('with automatic registration off, registered repositories in a workspace are searched and new ones get a clear message', () => {
  const known = fx.addRepo(join(outside, 'known'), { 'k.js': 'export function knownSymbol() {}\n' }), fresh = fx.addRepo(join(outside, 'fresh'), { 'f.js': 'export function freshSymbol() {}\n' });
  fx.json(['repos', 'register', known]);
  fx.json(['auto', 'off']);
  try {
    assert.deepEqual(fx.json(['search', 'knownSymbol'], { cwd: outside }).data.map((hit) => hit.path), ['k.js']);
    const refused = fx.run(['search', 'freshSymbol'], { cwd: fresh });
    assert.equal(refused.code, 3);
    assert.match(refused.err, /automatic registration is off\. Run `cairn context repos register`/);
  } finally { fx.json(['auto', 'on']); }
  const temporary = fx.run(['search', 'freshSymbol'], { cwd: fresh });
  assert.equal(temporary.code, 3);
  assert.match(temporary.err, /home, system or temporary folder, which is not indexed automatically\. Run `cairn context repos register`/);
});

test('feedback finds the session with or without an agent suffix', () => {
  const session = '0a1b2c3d-1111-2222-3333-444455556666';
  fx.run(['search', 'widget2'], { env: { CLAUDE_CODE_SESSION_ID: session } });
  const file = (key) => fx.run(['feedback', 'the wrong file came back first', '--kind', 'miss', '--query', 'widget2', '--session', key]).code;
  for (const key of [session, `${session}-`, `${session}-agent-7-b`]) assert.equal(file(key), 0, key);
  assert.equal(file('0a1b2c3d-9999-2222-3333-444455556666'), 3);
});

test('folders that hold code excerpts are private to the user', { skip: process.platform === 'win32' && 'POSIX modes' }, () => {
  const state = fx.json(['init']).data.paths.state;
  assert.equal(statSync(state).mode & 0o077, 0);
});

test('the weak-match note is not counted against the budget of every hit', async () => {
  const { formatHit, formatSearch } = await loadSource('cli/format.ts');
  const hit = { path: 'a.js', startLine: 1, endLine: 1, safeText: 'one', symbols: [] };
  assert.doesNotMatch(formatHit(hit, 'one two three'), /No result contains/);
  assert.match(formatSearch([hit], 'one two three'), /No result contains every word/);
  assert.equal(formatSearch([], 'one two three'), '');
});
