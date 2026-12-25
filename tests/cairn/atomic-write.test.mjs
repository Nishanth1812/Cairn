// Black-box tests: files Cairn saves through a temporary file keep being symlinks (dotfile managers), and the config folder is private.
import assert from 'node:assert/strict';
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { isolatedHome } from './isolatedHome.mjs';

/** Creates `dotfiles/<name>` with `content` and a symlink to it at `path`; false when this machine may not create symlinks. */
function linkTo(t, home, path, name, content) {
  const target = join(home, 'dotfiles', name);
  mkdirSync(dirname(target), { recursive: true });
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(target, content);
  try { symlinkSync(target, path, 'file'); }
  catch (error) {
    if (error.code !== 'EPERM') throw error;
    t.skip('creating symlinks needs privileges on this machine');
    return false;
  }
  return target;
}
const isLink = (path) => lstatSync(path).isSymbolicLink();

test('setup, hook changes, uninstall and config saves write through symlinks instead of replacing them', (t) => {
  const { home, cli, configDir, remove } = isolatedHome('atomic');
  try {
    mkdirSync(join(home, '.codex'), { recursive: true });
    const files = {
      claude: join(home, '.claude', 'CLAUDE.md'), settings: join(home, '.claude', 'settings.json'),
      agents: join(home, '.codex', 'AGENTS.md'), config: join(configDir, 'config.json'),
    };
    const targets = {};
    for (const [key, content] of Object.entries({ claude: '# mine\n', settings: '{}\n', agents: '# mine\n', config: '{"autoOnboard": false}\n' })) {
      targets[key] = linkTo(t, home, files[key], key, content);
      if (!targets[key]) return;
    }
    const expectLinks = (step) => { for (const [key, path] of Object.entries(files)) assert.ok(isLink(path), `${step}: ${key} is still a symlink`); };

    const setup = cli(['setup', '--harness', 'claude-code,codex', '--hooks']);
    assert.equal(setup.status, 0, setup.stderr);
    expectLinks('setup');
    assert.match(readFileSync(targets.claude, 'utf8'), /BEGIN WEFT MANAGED BLOCK/);
    assert.match(readFileSync(targets.agents, 'utf8'), /BEGIN WEFT MANAGED BLOCK/);
    assert.match(readFileSync(targets.settings, 'utf8'), /# weft-hook/);
    assert.equal(JSON.parse(readFileSync(targets.config, 'utf8')).autoOnboard, true);

    const uninstall = cli(['setup', '--harness', 'claude-code,codex', '--uninstall']);
    assert.equal(uninstall.status, 0, uninstall.stderr);
    expectLinks('uninstall');
    assert.doesNotMatch(readFileSync(targets.claude, 'utf8'), /WEFT MANAGED BLOCK/);
    assert.doesNotMatch(readFileSync(targets.settings, 'utf8'), /# weft-hook/);
    for (const dir of new Set(Object.values(files).map(dirname))) assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.tmp')), [], 'no temporary file left behind');
  } finally { remove(); }
});

test('the DevPulse goals file is written through a symlink too', (t) => {
  const { home, cli, configDir, remove } = isolatedHome('atomic-devpulse');
  try {
    assert.equal(cli(['init']).status, 0);
    const link = join(configDir, 'instructions', 'intent.devpulse.md');
    const target = linkTo(t, home, link, 'intent', 'old goals\n');
    if (!target) return;
    const source = join(home, 'devpulse');
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, 'goals.md'), 'new goals\n');
    writeFileSync(join(source, 'config.toml'), '');
    const result = cli(['migrate', 'devpulse', '--source', source, '--json']);
    assert.ok(result.status === 0 || result.status === 4, result.stderr);
    assert.ok(isLink(link));
    assert.equal(readFileSync(target, 'utf8'), 'new goals\n');
  } finally { remove(); }
});

test('a missing file is still created, and saving creates a config folder only its owner can read', (t) => {
  const { home, cli, configDir, remove } = isolatedHome('atomic-new');
  try {
    const result = cli(['auto', 'off']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')).autoOnboard, false);
    assert.equal(lstatSync(join(configDir, 'config.json')).isSymbolicLink(), false);
    if (process.platform === 'win32') t.diagnostic('folder modes are not enforced on Windows');
    else assert.equal(statSync(configDir).mode & 0o777, 0o700);
    const setup = cli(['setup', '--harness', 'claude-code']);
    assert.equal(setup.status, 0, setup.stderr);
    assert.match(readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf8'), /BEGIN WEFT MANAGED BLOCK/);
  } finally { remove(); }
});

test('a file only its owner can read stays private when it is saved', { skip: process.platform === 'win32' && 'file modes are not enforced on Windows' }, () => {
  const { home, cli, remove } = isolatedHome('atomic-mode');
  try {
    const settings = join(home, '.claude', 'settings.json');
    mkdirSync(dirname(settings));
    writeFileSync(settings, '{}');
    chmodSync(settings, 0o600);
    assert.equal(cli(['setup', '--harness', 'claude-code', '--hooks']).status, 0);
    assert.match(readFileSync(settings, 'utf8'), /# weft-hook/);
    assert.equal(statSync(settings).mode & 0o777, 0o600);
  } finally { remove(); }
});
