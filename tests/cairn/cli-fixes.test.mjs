// Black-box regression tests for CLI fixes: both --refs forms, the tracked-file limit on every search path, onboard's
// --harness, repo name clashes and case, trailing repo words, the regex guard, the version, documented syntax, and dist swaps.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { once } from 'node:events';
import { after, before, test } from 'node:test';

const BIN = resolve('dist/context.js');
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cairn-fix-')));
const home = mkdtempSync(join(tmpdir(), 'cairn-fix-home-'));
const env = { ...process.env, CLAUDE_CODE_SESSION_ID: undefined, TEMP: join(home, 't'), TMP: join(home, 't'), TMPDIR: join(home, 't'), HOME: home, USERPROFILE: home, APPDATA: join(home, 'r'), LOCALAPPDATA: join(home, 'l'), XDG_CONFIG_HOME: join(home, 'c'), XDG_STATE_HOME: join(home, 's'), XDG_CACHE_HOME: join(home, 'k') };
const configFile = process.platform === 'win32'
  ? join(home, 'r', 'weft', 'config.json')
  : process.platform === 'darwin'
    ? join(home, 'Library', 'Application Support', 'weft', 'config.json')
    : join(home, 'c', 'weft', 'config.json');
const cli = (cwd, args) => spawnSync('node', ['--no-warnings', BIN, ...args], { cwd, env, encoding: 'utf8' });
// `--json` output is one object on stdout whatever the exit code, so failures can be inspected too.
const json = (cwd, args) => { const out = cli(cwd, [...args, '--json']); return { status: out.status, stderr: out.stderr, body: JSON.parse(out.stdout) }; };
const initRepo = (dir) => { mkdirSync(dir, { recursive: true }); execFileSync('git', ['init', '-q'], { cwd: dir }); };

const app = join(root, 'app'), login = join(root, 'login'), big = join(root, 'big'), rx = join(root, 'rx');
const codexOnly = join(root, 'onb-codex'), both = join(root, 'onb-both');
const payA = join(root, 'pay-a', 'pay'), payB = join(root, 'pay-b', 'pay'), payC = join(root, 'pay-c', 'other');
const ledgerA = join(root, 'ledger-a'), ledgerB = join(root, 'ledger-b');

before(() => {
  mkdirSync(join(home, 't'), { recursive: true });
  for (const dir of [app, login, big, rx, codexOnly, both, payA, payB, payC, ledgerA, ledgerB]) initRepo(dir);
  mkdirSync(join(app, 'src'), { recursive: true });
  writeFileSync(join(app, 'src', 'billing.ts'), 'export function computeInvoiceTotal() {\n  return 1;\n}\n');
  writeFileSync(join(app, 'src', 'use.ts'), "import { computeInvoiceTotal } from './billing';\n\nexport const total = computeInvoiceTotal();\n");
  mkdirSync(join(login, 'src'), { recursive: true });
  writeFileSync(join(login, 'src', 'session.ts'), 'export function userLogin() {\n  return true;\n}\n');
  // Five tracked files: over a maxTrackedFiles of 3.
  mkdirSync(join(big, 'src'), { recursive: true });
  for (let i = 0; i < 5; i++) writeFileSync(join(big, 'src', `m${i}.ts`), `export const value${i} = ${i};\n`);
  // The file limit counts tracked files (git ls-files), so the files must be added to the index.
  execFileSync('git', ['add', '-A'], { cwd: big });
  mkdirSync(join(rx, 'src'), { recursive: true });
  writeFileSync(join(rx, 'src', 'long.txt'), `${'a'.repeat(5000)}!\n${'a'.repeat(5000)}b\n`);
});
after(() => { for (const dir of [root, home]) rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); });

test('--refs takes its symbol inline or from the query words, and both forms return the same sites', () => {
  assert.equal(cli(app, ['repos', 'register', app]).status, 0);
  const inline = json(app, ['search', '--refs', 'computeInvoiceTotal']);
  const words = json(app, ['search', 'computeInvoiceTotal', '--refs']);
  const withLimit = json(app, ['search', 'computeInvoiceTotal', '--refs', '--limit', '5']);
  assert.equal(inline.status, 0, inline.stderr);
  assert.equal(words.status, 0, words.stderr);
  assert.equal(withLimit.status, 0, withLimit.stderr);
  assert.ok(inline.body.data.some((hit) => hit.path === 'src/use.ts'), JSON.stringify(inline.body.data));
  assert.deepEqual(words.body.data, inline.body.data);
  assert.deepEqual(withLimit.body.data, inline.body.data.slice(0, 5));
});

test('--refs without a symbol, or with two words, is a usage error that names both forms', () => {
  const bare = cli(app, ['search', '--refs']);
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /--refs <symbol>/);
  assert.equal(cli(app, ['search', 'computeInvoiceTotal', 'userLogin', '--refs']).status, 2);
  assert.equal(cli(app, ['context', 'computeInvoiceTotal', '--refs']).status, 2);
});

test('the file limit is applied before any indexing, so an over-limit search fails at once with the reason', () => {
  mkdirSync(dirname(configFile), { recursive: true });
  writeFileSync(configFile, JSON.stringify({ version: 1, repositories: [], autoOnboard: true, maxTrackedFiles: 3 }));
  assert.equal(cli(big, ['repos', 'register', big]).status, 0);
  const started = Date.now();
  const out = json(big, ['search', 'value1']);
  const elapsed = Date.now() - started;
  assert.equal(out.status, 3, JSON.stringify(out.body));
  assert.match(out.body.errors[0], /Index skipped: repository has more than 3 tracked files/);
  assert.match(out.body.errors[0], /Raise maxTrackedFiles in .*config\.json and retry/);
  assert.doesNotMatch(JSON.stringify(out.body), /in the background/);
  assert.ok(elapsed < 9000, `took ${elapsed}ms; the old path waited the full 10s index budget`);
  rmSync(configFile, { force: true });
});

test('onboard honours --harness: codex writes AGENTS.md only, and the path is not mistaken for the harness', () => {
  const out = json(root, ['onboard', '--harness', 'codex', codexOnly]);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.body.data.registered.name, 'onb-codex');
  assert.equal(existsSync(join(codexOnly, 'AGENTS.md')), true);
  assert.equal(existsSync(join(codexOnly, 'CLAUDE.md')), false);
  assert.equal(out.body.data.instructions.length, 1);
});

test('onboard without --harness still writes both instruction files', () => {
  const out = json(root, ['onboard', both]);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(existsSync(join(both, 'AGENTS.md')), true);
  assert.equal(existsSync(join(both, 'CLAUDE.md')), true);
});

test('onboard rejects an unknown harness instead of registering it as a path', () => {
  const out = cli(root, ['onboard', '--harness', 'vim', codexOnly]);
  assert.equal(out.status, 2);
  assert.match(out.stderr, /--harness must be/);
});

test('repos register suffixes a clashing folder name as auto-onboarding does, and an explicit --name must be unique', () => {
  const first = json(root, ['repos', 'register', payA]);
  const second = json(root, ['repos', 'register', payB]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(first.body.data.name ?? first.body.data.display_name, 'pay');
  assert.equal(second.body.data.name ?? second.body.data.display_name, 'pay-2');
  const explicit = cli(root, ['repos', 'register', payC, '--name', 'pay']);
  assert.equal(explicit.status, 2);
  assert.match(explicit.stderr, /already registered: pay/);
});

test('a repo name matches its exact spelling first, and a case-only match is refused when it is ambiguous', () => {
  assert.equal(cli(root, ['repos', 'register', ledgerA, '--name', 'Ledger']).status, 0);
  assert.equal(cli(root, ['repos', 'register', ledgerB, '--name', 'ledger']).status, 0);
  const norm = (path) => path.replace(/\\/g, '/').toLowerCase();
  const exact = json(root, ['repos', 'status', 'ledger']);
  assert.equal(exact.status, 0, exact.stderr);
  assert.equal(norm(exact.body.data.repo.root_path), norm(realpathSync.native(ledgerB)));
  const other = json(root, ['repos', 'status', 'Ledger']);
  assert.equal(norm(other.body.data.repo.root_path), norm(realpathSync.native(ledgerA)));
  const ambiguous = json(root, ['repos', 'status', 'LEDGER']);
  assert.equal(ambiguous.status, 2);
  assert.match(ambiguous.body.errors[0], /ambiguous/);
});

test('inside a registered repo, a trailing word that names a repo is part of the query, with a note', () => {
  assert.equal(cli(login, ['repos', 'register', login]).status, 0);
  const out = json(login, ['context', 'userLogin', 'login']);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.body.data.query, 'userLogin login');
  assert.ok(out.body.warnings.some((note) => /part of the query because this folder is inside login/.test(note)), JSON.stringify(out.body.warnings));
});

test('outside a repo, a trailing repo name selects that repo and says so', () => {
  const out = json(root, ['context', 'computeInvoiceTotal', 'app']);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.body.data.query, 'computeInvoiceTotal');
  assert.ok(out.body.warnings.some((note) => /Searching repository app: the last word was taken as the repository name/.test(note)), JSON.stringify(out.body.warnings));
  assert.ok(out.body.data.items.every((item) => item.path.startsWith('src/') || item.path.startsWith('app/')));
});

test('a catastrophic --regex such as (a+)+$ is refused up front, while a flat pattern on the same lines still works', () => {
  assert.equal(cli(rx, ['repos', 'register', rx]).status, 0);
  const started = Date.now();
  const refused = cli(rx, ['search', '(a+)+$', '--regex']);
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /repeats a quantified group, such as \(a\+\)\+/);
  assert.ok(Date.now() - started < 5000);
  assert.equal(cli(rx, ['search', 'a+!$', '--regex']).status, 0);
  assert.equal(cli(rx, ['search', '(ab)+', '--regex']).status, 0);
});

test('--version reads the version from package.json', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(JSON.parse(cli(root, ['--version', '--json']).stdout).data.version, pkg.version);
});

test('the instruction text documents --refs <symbol>, and this repo\'s managed blocks match it byte for byte', () => {
  for (const file of ['CLAUDE.md', 'AGENTS.md']) {
    const text = readFileSync(file, 'utf8');
    assert.match(text, /cairn context search --refs <symbol>/, file);
    assert.doesNotMatch(text, /search "<symbol>" --refs/, file);
  }
  const block = (file) => readFileSync(file, 'utf8').slice(readFileSync(file, 'utf8').indexOf('<!-- BEGIN WEFT MANAGED BLOCK -->'));
  assert.equal(block('CLAUDE.md'), block('AGENTS.md'));
  const check = spawnSync('node', ['--no-warnings', BIN, 'instructions', 'check', '--json'], { cwd: resolve('.'), env, encoding: 'utf8' });
  assert.equal(check.status, 0, check.stdout);
});

test('user-facing docs use the canonical --refs form and no longer point at the waymark command or dist/waymark.js', () => {
  const files = ['README.md', 'AGENTS.md', 'CLAUDE.md', 'CONTRIBUTING.md', 'docs/optimize.md']
    .filter((file) => existsSync(file));
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /cairn waymark|dist[\\/]waymark\.js/, file);
    assert.doesNotMatch(text, /search "<symbol>" --refs|search "[^"]*" --refs\b/, file);
  }
});

test('swap-dist moves dist-next into place and leaves no dist-next or dist-old behind', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'cairn-swap-'));
  try {
    mkdirSync(join(sandbox, 'tools'));
    copyFileSync('tools/swap-dist.mjs', join(sandbox, 'tools', 'swap-dist.mjs'));
    mkdirSync(join(sandbox, 'dist'));
    writeFileSync(join(sandbox, 'dist', 'context.js'), 'old');
    mkdirSync(join(sandbox, 'dist-next'));
    writeFileSync(join(sandbox, 'dist-next', 'context.js'), 'new');
    const out = spawnSync('node', [join(sandbox, 'tools', 'swap-dist.mjs')], { encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    assert.equal(readFileSync(join(sandbox, 'dist', 'context.js'), 'utf8'), 'new');
    assert.equal(existsSync(join(sandbox, 'dist-next')), false);
    assert.equal(existsSync(join(sandbox, 'dist-old')), false);
  } finally { rmSync(sandbox, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); }
});

test('swap-dist with no finished build fails loudly and leaves dist untouched', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'cairn-swap-'));
  try {
    mkdirSync(join(sandbox, 'tools'));
    copyFileSync('tools/swap-dist.mjs', join(sandbox, 'tools', 'swap-dist.mjs'));
    mkdirSync(join(sandbox, 'dist'));
    writeFileSync(join(sandbox, 'dist', 'context.js'), 'old');
    const out = spawnSync('node', [join(sandbox, 'tools', 'swap-dist.mjs')], { encoding: 'utf8' });
    assert.equal(out.status, 1);
    assert.match(out.stderr, /dist-next\/ is missing/);
    assert.equal(readFileSync(join(sandbox, 'dist', 'context.js'), 'utf8'), 'old');
  } finally { rmSync(sandbox, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); }
});

test('swap-dist, when dist/ is held open by another process (Windows), fails with a clear message and keeps dist/', { skip: process.platform !== 'win32' && 'Windows keeps a directory locked while a process has it as its working directory' }, async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'cairn-swap-'));
  const dist = join(sandbox, 'dist');
  try {
    mkdirSync(join(sandbox, 'tools'));
    copyFileSync('tools/swap-dist.mjs', join(sandbox, 'tools', 'swap-dist.mjs'));
    mkdirSync(dist);
    writeFileSync(join(dist, 'context.js'), 'old');
    mkdirSync(join(sandbox, 'dist-next'));
    writeFileSync(join(sandbox, 'dist-next', 'context.js'), 'new');
    // A child whose working directory is dist/ keeps the folder locked, as a running hook does.
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { cwd: dist, stdio: 'ignore' });
    try {
      const out = spawnSync('node', [join(sandbox, 'tools', 'swap-dist.mjs')], { encoding: 'utf8' });
      assert.equal(out.status, 1, out.stdout + out.stderr);
      assert.match(out.stderr, /dist\/ is locked/);
      assert.equal(readFileSync(join(dist, 'context.js'), 'utf8'), 'old');
      assert.equal(existsSync(join(sandbox, 'dist-next')), false);
      assert.equal(existsSync(join(sandbox, 'dist-old')), false);
    } finally { holder.kill(); await once(holder, 'exit'); }
  } finally { rmSync(sandbox, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); }
});
