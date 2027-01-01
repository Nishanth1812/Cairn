import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** Canonicalizes a filesystem path, resolving symlinks and Windows 8.3 short names when possible. */
export function canonicalizePathSync(path: string): string {
  const resolved = resolve(path);
  try {
    return (realpathSync as typeof realpathSync & { native?: (p: string) => string }).native?.(resolved) ?? realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** Finds the enclosing Git checkout root by walking upward from `dir`, or returns null when outside any checkout. */
export function findGitRootSync(dir: string): string | null {
  const start = canonicalizePathSync(dir);
  for (let current = start; ; current = dirname(current)) {
    if (existsSync(join(current, '.git'))) return current;
    if (dirname(current) === current) return null;
  }
}

/** Returns the enclosing Git checkout root, or the canonicalized starting directory when outside any checkout. */
export function findGitRootOrDirSync(dir: string): string {
  return findGitRootSync(dir) ?? canonicalizePathSync(dir);
}
