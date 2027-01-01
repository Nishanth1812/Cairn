import { spawnSync } from 'node:child_process';
import { userInfo } from 'node:os';

/**
 * On Windows, POSIX `mode: 0o700` is ignored and new directories inherit parent ACLs (which may include
 * extra local groups such as sandbox accounts). This helper restricts a newly created directory to the
 * current user and SYSTEM via `icacls`. Best effort: never throws if `icacls` is unavailable.
 */
export function restrictDirectoryToOwnerSync(dirPath: string): void {
  if (process.platform !== 'win32') return;
  try {
    const user = userInfo().username;
    if (!user) return;
    spawnSync('icacls', [dirPath, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5000,
    });
  } catch { /* best effort on hosts without icacls */ }
}

/**
 * Inspects a Windows directory's DACL and reports whether any principal outside the current user,
 * SYSTEM, or Administrators holds permissions on it. Always returns `{ safe: true }` on non-Windows.
 */
export function checkWindowsDirectoryAcl(dirPath: string): { safe: boolean; principals: string[] } {
  if (process.platform !== 'win32') return { safe: true, principals: [] };
  try {
    const currentUser = userInfo().username.toLowerCase();
    const res = spawnSync('icacls', [dirPath], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (res.status !== 0 || !res.stdout) return { safe: true, principals: [] };
    const extra: string[] = [];
    const lines = res.stdout.split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || /^Successfully processed/i.test(line)) continue;
      // First line begins with `<dirPath> <principal>:<perms>`; subsequent lines begin with `<principal>:<perms>`.
      const entry = line.toLowerCase().startsWith(dirPath.toLowerCase()) ? line.slice(dirPath.length).trim() : line;
      const colon = entry.indexOf(':');
      if (colon <= 0) continue;
      const principal = entry.slice(0, colon).trim();
      const lower = principal.toLowerCase();
      const shortName = lower.includes('\\') ? lower.slice(lower.lastIndexOf('\\') + 1) : lower;
      if (
        shortName === currentUser ||
        lower === 'nt authority\\system' ||
        lower === 'builtin\\administrators' ||
        lower === 'creator owner'
      ) continue;
      if (!extra.includes(principal)) extra.push(principal);
    }
    return { safe: extra.length === 0, principals: extra };
  } catch {
    return { safe: true, principals: [] };
  }
}
