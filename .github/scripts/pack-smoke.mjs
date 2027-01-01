import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const temp = await mkdtemp(join(tmpdir(), 'cairn-pack-'));
const sandbox = join(temp, 'sandbox');
const prefix = join(temp, 'prefix');
const home = join(sandbox, 'home');
const local = join(sandbox, 'local');
const config = join(sandbox, 'config');
const env = { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: local, APPDATA: join(sandbox, 'roaming'), XDG_CONFIG_HOME: config, XDG_STATE_HOME: join(sandbox, 'state'), XDG_CACHE_HOME: join(sandbox, 'cache') };

function run(command, args, { quiet = false, ...options } = {}) {
  const result = spawnSync(command, args, { cwd: root, env, encoding: 'utf8', shell: process.platform === 'win32' && command.endsWith('.cmd'), ...options });
  if (!quiet) process.stdout.write(`$ ${command} ${args.join(' ')}\n${result.stdout ?? ''}`);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status ?? result.error}`);
  return result.stdout ?? '';
}

try {
  await mkdir(home, { recursive: true });
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const dryRun = JSON.parse(run(npm, ['pack', '--dry-run', '--json'], { quiet: true }));
  const files = dryRun[0].files.map(({ path }) => path);
  const required = ['LICENSE', 'README.md', 'CHANGELOG.md', 'SECURITY.md', 'docs/optimize.md', 'bin/cairn.mjs', 'dist/context.js', 'dist/optimize.js'];
  const forbidden = files.filter((path) => /^(?:\.claude\/|\.mcp\.json$|tests\/|\.env(?:\.|$))/.test(path));
  if (required.some((path) => !files.includes(path)) || forbidden.length) throw new Error(`Unexpected npm pack contents: missing ${required.filter((path) => !files.includes(path)).join(', ')}; forbidden ${forbidden.join(', ')}`);
  process.stdout.write(`Dry-run package contents: ${files.length} files; required files present; no local harness config, tests, or env files.\n`);
  const packOutput = run(npm, ['pack', '--silent', '--pack-destination', temp]);
  const tarball = join(temp, packOutput.trim().split(/\r?\n/).at(-1));
  run(npm, ['install', '--prefix', prefix, tarball]);

  const bin = join(prefix, 'node_modules', '.bin', process.platform === 'win32' ? 'cairn.cmd' : 'cairn');
  const invoke = (args) => run(bin, ['context', ...args], { cwd: temp });
  const invokeOptimize = (args, options = {}) => spawnSync(bin, ['optimize', ...args], {
    cwd: temp, env: { ...env, ...options.env }, encoding: 'utf8', shell: process.platform === 'win32',
  });
  invoke(['--version']);
  invoke(['--help']);
  invoke(['init']);
  const preSetupDoctor = spawnSync(bin, ['context', 'doctor'], { cwd: temp, env, encoding: 'utf8', shell: process.platform === 'win32' });
  if (preSetupDoctor.status !== 4) throw new Error(`Expected pre-setup doctor exit 4, got ${preSetupDoctor.status}: ${preSetupDoctor.stdout}${preSetupDoctor.stderr}`);

  const coverage = invokeOptimize(['coverage', '--json', '--home', home]);
  if (coverage.status !== 0) throw new Error(`Packaged optimize coverage failed: ${coverage.stderr}`);
  const coverageData = JSON.parse(coverage.stdout).data;
  if (coverageData.hosts.map((host) => host.id).join(',') !== 'claude-code,codex,opencode') throw new Error('Packaged optimize coverage is missing a supported host');
  const consent = invokeOptimize(['audit', '--host', 'codex', '--home', home, '--json']);
  if (consent.status !== 3 || JSON.parse(consent.stdout).status !== 'missing_resource') throw new Error('Packaged optimize audit did not fail safely without consent');
  process.stdout.write('Packaged optimize bundle runs coverage and refuses audit without consent.\n');

  for (const path of ['.claude', '.codex', join('.config', 'opencode')]) await mkdir(join(home, path), { recursive: true });
  const instructions = [join(home, '.claude', 'CLAUDE.md'), join(home, '.codex', 'AGENTS.md'), join(home, '.config', 'opencode', 'AGENTS.md')];
  await Promise.all(instructions.map((path) => writeFile(path, 'Existing instructions\n')));
  invoke(['setup']);
  invoke(['doctor']);
  for (const path of instructions) {
    const text = await readFile(path, 'utf8');
    if (!text.includes('Existing instructions') || !text.includes('<!-- BEGIN WEFT MANAGED BLOCK -->')) throw new Error(`Setup did not preserve and add instructions in ${path}`);
  }
  const created = [join(home, '.claude', 'settings.json'), join(home, '.claude.json'), join(home, '.codex', 'config.toml'), join(home, '.config', 'opencode', 'opencode.json')];
  const before = await Promise.all(created.map(async (path) => `${path}: ${await readFile(path, 'utf8').then(() => 'created').catch(() => 'not created')}`));
  process.stdout.write(`${before.join('\n')}\n`);
  invoke(['setup', '--uninstall']);
  for (const path of instructions) {
    const text = await readFile(path, 'utf8');
    if (!text.includes('Existing instructions') || text.includes('<!-- BEGIN WEFT MANAGED BLOCK -->') || text.includes('<!-- END WEFT MANAGED BLOCK -->')) throw new Error(`Uninstall did not preserve and remove instructions in ${path}`);
  }
  const after = await Promise.all(created.map(async (path) => {
    const text = await readFile(path, 'utf8').catch(() => '');
    return `${path}: ${text.includes('weft') || text.includes('Weft Core Guidelines') ? 'still contains Weft entries' : 'Weft entries removed'}`;
  }));
  process.stdout.write(`${after.join('\n')}\n`);
  if (after.some((line) => !line.endsWith('Weft entries removed'))) throw new Error('Uninstall left Weft integration entries behind');
  const sqlite = run(process.execPath, ['-e', "require('better-sqlite3')(':memory:').close(); console.log('better-sqlite3 loaded')"], { cwd: join(prefix, 'node_modules', '@nishanth1812', 'cairn') });
  if (!sqlite.includes('better-sqlite3 loaded')) throw new Error('better-sqlite3 did not load');
} finally {
  await rm(temp, { recursive: true, force: true });
}
