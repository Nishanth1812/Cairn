import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { basename, extname, join, posix } from 'node:path';

interface PackageJson { scripts?: Record<string, string>; devDependencies?: Record<string, string>; dependencies?: Record<string, string> }

// Directories that never hold a project's own tests, and that would make a walk slow.
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', 'build', 'coverage', 'vendor', 'target', 'out', '__pycache__']);
// Directories whose contents are tests wherever they sit in the tree.
const TEST_ROOTS = new Set(['tests', 'test', '__tests__', 'spec', 'specs']);
const JS_EXTENSIONS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts']);
const MAX_WALK_DEPTH = 12;

interface RepoFile { path: string; directory: string; name: string; inTestRoot: boolean }

async function walk(repoRoot: string): Promise<RepoFile[]> {
  const files: RepoFile[] = [];
  const visit = async (relative: string, depth: number, inTestRoot: boolean): Promise<void> => {
    if (depth > MAX_WALK_DEPTH) return;
    const entries = await readdir(join(repoRoot, relative), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const child = relative ? posix.join(relative, entry.name) : entry.name;
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || SKIPPED_DIRECTORIES.has(entry.name)) continue;
        await visit(child, depth + 1, inTestRoot || TEST_ROOTS.has(entry.name));
      } else if (entry.isFile()) {
        files.push({ path: child, directory: relative, name: entry.name, inTestRoot });
      }
    }
  };
  await visit('', 0, false);
  return files;
}

const isTestName = (name: string) => /\.(test|spec)\.[^.]+$/.test(name) || /^test_.*\.py$/.test(name) || /_test\.(py|go)$/.test(name);

/** Test file names that would cover `file`, by language convention. */
function testNamesFor(file: string): string[] {
  const ext = extname(file), stem = basename(file, ext);
  if (JS_EXTENSIONS.has(ext)) return [`${stem}.test${ext}`, `${stem}.spec${ext}`];
  if (ext === '.py') return [`test_${stem}.py`, `${stem}_test.py`];
  if (ext === '.go') return [`${stem}_test.go`];
  return [];
}

const quoteIfNeeded = (path: string) => (/\s/.test(path) ? `"${path}"` : path);

/** Test files that cover the changed files, plus changed test files themselves. */
function matchTests(changedFiles: string[], files: RepoFile[]): { javascript: string[]; python: string[]; go: string[] } {
  const result = { javascript: new Set<string>(), python: new Set<string>(), go: new Set<string>() };
  for (const changed of changedFiles) {
    const normalized = changed.replace(/\\/g, '/');
    const ext = extname(normalized);
    const bucket = JS_EXTENSIONS.has(ext) ? result.javascript : ext === '.py' ? result.python : ext === '.go' ? result.go : undefined;
    if (!bucket) continue;
    if (isTestName(basename(normalized))) { bucket.add(normalized); continue; }
    const names = new Set(testNamesFor(normalized));
    const directory = posix.dirname(normalized) === '.' ? '' : posix.dirname(normalized);
    for (const file of files) {
      if (!names.has(file.name)) continue;
      // Go tests live in the package directory; other languages may keep tests in a test tree anywhere.
      const colocated = file.directory === directory;
      if (ext === '.go' ? colocated : colocated || file.inTestRoot) bucket.add(file.path);
    }
  }
  return { javascript: [...result.javascript].sort(), python: [...result.python].sort(), go: [...result.go].sort() };
}

async function readPackageJson(path: string): Promise<PackageJson | undefined> {
  if (!existsSync(path)) return undefined;
  try { return JSON.parse(await readFile(path, 'utf8')) as PackageJson; }
  catch { return undefined; }
}

export async function suggestChecks(repoRoot: string, changedFiles: string[]): Promise<string[]> {
  const packagePath = join(repoRoot, 'package.json');
  const pkg = await readPackageJson(packagePath);
  const scripts = pkg?.scripts ?? {};
  const commands = Object.keys(scripts).filter((name) => ['test', 'lint', 'build', 'typecheck'].includes(name)).map((name) => `npm run ${name}`);
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  const jsRunner = deps.vitest ? 'vitest' : deps.jest || /vitest|jest/.test(scripts.test ?? '') ? 'jest' : undefined;
  const wantsJavaScript = jsRunner !== undefined && changedFiles.some((file) => JS_EXTENSIONS.has(extname(file)));
  const wantsOther = changedFiles.some((file) => ['.py', '.go'].includes(extname(file)));
  if (!wantsJavaScript && !wantsOther) return commands;

  const matches = matchTests(changedFiles, await walk(repoRoot));
  const suggested: string[] = [];
  // Without a JS test runner in the package, JS test files are not suggested (node:test layouts vary too much).
  if (jsRunner && matches.javascript.length) {
    // vitest takes `run <files>`; jest takes the files directly.
    suggested.push(`npx ${jsRunner}${jsRunner === 'vitest' ? ' run' : ''} ${matches.javascript.map(quoteIfNeeded).join(' ')}`);
  }
  if (matches.python.length) suggested.push(`python -m pytest ${matches.python.map(quoteIfNeeded).join(' ')}`);
  if (matches.go.length) {
    const packages = [...new Set(matches.go.map((file) => { const directory = posix.dirname(file); return directory === '.' ? '.' : `./${directory}`; }))].sort();
    suggested.push(`go test ${packages.map(quoteIfNeeded).join(' ')}`);
  }
  return [...suggested, ...commands];
}
