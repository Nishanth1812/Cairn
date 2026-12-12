import { homedir, platform } from 'node:os';
import { realpath as realpathPromise } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export interface UserPaths { config: string; instructions: string; state: string; cache: string }

// The one resolver for Cairn Context's per-user directories. The CLI, the hooks and the database default all read it,
// so hooks and the CLI can never end up on different databases. Windows and Linux paths are unchanged from earlier
// releases so existing state is found; the macOS branch follows the platform convention.
export function getUserPaths(os = platform(), env: NodeJS.ProcessEnv = process.env): UserPaths {
  const home = env.HOME || env.USERPROFILE || homedir();
  const base = os === 'win32' ? windowsPaths(home, env) : os === 'darwin' ? darwinPaths(home) : xdgPaths(home, env);
  // WEFT_STATE_DIR is the state directory itself (the database lives directly inside it).
  return env.WEFT_STATE_DIR ? { ...base, state: env.WEFT_STATE_DIR } : base;
}

function windowsPaths(home: string, env: NodeJS.ProcessEnv): UserPaths {
  const roaming = env.APPDATA || join(home, 'AppData', 'Roaming');
  const local = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  return {
    config: join(roaming, 'weft').replace(/\\/g, '/'),
    instructions: join(roaming, 'weft', 'instructions').replace(/\\/g, '/'),
    state: join(local, 'weft', 'state').replace(/\\/g, '/'),
    cache: join(local, 'weft', 'cache').replace(/\\/g, '/'),
  };
}

function darwinPaths(home: string): UserPaths {
  const support = join(home, 'Library', 'Application Support', 'weft');
  return {
    config: support.replace(/\\/g, '/'),
    instructions: join(support, 'instructions').replace(/\\/g, '/'),
    state: join(support, 'state').replace(/\\/g, '/'),
    cache: join(home, 'Library', 'Caches', 'weft').replace(/\\/g, '/'),
  };
}

function xdgPaths(home: string, env: NodeJS.ProcessEnv): UserPaths {
  const config = env.XDG_CONFIG_HOME || join(home, '.config');
  const state = env.XDG_STATE_HOME || join(home, '.local', 'state');
  const cache = env.XDG_CACHE_HOME || join(home, '.cache');
  return {
    config: join(config, 'weft').replace(/\\/g, '/'),
    instructions: join(config, 'weft', 'instructions').replace(/\\/g, '/'),
    state: join(state, 'weft').replace(/\\/g, '/'),
    cache: join(cache, 'weft').replace(/\\/g, '/'),
  };
}

export async function normalizeCanonicalPath(path: string): Promise<string> {
  const absolute = resolve(path);
  // Node exposes the native implementation at runtime; the current Node typings omit it.
  const nativeRealpath = (realpathPromise as typeof realpathPromise & { native: typeof realpathPromise }).native;
  try { return (await nativeRealpath(absolute)).replace(/\\/g, '/'); }
  catch {
    try { return (await realpathPromise(absolute)).replace(/\\/g, '/'); }
    catch { return absolute.replace(/\\/g, '/'); }
  }
}
