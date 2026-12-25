// A throwaway home for black-box tests of the built CLI. Not a test file (the runner globs *.test.mjs only).
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const BIN = resolve('dist/context.js');
const base = resolve('.test-tmp'); // inside the checkout: the system temp dir is a protected path

export function isolatedHome(prefix) {
  mkdirSync(base, { recursive: true });
  const home = mkdtempSync(join(base, `${prefix}-`));
  const env = { ...process.env, CLAUDE_CODE_SESSION_ID: undefined, XDG_DATA_HOME: undefined, OPENCODE_DB: undefined, CODEX_HOME: undefined, WEFT_STATE_DIR: undefined, HOME: home, USERPROFILE: home, APPDATA: join(home, 'r'), LOCALAPPDATA: join(home, 'l'), XDG_CONFIG_HOME: join(home, 'c'), XDG_STATE_HOME: join(home, 's'), XDG_CACHE_HOME: join(home, 'k') };
  const cli = (args, options) => spawnSync(process.execPath, ['--no-warnings', BIN, ...args], { cwd: home, env, encoding: 'utf8', ...options });
  const configDir = process.platform === 'win32' ? join(home, 'r', 'weft')
    : process.platform === 'darwin' ? join(home, 'Library', 'Application Support', 'weft')
      : join(home, 'c', 'weft');
  const remove = () => rmSync(home, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 });
  return { home, env, cli, configDir, remove };
}
