// Black-box tests for reading a hook's payload: a busy machine must not lose it, and no stdin must not hang the hook.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { BIN, isolatedHome } from './isolatedHome.mjs';

const { home, env, cli, remove } = isolatedHome('stdin');
const repo = join(home, 'repo');
const payload = () => JSON.stringify({ cwd: repo, prompt: 'where is computeInvoiceTotal defined?' });

before(() => {
  mkdirSync(join(repo, '.git'), { recursive: true });
  writeFileSync(join(repo, 'billing.js'), 'export function computeInvoiceTotal() {\n  return 1;\n}\n');
  assert.equal(cli(['init']).status, 0);
  assert.equal(cli(['search', 'computeInvoiceTotal'], { cwd: repo }).status, 0);
});
after(remove);

/** Runs the prompt hook with stdin under the test's control; `feed` gets the pipe. */
function hook(feed) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ['--no-warnings', BIN, 'hook', 'user-prompt-submit'], { cwd: repo, env });
    let out = '';
    const started = Date.now();
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stdin.on('error', () => {}); // the hook may be gone before a late write
    // Far above the hook's two-second total; only a hang gets here.
    const hung = setTimeout(() => { child.kill(); fail(new Error('the hook did not exit')); }, 20_000);
    child.on('close', (status) => { clearTimeout(hung); done({ status, out, ms: Date.now() - started }); });
    feed(child.stdin);
  });
}

test('a payload that arrives late, as on a busy machine, is still used', async () => {
  const { status, out } = await hook((stdin) => setTimeout(() => stdin.end(payload()), 700));
  assert.equal(status, 0);
  assert.match(out, /billing\.js:1/);
});

test('a complete payload is used at once even when stdin stays open, in one piece or several', async () => {
  const whole = await hook((stdin) => stdin.write(payload()));
  assert.match(whole.out, /billing\.js:1/);
  const split = await hook((stdin) => { const text = payload(); stdin.write(text.slice(0, 20)); setTimeout(() => stdin.write(text.slice(20)), 300); });
  assert.match(split.out, /billing\.js:1/);
});

test('closed, empty and silent stdin all return without output', async () => {
  for (const feed of [(stdin) => stdin.end(), () => {}, (stdin) => stdin.write('{"prompt": "cut off')]) {
    const { status, out } = await hook(feed);
    assert.equal(status, 0);
    assert.equal(out, '');
  }
});
