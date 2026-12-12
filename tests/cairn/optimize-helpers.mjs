// Shared helpers for the optimize tests. Not a test file (the runner globs *.test.mjs only).
// Compiles source modules into a build directory inside the repo, so they resolve the repo's
// node_modules, and returns that directory. Fixtures written by tests are always synthetic.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));

// Compiles the given repo-relative .ts entries (with their imports) into a fresh build directory.
// The caller removes it with rmSync(dir, { recursive: true, force: true }).
export function compileOptimizeModules(entries) {
  const buildDir = mkdtempSync(join(repoRoot, '.cairn-optimize-build-'));
  const compiled = spawnSync(process.execPath, [
    join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc'), '--ignoreConfig',
    ...entries.map((entry) => join(repoRoot, entry)), '--outDir', buildDir,
    '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2022',
    '--esModuleInterop', '--skipLibCheck', '--noCheck', '--declaration', 'false', '--sourceMap', 'false',
  ], { cwd: repoRoot, encoding: 'utf8' });
  assert.equal(compiled.status, 0, `tsc failed:\n${compiled.stdout}\n${compiled.stderr}`);
  return buildDir;
}

export const importBuilt = (buildDir, relative) => import(pathToFileURL(join(buildDir, relative)).href);

// Writes a synthetic file into a fresh temp directory and returns its path plus a cleanup function.
export function writeTempFile(name, content) {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-optimize-fixture-'));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, content, 'utf8');
  return { path, dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
