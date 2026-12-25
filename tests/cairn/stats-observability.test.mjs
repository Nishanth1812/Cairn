// Black-box test of the stats observability block: a zero must be distinguishable from "nothing was measured".
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';

const BIN = resolve('dist/context.js');
const base = resolve('.test-tmp'); // inside the checkout: the system temp dir is a protected path for auto-onboarding
mkdirSync(base, { recursive: true });
const repo = mkdtempSync(join(base, 'observability-repo-'));
const home = mkdtempSync(join(tmpdir(), 'cairn-home-'));
const env = { ...process.env, CLAUDE_CODE_SESSION_ID: undefined, HOME: home, USERPROFILE: home, APPDATA: join(home, 'r'), LOCALAPPDATA: join(home, 'l'), XDG_CONFIG_HOME: join(home, 'c'), XDG_STATE_HOME: join(home, 's'), XDG_CACHE_HOME: join(home, 'k') };
const inSession = { ...env, CLAUDE_CODE_SESSION_ID: 'observed' };
const cli = (args, extra = env) => JSON.parse(spawnSync('node', ['--no-warnings', BIN, ...args, '--json'], { cwd: repo, env: extra, encoding: 'utf8' }).stdout).data;
const sweep = () => spawnSync('node', ['--no-warnings', BIN, 'hook', 'pre-tool-use'], { cwd: repo, env, encoding: 'utf8', input: JSON.stringify({ session_id: 'observed', cwd: repo, tool_name: 'Grep', tool_input: { pattern: 'computeInvoiceTotal' } }) });

before(() => {
  mkdirSync(join(repo, '.git'));
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src', 'billing.js'), 'export function computeInvoiceTotal(items) {\n  return items.length;\n}\n');
});
after(() => { for (const dir of [repo, home]) rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); });

test('a fresh state reports nothing observed rather than zeros', () => {
  cli(['init'], env);
  const { observability } = cli(['stats']);
  assert.deepEqual(observability, { lookups: 'none', nativeSweeps: 'not-observed', fallbackPercent: 'not-measured', followThroughPercent: 'not-measured' });
});

test('lookups without any sweep hook give a fallback value that is not measured', () => {
  spawnSync('node', ['--no-warnings', BIN, 'search', 'computeInvoiceTotal'], { cwd: repo, env: inSession, encoding: 'utf8' });
  const { quality, observability } = cli(['stats'], inSession);
  assert.equal(quality.fallbackPercent, 0, 'value stays a number for compatibility');
  assert.equal(observability.lookups, 'observed');
  assert.equal(observability.nativeSweeps, 'not-observed');
  assert.equal(observability.fallbackPercent, 'not-measured', 'consumers can tell this zero is "no data"');
});

test('once a sweep is observed after a lookup, the fallback value is measured', () => {
  assert.equal(sweep().status, 0);
  const { quality, observability } = cli(['stats'], inSession);
  assert.equal(observability.nativeSweeps, 'observed');
  assert.equal(observability.fallbackPercent, 'measured');
  assert.equal(typeof quality.fallbackPercent, 'number');
});

test('subagent reads and sweeps under the parent session key count toward follow-through and fallback', () => {
  const subSession = { ...env, CLAUDE_CODE_SESSION_ID: 'subparent' };
  spawnSync('node', ['--no-warnings', BIN, 'search', 'computeInvoiceTotal'], { cwd: repo, env: subSession, encoding: 'utf8' });
  const subRead = spawnSync('node', ['--no-warnings', BIN, 'hook', 'pre-tool-use'], {
    cwd: repo,
    env,
    encoding: 'utf8',
    input: JSON.stringify({ session_id: 'subparent', agent_id: 'agent-7', cwd: repo, tool_name: 'Read', tool_input: { file_path: join(repo, 'src', 'billing.js'), offset: 1, limit: 10 } }),
  });
  assert.equal(subRead.status, 0);
  const subSweep = spawnSync('node', ['--no-warnings', BIN, 'hook', 'pre-tool-use'], {
    cwd: repo,
    env,
    encoding: 'utf8',
    input: JSON.stringify({ session_id: 'subparent', agent_id: 'agent-7', cwd: repo, tool_name: 'Grep', tool_input: { pattern: 'computeInvoiceTotal' } }),
  });
  assert.equal(subSweep.status, 0);
  const { quality } = cli(['stats'], subSession);
  assert.ok(quality.followThroughPercent > 0, `expected subagent Read to count as follow-through, got ${quality.followThroughPercent}`);
  assert.ok(quality.fallbackPercent > 0, `expected subagent Grep to count as fallback, got ${quality.fallbackPercent}`);
});

test('without Read events the printed numbers say what is missing instead of showing 0%', () => {
  const state = mkdtempSync(join(tmpdir(), 'cairn-state-'));
  const only = { ...inSession, WEFT_STATE_DIR: state, CLAUDE_CODE_SESSION_ID: 'bare' };
  const text = () => spawnSync('node', ['--no-warnings', BIN, 'stats'], { cwd: repo, env: only, encoding: 'utf8' }).stdout;
  const hook = (tool_name, tool_input) => spawnSync('node', ['--no-warnings', BIN, 'hook', 'pre-tool-use'], { cwd: repo, env: only, encoding: 'utf8', input: JSON.stringify({ session_id: 'bare', cwd: repo, tool_name, tool_input }) });
  try {
    cli(['init'], only);
    cli(['search', 'computeInvoiceTotal'], only); // a lookup that returned files
    assert.match(text(), /Read a returned file after a lookup: n\/a \(needs --tool-hints\)/);
    assert.match(text(), /Fell back to a sweep after a lookup: n\/a \(needs --tool-hints\)/);
    assert.equal(cli(['stats'], only).observability.followThroughPercent, 'not-measured');

    hook('Read', { file_path: join(repo, 'src', 'billing.js'), offset: 1, limit: 2 });
    assert.match(text(), /Read a returned file after a lookup: 100%/);
    assert.match(text(), /Fell back to a sweep after a lookup: n\/a \(needs --tool-hints\)/, 'no sweep observed yet');
    assert.equal(cli(['stats'], only).observability.followThroughPercent, 'measured');

    hook('Grep', { pattern: 'computeInvoiceTotal' });
    assert.match(text(), /Fell back to a sweep after a lookup: 100%/);
  } finally { rmSync(state, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); }
});
