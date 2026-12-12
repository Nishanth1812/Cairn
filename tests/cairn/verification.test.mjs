// Black-box tests for `cairn verify`: running commands, recording results, task links, and check suggestions.
// Everything runs against temp repos and an isolated home, never the user's state.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import Database from 'better-sqlite3';
import { stateDbPath } from './stateDb.mjs';

const BIN = resolve('dist/context.js');
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cairn-verify-')));
const home = mkdtempSync(join(tmpdir(), 'cairn-verify-home-'));
const env = { ...process.env, CLAUDE_CODE_SESSION_ID: undefined, TEMP: join(home, 't'), TMP: join(home, 't'), TMPDIR: join(home, 't'), HOME: home, USERPROFILE: home, APPDATA: join(home, 'r'), LOCALAPPDATA: join(home, 'l'), XDG_CONFIG_HOME: join(home, 'c'), XDG_STATE_HOME: join(home, 's'), XDG_CACHE_HOME: join(home, 'k') };
const cli = (cwd, args) => spawnSync('node', ['--no-warnings', BIN, ...args], { cwd, env, encoding: 'utf8' });
const json = (result) => JSON.parse(result.stdout);
// Each argument is passed as one argv entry, so a quoted command reaches the CLI exactly as typed in a shell.
const node = (script) => `node -e "${script}"`;

let counter = 0;
function makeRepo(files = {}) {
  const dir = join(root, `repo-${counter++}`);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}
function registered(files = {}) {
  const dir = makeRepo(files);
  const result = cli(dir, ['repos', 'register', dir, '--json']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return dir;
}
const taskId = (dir, title) => json(cli(dir, ['task', 'start', title, '--json'])).data.id;

before(() => { mkdirSync(join(home, 't'), { recursive: true }); assert.ok(json(cli(root, ['init', '--json'])).ok); });
after(() => { rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); rmSync(home, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); });

// ---- Running commands -------------------------------------------------------

test('verify runs a command with nested quotes and spaces, which cmd.exe mangles without verbatim arguments on Windows', () => {
  const dir = registered();
  const result = cli(dir, ['verify', '--json', '--', node("console.log('two words')")]);
  const record = json(result).data;
  assert.equal(record.exitCode, 0, JSON.stringify(record));
  assert.match(record.outputTail, /two words/);
  assert.equal(result.status, 0);
});

test('verify returns the command exit code as its own exit code', () => {
  const dir = registered();
  const result = cli(dir, ['verify', '--json', '--', node('process.exit(3)')]);
  assert.equal(json(result).data.exitCode, 3);
  assert.equal(result.status, 3);
});

test('a failing verify keeps its output tail for the reader', () => {
  const dir = registered();
  const record = json(cli(dir, ['verify', '--json', '--', node("console.error('boom detail'); process.exit(2)")])).data;
  assert.equal(record.exitCode, 2);
  assert.match(record.outputTail, /boom detail/);
});

test('POSIX verify runs through /bin/sh', { skip: process.platform === 'win32' && 'POSIX shell syntax only' }, () => {
  const dir = registered();
  const record = json(cli(dir, ['verify', '--json', '--', 'printf a && printf b'])).data;
  assert.equal(record.exitCode, 0);
  assert.equal(record.outputTail, 'ab');
});

test('files a command writes are recorded as changed during the run, and earlier edits only in changedFiles', () => {
  const dir = registered({ 'src/dirty.ts': 'export const dirty = 1;\n' });
  const writer = node("require('node:fs').writeFileSync('generated.txt', 'x')");
  const record = json(cli(dir, ['verify', '--json', '--', writer])).data;
  assert.deepEqual(record.changedDuringRun, ['generated.txt']);
  assert.ok(record.changedFiles.includes('generated.txt'), JSON.stringify(record.changedFiles));
  assert.ok(record.changedFiles.includes('src/dirty.ts'), JSON.stringify(record.changedFiles));
  assert.ok(!record.changedDuringRun.includes('src/dirty.ts'));
});

test('verify without a command reports the suggested checks instead of running anything', () => {
  const dir = registered({ 'package.json': JSON.stringify({ scripts: { test: 'vitest run', lint: 'eslint .' }, devDependencies: { vitest: '^1.0.0' } }) });
  const data = json(cli(dir, ['verify', '--json'])).data;
  assert.deepEqual(data, ['npm run test', 'npm run lint']);
});

test('verify outside a git repository fails with exit 3', () => {
  const dir = join(root, 'not-a-repo');
  mkdirSync(dir, { recursive: true });
  const result = cli(dir, ['verify', '--json', '--', 'node -v']);
  assert.equal(result.status, 3);
});

// ---- Recording results on a task -----------------------------------------------

test('verify --task records the run on that task and task resume reports the latest result', () => {
  const dir = registered({ 'src/app.ts': 'export const app = 1;\n' });
  const task = taskId(dir, 'Fix parser');
  assert.equal(cli(dir, ['verify', '--task', task, '--json', '--', node('process.exit(0)')]).status, 0);
  const passed = json(cli(dir, ['task', 'resume', task, '--json'])).data;
  assert.match(passed.verificationText, /passed, exit 0/);
  assert.equal(passed.checkpoint.verificationRecords.length, 1);

  assert.equal(cli(dir, ['verify', '--task', task, '--json', '--', node("console.error('tests broke'); process.exit(2)")]).status, 2);
  const failed = json(cli(dir, ['task', 'resume', task, '--json'])).data;
  assert.match(failed.verificationText, /failed \(exit 2\)/);
  assert.match(failed.verificationText, /tests broke/);
  assert.equal(failed.checkpoint.verificationRecords.length, 2);
});

test('verification history keeps only the five most recent records', () => {
  const dir = registered();
  const task = taskId(dir, 'Long run');
  for (let i = 0; i < 6; i++) assert.equal(cli(dir, ['verify', '--task', task, '--json', '--', node(`process.exit(${i})`)]).status, i);
  const records = json(cli(dir, ['task', 'resume', task, '--json'])).data.checkpoint.verificationRecords;
  assert.equal(records.length, 5);
  assert.deepEqual(records.map((record) => record.exitCode), [1, 2, 3, 4, 5]);
});

test('verify --task refuses a task that belongs to another repository or does not exist', () => {
  const dir = registered();
  const other = registered();
  const foreign = taskId(other, 'Elsewhere');
  assert.equal(cli(dir, ['verify', '--task', foreign, '--json', '--', 'node -v']).status, 3);
  assert.equal(cli(dir, ['verify', '--task', 'no-such-task', '--json', '--', 'node -v']).status, 3);
});

// ---- Suggestions ---------------------------------------------------------------

const vitestPackage = JSON.stringify({ scripts: { test: 'vitest run' }, devDependencies: { vitest: '^1.0.0' } });
const suggest = (dir) => json(cli(dir, ['verify', '--suggest', '--json'])).data;

test('suggestions find co-located, tests/, test/, __tests__/, and spec/ files for each changed file', () => {
  const dir = registered({
    'package.json': vitestPackage,
    'src/lib/parse.ts': 'export {};\n',
    'src/lib/parse.test.ts': 'export {};\n',
    'tests/unit/parse.spec.ts': 'export {};\n',
    'src/util.ts': 'export {};\n',
    'test/util.test.ts': 'export {};\n',
    'src/view.ts': 'export {};\n',
    '__tests__/view.test.tsx': 'export {};\n',
    'src/store.ts': 'export {};\n',
    'spec/store.spec.ts': 'export {};\n',
  });
  const suggestions = suggest(dir);
  assert.match(suggestions[0], /^npx vitest run /);
  for (const file of ['src/lib/parse.test.ts', 'tests/unit/parse.spec.ts', 'test/util.test.ts', '__tests__/view.test.tsx', 'spec/store.spec.ts']) {
    assert.ok(suggestions[0].includes(file), `${file} missing from ${suggestions[0]}`);
  }
  assert.deepEqual(suggestions.slice(1), ['npm run test']);
});

test('a changed test file is suggested itself', () => {
  const dir = registered({ 'package.json': vitestPackage, 'tests/cli.test.ts': 'export {};\n' });
  assert.equal(suggest(dir)[0], 'npx vitest run tests/cli.test.ts');
});

test('an extensionless changed file never matches a ".test" or ".spec" file', () => {
  // Before the fix, the empty extension produced candidate names ".test" and ".spec", matching this root file.
  const dir = registered({ 'package.json': vitestPackage, '.test': 'stray\n', '.spec': 'stray\n', 'bin/deploy': '#!/bin/sh\n' });
  const suggestions = suggest(dir);
  assert.ok(!suggestions.some((command) => command.includes('.test') || command.includes('.spec')), JSON.stringify(suggestions));
});

test('jest is invoked without the vitest "run" subcommand', () => {
  const dir = registered({
    'package.json': JSON.stringify({ scripts: { test: 'jest' }, devDependencies: { jest: '^29.0.0' } }),
    'src/math.js': 'module.exports = {};\n',
    'src/math.test.js': 'test("x", () => {});\n',
  });
  assert.equal(suggest(dir)[0], 'npx jest src/math.test.js');
});

test('Python tests are suggested for test_*.py and *_test.py files, with or without package.json', () => {
  const dir = registered({ 'app/models.py': 'x = 1\n', 'app/models_test.py': 'def test_a(): pass\n', 'tests/test_models.py': 'def test_b(): pass\n' });
  assert.equal(suggest(dir)[0], 'python -m pytest app/models_test.py tests/test_models.py');
});

test('Go tests are suggested per package directory', () => {
  const dir = registered({ 'pkg/store/store.go': 'package store\n', 'pkg/store/store_test.go': 'package store\n', 'README.md': 'hi\n' });
  assert.deepEqual(suggest(dir), ['go test ./pkg/store']);
});

test('paths with spaces are quoted in suggested commands', () => {
  const dir = registered({ 'package.json': vitestPackage, 'my src/a.ts': 'export {};\n', 'my src/a.test.ts': 'export {};\n' });
  assert.equal(suggest(dir)[0], 'npx vitest run "my src/a.test.ts"');
});

test('unrelated changes get only the package scripts', () => {
  const dir = registered({ 'package.json': vitestPackage, 'docs/readme.md': 'hi\n' });
  assert.deepEqual(suggest(dir), ['npm run test']);
});

test('a malformed package.json does not stop suggestions for Python files', () => {
  const dir = registered({ 'package.json': '{ not json', 'app/x.py': 'x = 1\n', 'tests/test_x.py': 'pass\n' });
  assert.equal(suggest(dir)[0], 'python -m pytest tests/test_x.py');
});

test('verify without --task creates a Verification task that holds the record', () => {
  const dir = registered();
  assert.equal(cli(dir, ['verify', '--json', '--', 'node -v']).status, 0);
  const db = new Database(stateDbPath(home), { readonly: true });
  try {
    assert.ok(db.prepare("SELECT 1 FROM tasks WHERE title = 'Verification'").get());
  } finally { db.close(); }
});

test('context verify runs the same command as verify', () => {
  const dir = registered();
  const record = json(cli(dir, ['context', 'verify', '--json', '--', 'node -v'])).data;
  assert.equal(record.exitCode, 0, JSON.stringify(record));
});

test('verify keeps words that were separate argv entries intact, including spacing and quote characters', () => {
  const dir = registered();
  const result = cli(dir, ['verify', '--json', '--', 'node', '-e', "console.log('two  words', \"q\")"]);
  const record = json(result).data;
  assert.equal(record.exitCode, 0, JSON.stringify(record));
  assert.match(record.outputTail, /two  words q/);
});
