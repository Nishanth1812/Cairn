import { spawn, spawnSync } from 'node:child_process';
import { userInfo } from 'node:os';
import { join } from 'node:path';

const SYSTEM32 = join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const ICACLS_EXE = join(SYSTEM32, 'icacls.exe');
const WHOAMI_EXE = join(SYSTEM32, 'whoami.exe');

let cachedUserPrincipal: string | null | undefined;

/** Resolves the current Windows user SID (`*S-1-5-...`) via System32\whoami.exe, falling back to username. */
function currentWindowsPrincipal(): string | null {
  if (cachedUserPrincipal !== undefined) return cachedUserPrincipal;
  try {
    const res = spawnSync(WHOAMI_EXE, ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    const match = /"(S-1-\d+(?:-\d+)+)"/.exec(res.stdout ?? '');
    if (res.status === 0 && match?.[1]) {
      cachedUserPrincipal = `*${match[1]}`;
      return cachedUserPrincipal;
    }
  } catch { /* fall back to os.userInfo */ }
  const user = userInfo().username;
  cachedUserPrincipal = user || null;
  return cachedUserPrincipal;
}

function ownerGrantArgs(dirPath: string): string[] | null {
  const principal = currentWindowsPrincipal();
  if (!principal) return null;
  return [dirPath, '/inheritance:r', '/grant:r', `${principal}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F'];
}

/**
 * On Windows, POSIX `mode: 0o700` is ignored and new directories inherit parent ACLs (which may include
 * extra local groups such as sandbox accounts). This helper restricts a newly created directory to the
 * current user SID and SYSTEM via `%SystemRoot%\System32\icacls.exe` (never a bare name in CWD).
 */
export function restrictDirectoryToOwnerSync(dirPath: string): void {
  if (process.platform !== 'win32') return;
  try {
    const args = ownerGrantArgs(dirPath);
    if (!args) return;
    spawnSync(ICACLS_EXE, args, {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5000,
    });
  } catch { /* best effort on hosts without icacls */ }
}

/** Non-blocking variant for latency-sensitive hooks so ACL setup never consumes the hook time budget. */
export function restrictDirectoryToOwnerDetached(dirPath: string): void {
  if (process.platform !== 'win32') return;
  try {
    const args = ownerGrantArgs(dirPath);
    if (!args) return;
    const child = spawn(ICACLS_EXE, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => undefined);
    child.unref();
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
    const res = spawnSync(ICACLS_EXE, [dirPath], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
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
