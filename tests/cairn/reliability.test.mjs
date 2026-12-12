// Black-box tests for problems found in real usage data: clashing repo names, definitions losing to their neighbours,
// PowerShell searches going unnoticed, and lookups without timing.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { stateDbPath } from './stateDb.mjs';

const BIN = resolve('dist/context.js');
// On macOS, OS tmpdir sits under /var -> /private/var which auto-onboarding protects; prefer RUNNER_TEMP or repo parent outside .git.
const scratchRoot = process.platform === 'darwin' ? (process.env.RUNNER_TEMP || resolve('..')) : tmpdir();
const root = realpathSync.native(mkdtempSync(join(scratchRoot, 'cairn-rel-')));
const home = mkdtempSync(join(tmpdir(), 'cairn-home-'));
const env = { ...process.env, CLAUDE_CODE_SESSION_ID: undefined, TEMP: join(home, 't'), TMP: join(home, 't'), TMPDIR: join(home, 't'), HOME: home, USERPROFILE: home, APPDATA: join(home, 'r'), LOCALAPPDATA: join(home, 'l'), XDG_CONFIG_HOME: join(home, 'c'), XDG_STATE_HOME: join(home, 's'), XDG_CACHE_HOME: join(home, 'k') };
const run = (cwd, args, input = '') => execFileSync('node', ['--no-warnings', BIN, ...args], { cwd, env, input, encoding: 'utf8' });
const repo = join(root, 'one', 'api'), twin = join(root, 'two', 'api');
const query = (sql) => { const db = new Database(stateDbPath(home), { readonly: true }); try { return db.prepare(sql).all(); } finally { db.close(); } };

before(() => {
  mkdirSync(join(home, 't'), { recursive: true });
  for (const dir of [repo, twin]) { mkdirSync(join(dir, 'src'), { recursive: true }); execFileSync('git', ['init', '-q'], { cwd: dir }); }
  // One long definition surrounded by tiny neighbours, which plain text ranking prefers.
  const long = `def get_report_dirs():\n${'    value = compute_another_path_segment()\n'.repeat(30)}    return value\n\n`;
  const small = Array.from({ length: 8 }, (_, i) => `def get_thing_${i}():\n    return ${i}\n\n`).join('');
  writeFileSync(join(repo, 'src', 'config.py'), long + small);
  writeFileSync(join(twin, 'src', 'other.py'), 'def other():\n    return 1\n');
});
after(() => { for (const dir of [root, home]) rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); });

test('two repos with the same folder name are both registered under distinct names', () => {
  const out = run(root, ['hook', 'session-start']);
  assert.match(out, /Workspace of 2 repos \(api, api-2\)/);
});

test('searching a full identifier returns its definition first', () => {
  const hits = JSON.parse(run(repo, ['search', 'get_report_dirs', '--limit', '3', '--json'])).data;
  assert.equal(hits[0].startLine, 1, JSON.stringify(hits.map((hit) => hit.startLine)));
});

test('lookups record how long they took', () => {
  assert.ok(query("SELECT ms FROM tool_calls WHERE tool = 'search'").every((row) => row.ms !== null));
});

test('a broad PowerShell search gets the Cairn hint', () => {
  for (const command of ['Select-String -Pattern report -Path src/*.py', 'Get-ChildItem -Recurse | Select-String report']) {
    const out = run(repo, ['hook', 'pre-tool-use'], JSON.stringify({ session_id: command, cwd: repo, tool_name: 'PowerShell', tool_input: { command } }));
    assert.match(out, /cairn context/, command);
  }
});

test('hooks install --tool-hints adds the pre-tool hook, covering PowerShell', () => {
  run(repo, ['hooks', 'install', '--global', '--tool-hints']);
  const settings = join(home, '.claude', 'settings.json');
  assert.ok(existsSync(dirname(settings)));
  assert.equal(JSON.parse(readFileSync(settings, 'utf8')).hooks.PreToolUse[0].matcher, 'Bash|PowerShell|Grep|Glob|Read');
});

test('--regex lists every match, accepts grep-style alternation and narrows with --path', () => {
  for (const pattern of ['def get_thing_[01]\\(', 'get_thing_0\\|get_thing_1']) {
    const out = run(repo, ['search', pattern, '--regex']);
    assert.match(out, /src\/config\.py:\d+ {2}def get_thing_0/, pattern);
    assert.match(out, /def get_thing_1/, pattern);
  }
  assert.doesNotMatch(run(repo, ['search', 'def', '--regex', '--path', 'nowhere']), /config\.py/);
});

test('a truncated exact list still names the files left out', () => {
  writeFileSync(join(repo, 'src', 'zz_last.py'), 'def get_thing_zz():\n    return 9\n');
  const out = run(repo, ['search', 'get_thing', '--exact', '--limit', '2']);
  assert.match(out, /not shown: .*src\/zz_last\.py \(1\)/);
});

test('a result names only symbols that overlap its own lines', () => {
  const hits = JSON.parse(run(repo, ['search', 'get_report_dirs', '--json'])).data;
  assert.deepEqual(hits[0].symbols, ['get_report_dirs']);
});

test('feedback keeps what was returned, can be replayed and resolved, and is listed with automatic signals', () => {
  run(repo, ['search', 'get_report_dirs']);
  run(repo, ['feedback', 'the definition was not the first result', '--kind', 'bad_output', '--query', 'get_report_dirs']);
  run(repo, ['search', 'qqqnothingmatches']);
  const list = run(repo, ['feedback', 'list']);
  assert.match(list, /#1 bad_output .*\n.*get_report_dirs/);
  assert.match(list, /returned: src\/config\.py/);
  assert.match(list, /Returned nothing[\s\S]*qqqnothingmatches/);
  assert.match(run(repo, ['feedback', 'replay', '1']), /src\/config\.py:1-\d+ {2}get_report_dirs/);
  run(repo, ['feedback', 'resolve', '1']);
  assert.doesNotMatch(run(repo, ['feedback', 'list']), /#1 bad_output/);
  assert.match(run(repo, ['feedback', 'list', '--all']), /#1 bad_output .*resolved/);
});

test('a search run after a lookup is reported as a fallback, and the hint offers the equivalent command', () => {
  const asSession = (args) => execFileSync('node', ['--no-warnings', BIN, ...args], { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: 'fb' }, input: '', encoding: 'utf8' });
  asSession(['search', 'report directories']);
  const hint = run(repo, ['hook', 'pre-tool-use'], JSON.stringify({ session_id: 'fb', cwd: repo, tool_name: 'Bash', tool_input: { command: 'grep -rn "get_report\\|get_thing" src' } }));
  assert.match(JSON.parse(hint).hookSpecificOutput.additionalContext, /cairn context search "get_report\|get_thing" --regex/);
  assert.match(run(repo, ['feedback', 'list']), /Searched again after a lookup[\s\S]*report directories .*get_report/);
});
