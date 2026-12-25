// Black-box tests for one state-directory resolver (config/paths.ts), BOM-tolerant config loading, and refusal to overwrite a corrupt config.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { stateDbPath } from './stateDb.mjs';

const BIN = resolve('dist/context.js');
const home = mkdtempSync(join(tmpdir(), 'cairn-home-'));
const env = { ...process.env, CLAUDE_CODE_SESSION_ID: undefined, HOME: home, USERPROFILE: home, APPDATA: join(home, 'r'), LOCALAPPDATA: join(home, 'l'), XDG_CONFIG_HOME: join(home, 'c'), XDG_STATE_HOME: join(home, 's'), XDG_CACHE_HOME: join(home, 'k') };
const configFile = process.platform === 'win32'
  ? join(home, 'r', 'weft', 'config.json')
  : process.platform === 'darwin'
    ? join(home, 'Library', 'Application Support', 'weft', 'config.json')
    : join(home, 'c', 'weft', 'config.json');
const cli = (args, extra = {}) => spawnSync('node', ['--no-warnings', BIN, ...args], { env: { ...env, ...extra }, encoding: 'utf8' });

before(() => { mkdirSync(dirname(configFile), { recursive: true }); });
after(() => { rmSync(home, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); });

test('a UTF-8 byte-order mark (PowerShell 5) does not hide the settings', () => {
  writeFileSync(configFile, '\uFEFF{"autoOnboard": false}\n', 'utf8');
  const result = cli(['auto', 'status', '--json']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).data.autoOnboard, false);
});

test('a corrupt config warns, runs on defaults, and is never overwritten', () => {
  const broken = '{"autoOnboard": tru\n';
  writeFileSync(configFile, broken, 'utf8');
  const status = cli(['auto', 'status', '--json']);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).data.autoOnboard, true);
  assert.match(status.stderr, /is not valid JSON/);
  const save = cli(['auto', 'off', '--json']);
  assert.notEqual(save.status, 0, 'saving over a corrupt config must be refused');
  assert.match(save.stderr + save.stdout, /is not valid JSON/);
  assert.equal(readFileSync(configFile, 'utf8'), broken, 'the user file is left exactly as it was');
  assert.equal(readFileSync(`${configFile}.bad`, 'utf8'), broken, 'a copy is kept beside it');
});

test('WEFT_STATE_DIR moves the database for the CLI and the hooks alike', () => {
  writeFileSync(configFile, '{"autoOnboard": true}\n', 'utf8'); // the previous test leaves a corrupt file; init must not depend on it
  const custom = join(home, 'custom-state');
  const result = cli(['init', '--json'], { WEFT_STATE_DIR: custom });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(join(custom, 'weft.db')), 'database written to the override directory');
  assert.equal(existsSync(stateDbPath(home)), false, 'default location untouched');
});

test('the one path resolver keeps Windows and Linux locations and adds the macOS layout', async () => {
  // The resolver lives in a bundled chunk whose export alias is generated; read the alias from the bundle.
  let chunk, alias;
  for (const file of readdirSync(resolve('dist/chunks'))) {
    alias = /getUserPaths as (\w+)/.exec(readFileSync(resolve('dist/chunks', file), 'utf8'))?.[1];
    if (alias) { chunk = file; break; }
  }
  assert.ok(alias, 'getUserPaths export found in the bundle');
  // The resolver takes the platform and the environment as arguments, so each case is a plain call in a fresh process.
  const moduleUrl = JSON.stringify(pathToFileURL(resolve('dist/chunks', chunk)).href);
  const probe = (platform, variables) => JSON.parse(execFileSync('node', ['--input-type=module', '-e',
    `const { ${alias}: getUserPaths } = await import(${moduleUrl}); console.log(JSON.stringify(getUserPaths(${JSON.stringify(platform)}, ${JSON.stringify(variables)})));`], { encoding: 'utf8' }));
  const windows = probe('win32', { APPDATA: 'C:\\Users\\a\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local', HOME: 'C:\\Users\\a' });
  assert.equal(windows.state, 'C:/Users/a/AppData/Local/weft/state', 'Windows state location is unchanged');
  assert.equal(windows.config, 'C:/Users/a/AppData/Roaming/weft');
  const linux = probe('linux', { HOME: '/home/a' });
  assert.equal(linux.state, '/home/a/.local/state/weft', 'Linux state is lowercase weft, the same as the CLI already used');
  const mac = probe('darwin', { HOME: '/Users/a' });
  assert.equal(mac.config, '/Users/a/Library/Application Support/weft');
  assert.equal(mac.state, '/Users/a/Library/Application Support/weft/state');
  assert.equal(probe('darwin', { HOME: '/Users/a', WEFT_STATE_DIR: '/tmp/elsewhere' }).state, '/tmp/elsewhere', 'WEFT_STATE_DIR wins on every platform');
});

test('a config that still has the retired repositories key loads, keeps its other settings, and saves without it', () => {
  writeFileSync(configFile, '{"repositories": ["C:/old"], "autoOnboard": false}\n', 'utf8');
  const status = cli(['auto', 'status', '--json']);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).data.autoOnboard, false);
  const saved = cli(['auto', 'on', '--json']);
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal('repositories' in JSON.parse(readFileSync(configFile, 'utf8')), false);
});
