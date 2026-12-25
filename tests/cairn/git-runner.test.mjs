// Which git program runs. Windows looks in the current folder first, so a repository could ship its own git.exe.
import assert from 'node:assert/strict';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { cliFixture } from './cliFixture.mjs';

const windowsOnly = { skip: process.platform !== 'win32' && 'the current-folder lookup is Windows behaviour' };

test('a git.exe inside the repository is never run', windowsOnly, () => {
  const fx = cliFixture('planted-git', { 'a.js': 'export function plantedGit() { return 1; }\n' });
  try {
    copyFileSync(join(process.env.SystemRoot, 'System32', 'whoami.exe'), join(fx.repo, 'git.exe')); // rejects every git argument
    assert.equal(fx.json(['search', 'plantedGit']).data[0].path, 'a.js');
  } finally { fx.cleanup(); }
});

test('verify still finds a script in the current folder', windowsOnly, () => {
  const fx = cliFixture('local-script', { 'localtool.cmd': '@echo ran-local-tool\r\n' });
  try {
    fx.json(['search', 'localtool']); // registers the repository
    const result = fx.run(['verify', '--', 'localtool']);
    assert.equal(result.code, 0, result.out + result.err);
  } finally { fx.cleanup(); }
});
