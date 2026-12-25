// Black-box tests: damaged managed-block markers never cost the user text. Sync and uninstall refuse, check and doctor report.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { isolatedHome } from './isolatedHome.mjs';

const BEGIN = '<!-- BEGIN WEFT MANAGED BLOCK -->';
const END = '<!-- END WEFT MANAGED BLOCK -->';
const { home, cli, remove } = isolatedHome('markers');
const claude = join(home, '.claude', 'CLAUDE.md');
const repo = join(home, 'repo');
const damaged = {
  'a second BEGIN before the END': `${BEGIN}\nold\nmy own notes\n${BEGIN}\nnew\n${END}\n`,
  'two complete blocks': `${BEGIN}\nold\n${END}\nmy own notes\n${BEGIN}\nold\n${END}\n`,
  'a lone BEGIN': `my own notes\n${BEGIN}\nmore notes\n`,
  'a lone END': `my own notes\n${END}\n`,
  'END before BEGIN': `${END}\nmy own notes\n${BEGIN}\n`,
};

before(() => {
  assert.equal(cli(['init']).status, 0);
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo });
});
after(remove);

for (const [name, content] of Object.entries(damaged)) {
  test(`${name}: setup, uninstall and sync refuse and leave the file as it was`, () => {
    writeFileSync(claude, content);
    writeFileSync(join(repo, 'CLAUDE.md'), content);
    for (const args of [['setup', '--harness', 'claude-code'], ['setup', '--harness', 'claude-code', '--uninstall']]) {
      const result = cli(args);
      assert.notEqual(result.status, 0, args.join(' '));
      assert.match(result.stderr, /Damaged managed block markers in .*CLAUDE\.md.*Keep exactly one/s);
      assert.equal(readFileSync(claude, 'utf8'), content);
    }
    const sync = cli(['instructions', 'sync'], { cwd: repo });
    assert.notEqual(sync.status, 0);
    assert.equal(readFileSync(join(repo, 'CLAUDE.md'), 'utf8'), content);
  });

  test(`${name}: check and doctor report damaged markers without failing`, () => {
    writeFileSync(claude, content);
    writeFileSync(join(repo, 'CLAUDE.md'), content);
    const check = cli(['instructions', 'check', '--json'], { cwd: repo });
    assert.equal(check.status, 4, check.stderr);
    const [first] = JSON.parse(check.stdout).data;
    assert.equal(first.matches, false);
    assert.match(first.diff, /Damaged managed block markers/);
    const doctor = cli(['doctor']);
    assert.equal(doctor.status, 0, doctor.stderr);
    assert.match(doctor.stdout, /claude-code instructions: conflict \(Damaged managed block markers in .*; fix: keep one BEGIN and one END marker/);
  });
}

test('one block is replaced and removed with the text around it kept; no markers means append and nothing to remove', () => {
  writeFileSync(claude, `before\n${BEGIN}\nold\n${END}\nafter\n`);
  assert.equal(cli(['setup', '--harness', 'claude-code']).status, 0);
  assert.match(readFileSync(claude, 'utf8'), /^before\n<!-- BEGIN[^]*<!-- END WEFT MANAGED BLOCK -->\nafter\n$/);
  assert.equal(cli(['setup', '--harness', 'claude-code', '--uninstall']).status, 0);
  assert.equal(readFileSync(claude, 'utf8'), 'before\n\nafter\n');
  assert.equal(cli(['setup', '--harness', 'claude-code', '--uninstall']).status, 0);
  assert.equal(readFileSync(claude, 'utf8'), 'before\n\nafter\n');
});

test('a damaged file stops setup before any other file is changed', () => {
  const settings = join(home, '.claude', 'settings.json'), before = existsSync(settings) ? readFileSync(settings, 'utf8') : undefined;
  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(claude, 'clean\n');
  writeFileSync(join(home, '.codex', 'AGENTS.md'), damaged['a lone BEGIN']);
  assert.notEqual(cli(['setup', '--harness', 'claude-code,codex', '--hooks']).status, 0);
  assert.equal(readFileSync(claude, 'utf8'), 'clean\n');
  assert.equal(existsSync(settings) ? readFileSync(settings, 'utf8') : undefined, before);
});
