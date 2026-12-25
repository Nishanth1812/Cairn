// Black-box tests for editing Claude Code's settings.json: a byte-order mark, broken JSON and other people's entries.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { isolatedHome } from './isolatedHome.mjs';

const { home, cli, remove } = isolatedHome('settings');
const settings = join(home, '.claude', 'settings.json');
const read = () => JSON.parse(readFileSync(settings, 'utf8'));
const install = () => cli(['hooks', 'install', '--global']);
const uninstall = () => cli(['hooks', 'uninstall', '--global']);
const doctor = () => cli(['doctor']).stdout;
// Entries that are not Cairn's and have no `hooks` array must come through untouched.
const foreign = [{ matcher: 'Bash' }, { matcher: 'Read', hooks: [] }];

before(() => { assert.equal(cli(['init']).status, 0); mkdirSync(join(home, '.claude'), { recursive: true }); });
after(remove);

test('a settings file with a UTF-8 byte-order mark (PowerShell 5) can be installed into, checked and uninstalled from', () => {
  writeFileSync(settings, '\uFEFF{"model": "opus"}\n');
  const added = install();
  assert.equal(added.status, 0, added.stderr);
  writeFileSync(settings, `\uFEFF${readFileSync(settings, 'utf8')}`);
  assert.match(doctor(), /claude-code hooks: installed\n/);
  const removed = uninstall();
  assert.equal(removed.status, 0, removed.stderr);
  assert.deepEqual(read(), { model: 'opus' });
});

test('install and uninstall leave other entries alone and no empty hooks key behind', () => {
  writeFileSync(settings, JSON.stringify({ hooks: { Stop: foreign } }));
  assert.equal(install().status, 0);
  assert.deepEqual(read().hooks.Stop.slice(0, 2), foreign);
  assert.equal(install().status, 0, 'a second install is fine');
  assert.equal(read().hooks.Stop.length, 3);
  assert.equal(uninstall().status, 0);
  assert.deepEqual(read(), { hooks: { Stop: foreign } });

  writeFileSync(settings, '{}\n');
  assert.equal(install().status, 0);
  assert.equal(uninstall().status, 0);
  assert.deepEqual(read(), {});
});

test('doctor reports settings that are not valid JSON, and a missing file stays healthy', () => {
  writeFileSync(settings, '{"hooks": {');
  const out = doctor();
  assert.match(out, /claude-code hooks: conflict \(.*settings\.json is not valid JSON.*\); fix: /);
  assert.notEqual(install().status, 0, 'install refuses the broken file');
  assert.equal(readFileSync(settings, 'utf8'), '{"hooks": {');
  rmSync(settings);
  assert.match(doctor(), /claude-code hooks: installed \(hooks not installed/);
});
