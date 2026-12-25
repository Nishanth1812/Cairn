// Black-box tests for what the session-start and prompt hooks put into the agent's context.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { isolatedHome } from './isolatedHome.mjs';

const { home, cli, remove } = isolatedHome('context');
before(() => { assert.equal(cli(['init']).status, 0); });
after(remove);

const json = (args, cwd) => {
  const result = cli([...args, '--json'], { cwd });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).data;
};
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
function repository(name, files) {
  const dir = join(home, name);
  mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'start');
  return dir;
}
const sessionStart = (cwd) => {
  const result = cli(['hook', 'session-start'], { cwd, input: '{}' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
};
/** Registers the repo, opens a task and checkpoints it from the CLI, so the hook has a fingerprint to compare with. */
function checkpoint(dir, title = 'fix the totals', name) {
  const repo = json(['repos', 'register', dir, ...(name ? ['--name', name] : [])]);
  const task = json(['task', 'start', title, repo.id]);
  json(['task', 'checkpoint', task.id]);
  return task;
}

test('a file that is staged and then changed again keeps a fresh checkpoint fresh and counts once', () => {
  const dir = repository('twice', { 'a.js': 'one\n' });
  writeFileSync(join(dir, 'a.js'), 'two\n');
  git(dir, 'add', 'a.js');
  writeFileSync(join(dir, 'a.js'), 'three\n');
  checkpoint(dir);
  const out = sessionStart(dir);
  assert.match(out, /dirty: 1 files/);
  assert.match(out, /Resume: fix the totals/);
  assert.doesNotMatch(out, /\(stale\)/);
  writeFileSync(join(dir, 'b.js'), 'new\n');
  assert.match(sessionStart(dir), /dirty: 2 files[^]*\(stale\)/, 'a real change still makes it stale');
});

test('a renamed then edited file and a merge conflict give the same state as the CLI', () => {
  const renamed = repository('renamed', { 'old.js': 'const a = 1;\nconst b = 2;\nconst c = 3;\n' });
  git(renamed, 'mv', 'old.js', 'new.js');
  writeFileSync(join(renamed, 'new.js'), 'const a = 1;\nconst b = 2;\nconst c = 4;\n');
  checkpoint(renamed);
  assert.match(sessionStart(renamed), /dirty: 1 files/);
  assert.doesNotMatch(sessionStart(renamed), /\(stale\)/);

  const conflicted = repository('conflicted', { 'a.js': 'base\n' });
  git(conflicted, 'checkout', '-q', '-b', 'other');
  writeFileSync(join(conflicted, 'a.js'), 'theirs\n');
  git(conflicted, 'commit', '-q', '-am', 'theirs');
  git(conflicted, 'checkout', '-q', 'main');
  writeFileSync(join(conflicted, 'a.js'), 'ours\n');
  git(conflicted, 'commit', '-q', '-am', 'ours');
  assert.notEqual(spawnSync('git', ['merge', 'other'], { cwd: conflicted }).status, 0);
  checkpoint(conflicted);
  assert.match(sessionStart(conflicted), /dirty: 1 files/);
  assert.doesNotMatch(sessionStart(conflicted), /\(stale\)/);
});
