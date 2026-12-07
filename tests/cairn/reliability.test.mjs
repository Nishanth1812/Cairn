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
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cairn-rel-')));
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
