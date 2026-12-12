// Black-box tests for the doctor's hook advice: no hooks is a healthy opt-in install; a partial install gets a fix that keeps its hooks.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';

const BIN = resolve('dist/context.js');
const home = mkdtempSync(join(tmpdir(), 'cairn-home-'));
const env = { ...process.env, CLAUDE_CODE_SESSION_ID: undefined, HOME: home, USERPROFILE: home, APPDATA: join(home, 'r'), LOCALAPPDATA: join(home, 'l'), XDG_CONFIG_HOME: join(home, 'c'), XDG_STATE_HOME: join(home, 's'), XDG_CACHE_HOME: join(home, 'k') };
const cli = (args) => spawnSync('node', ['--no-warnings', BIN, ...args], { env, encoding: 'utf8' });
const settings = () => join(home, '.claude', 'settings.json');
const hookLine = (event) => ({ hooks: [{ type: 'command', command: `node "${BIN}" hook ${event} # weft-hook` }] });

before(() => { cli(['init']); mkdirSync(join(home, '.claude'), { recursive: true }); });
after(() => { rmSync(home, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); });

test('no hooks is a healthy opt-in install and the detail says how to add them', () => {
  const out = cli(['doctor']).stdout;
  assert.match(out, /claude-code hooks: installed \(hooks not installed \(opt-in: add --hooks\)\)/);
  assert.doesNotMatch(out, /claude-code hooks: (missing|stale)/);
});

test('a partly installed hook set is fixed by a command that keeps the hooks', () => {
  writeFileSync(settings(), JSON.stringify({ hooks: { Stop: [hookLine('stop')] } }));
  const out = cli(['doctor']).stdout;
  assert.match(out, /claude-code hooks: missing \(hooks partially installed.*fix: cairn context setup --harness claude-code --hooks/);
  const fixed = cli(['setup', '--harness', 'claude-code', '--hooks']);
  assert.equal(fixed.status, 0, fixed.stderr);
  const installed = JSON.parse(readFileSync(settings(), 'utf8')).hooks;
  for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop', 'PreCompact']) assert.ok(installed[event], `${event} hook kept`);
  assert.match(cli(['doctor']).stdout, /claude-code hooks: installed/);
});

test('the advice keeps the pre-tool hints when they were installed', () => {
  writeFileSync(settings(), JSON.stringify({ hooks: { Stop: [hookLine('stop')], PreToolUse: [{ matcher: 'Read', ...hookLine('pre-tool-use') }] } }));
  const out = cli(['doctor']).stdout;
  assert.match(out, /fix: cairn context setup --harness claude-code --hooks --tool-hints/);
});
