// A throwaway repository plus an isolated Cairn home for black-box tests of the built CLI. Nothing here touches the user's real state.
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { stateDbPath } from './stateDb.mjs';

const CLI = resolve('dist/context.js');
const base = resolve('.test-tmp'); // inside the checkout: the system temp dir is a protected path for auto-onboarding

export function cliFixture(name, files = {}) {
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, `${name}-`)), home = join(root, 'home');
  mkdirSync(home);
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, 'r'), LOCALAPPDATA: join(home, 'l'), XDG_CONFIG_HOME: join(home, 'c'), XDG_STATE_HOME: join(home, 's'), XDG_CACHE_HOME: join(home, 'k'), CAIRN_INDEX_WAIT_MS: '60000' };
  for (const key of ['WEFT_STATE_DIR', 'CLAUDE_CODE_SESSION_ID', 'NoDefaultCurrentDirectoryInExePath']) delete env[key];
  const git = (cwd, ...args) => {
    const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args[0]}: ${result.stderr}`);
    return result.stdout;
  };
  const write = (repo, contents) => { for (const [path, text] of Object.entries(contents)) { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); } };
  const addRepo = (repoName, contents) => { const repo = resolve(root, repoName); mkdirSync(repo); git(repo, 'init', '--quiet', '-b', 'main'); write(repo, contents); return repo; };
  const repo = addRepo('repo', files);
  const run = (args, options = {}) => {
    const result = spawnSync(process.execPath, ['--no-warnings', CLI, ...args], { cwd: options.cwd ?? repo, env: { ...env, ...options.env }, encoding: 'utf8', input: options.input ?? '' });
    return { code: result.status, out: result.stdout, err: result.stderr };
  };
  const json = (args, options) => { const result = run(['--json', ...args], options); try { return JSON.parse(result.out); } catch { throw new Error(`not JSON: ${result.out}${result.err}`); } };
  const withDb = (action) => { const db = new Database(stateDbPath(home)); try { return action(db); } finally { db.close(); } };
  return {
    root, repo, home, env, run, json, withDb, addRepo,
    git: (...args) => git(repo, ...args),
    write: (contents) => write(repo, contents),
    generation: () => withDb((db) => db.prepare('SELECT active_generation AS id FROM repo_index_state').get().id),
    cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }),
  };
}
