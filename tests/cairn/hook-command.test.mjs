// Black-box test: the hook command quotes Cairn's own path so a POSIX shell (which runs hooks) takes it literally.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { isolatedHome } from './isolatedHome.mjs';

const { home, env, remove } = isolatedHome('command');
after(remove);

// A copy of the build under an awkward folder name: `$x` would expand and a backtick would run a command.
const awkward = join(home, 'a $x `echo no` dir', 'dist');
cpSync('dist', awkward, { recursive: true });
const run = (args) => spawnSync(process.execPath, ['--no-warnings', join(awkward, 'context.js'), ...args], { cwd: home, env, encoding: 'utf8' });
const settings = () => JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'));

test('both installers write a command the shell reads literally, and doctor reads it back', (t) => {
  assert.equal(run(['init']).status, 0);
  mkdirSync(join(home, '.claude'), { recursive: true });
  for (const args of [['setup', '--harness', 'claude-code', '--hooks'], ['hooks', 'install', '--global']]) {
    rmSync(join(home, '.claude', 'settings.json'), { force: true });
    const installed = run(args);
    assert.equal(installed.status, 0, installed.stderr);
    const { command } = settings().hooks.Stop[0].hooks[0];
    assert.match(command, /^node ".*\\\$x \\`echo no\\` dir\/dist\/context\.js" hook stop # weft-hook$/);
    assert.match(run(['doctor']).stdout, /claude-code hooks: installed\n/);
    // The shell hands node exactly the path on disk.
    const shell = spawnSync('sh', ['-c', `${command.replace(/^node /, 'printf %s ').replace(/ hook stop # weft-hook$/, '')}`], { encoding: 'utf8' });
    if (shell.error?.code === 'ENOENT') { t.diagnostic('no POSIX shell here to run the command'); continue; }
    assert.equal(shell.stdout.replace(/\\/g, '/').toLowerCase().endsWith('a $x `echo no` dir/dist/context.js'), true, shell.stdout);
  }
});

test('doctor still reports a command whose script is gone as stale', () => {
  const { command } = settings().hooks.Stop[0].hooks[0];
  rmSync(awkward, { recursive: true, force: true });
  const out = spawnSync(process.execPath, ['--no-warnings', 'dist/context.js', 'doctor'], { env, encoding: 'utf8' }).stdout;
  assert.match(command, /context\.js/);
  assert.match(out, /claude-code hooks: stale \(stale command path\)/);
});
