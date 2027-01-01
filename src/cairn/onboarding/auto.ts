import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { getUserPaths, normalizeCanonicalPath } from '../config/paths.js';
import { loadConfig } from '../config/manager.js';
import { CLI_BUSY_TIMEOUT_MS, openDatabase } from '../storage/db.js';
import { migrate } from '../storage/migrator.js';
import { runGit } from '../core/gitstate/gitRunner.js';
import { shouldExcludePath } from '../core/security/paths.js';
import { isExcludedArtifact } from '../indexer/walker.js';

// Generous on purpose: this never runs inside a hook, and a busy machine must not make a normal repository look unindexable.
const FILE_COUNT_TIMEOUT_MS = 15_000;

// Directories that are never a project even when a git repo sits inside them. The home directory itself is one of them,
// but only by exact match: repos under ~/code are ordinary projects.
function protectedDirectories(paths: ReturnType<typeof getUserPaths>, tempDir: string): string[] {
  const system = process.platform === 'win32'
    ? [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432, process.env.ProgramData]
    : ['/usr', '/etc', '/var', '/System', '/Library', '/private', '/bin', '/sbin', '/boot', '/dev', '/proc', '/sys'];
  return [paths.state, paths.cache, paths.config, tempDir, ...system.filter((value): value is string => Boolean(value))].map((path) => resolve(path));
}

export async function ensureRepoOnboarded(cwd: string, options: { stateDir?: string; home?: string; cliPath?: string; spawnChild?: typeof spawn; spawnIndex?: boolean; allowProtected?: boolean; configPath?: string; tempDir?: string; busyTimeoutMs?: number } = {}) {
  if (!(await loadConfig(options.configPath)).autoOnboard) return { onboarded: false, reason: 'disabled' };
  let root = resolve(cwd);
  while (!existsSync(join(root, '.git'))) { const parent = dirname(root); if (parent === root) return { onboarded: false, reason: 'not-git' }; root = parent; }
  const home = resolve(options.home ?? homedir()), paths = getUserPaths();
  const normalize = (path: string) => resolve(path).replace(/\\/g, '/').toLowerCase().replace(/\/$/, '');
  const within = (path: string, base: string) => normalize(path) === normalize(base) || normalize(path).startsWith(`${normalize(base)}/`);
  const rootPath = await normalizeCanonicalPath(root);
  const homePath = await normalizeCanonicalPath(home);
  const isHome = normalize(root) === normalize(home) || normalize(rootPath) === normalize(homePath);
  const protectedDirs = await Promise.all(protectedDirectories(paths, options.tempDir ?? tmpdir()).map(async (p) => [p, await normalizeCanonicalPath(p)] as const));
  if (!options.allowProtected && (root === dirname(root) || isHome || protectedDirs.some(([raw, canonical]) => within(root, raw) || within(rootPath, raw) || within(rootPath, canonical)))) return { onboarded: false, reason: 'protected' };
  const stateDir = options.stateDir ?? paths.state;
  const db = openDatabase(stateDir, { busyTimeoutMs: options.busyTimeoutMs ?? CLI_BUSY_TIMEOUT_MS });
  try {
    migrate(db, undefined, { vacuum: false });
    const find = () => db.prepare('SELECT id FROM repositories WHERE lower(root_path) = lower(?)').get(rootPath) as { id: string } | undefined;
    // Most session starts find the repo already registered: answer that without queueing behind an indexer for the write lock.
    const known = find();
    if (known) return { onboarded: false, reason: 'registered', id: known.id };
    const registration = db.transaction(() => {
      const existing = find();
      if (existing) return { id: existing.id, created: false };
      const id = randomUUID(), now = new Date().toISOString(), taken = db.prepare('SELECT 1 FROM repositories WHERE display_name = ?');
      let name = basename(rootPath);
      for (let n = 2; taken.get(name); n++) name = `${basename(rootPath)}-${n}`;
      db.prepare('INSERT INTO repositories (id, root_path, display_name, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)').run(id, rootPath, name, now, now);
      return { id, created: true };
    }).immediate();
    if (!registration.created) return { onboarded: false, reason: 'registered', id: registration.id };
    const cli = options.cliPath ?? process.argv[1];
    if (cli && options.spawnIndex !== false) (options.spawnChild ?? spawn)(process.execPath, [cli, 'index', registration.id], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    return { onboarded: true, id: registration.id, rootPath };
  } finally { db.close(); }
}

/** Checks whether a repository's indexable file count stays within `maxTrackedFiles` (counting both tracked and untracked files). */
export async function indexWithinLimit(root: string, limit: number, db: ReturnType<typeof openDatabase>, repoId: string) {
  let note: string | null = null;
  try {
    const { stdout, stderr, exitCode } = await runGit(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { timeoutMs: FILE_COUNT_TIMEOUT_MS, maxBufferBytes: 64 * 1024 * 1024 });
    if (exitCode !== 0) throw new Error(stderr.trim().split('\n')[0] || `git ls-files exited with code ${exitCode}`);
    const seen = new Set<string>();
    for (const file of stdout.split('\0')) {
      if (!file) continue;
      const normalized = file.replace(/\\/g, '/');
      if (normalized === '.gitignore' || normalized.endsWith('/.gitignore')) continue;
      if (shouldExcludePath(normalized) || isExcludedArtifact(basename(normalized))) continue;
      if (normalized.startsWith('node_modules/') || normalized.includes('/node_modules/') || normalized.startsWith('dist/') || normalized.startsWith('build/')) continue;
      seen.add(normalized);
      if (seen.size > limit) break;
    }
    if (seen.size > limit) note = `Index skipped: repository has more than ${limit} tracked files (limit ${limit}).`;
  } catch (error) { note = `Index skipped: files could not be counted (${(error as NodeJS.ErrnoException).code === 'ENOENT' ? 'git was not found on PATH' : (error as Error).message}).`; }
  db.prepare('UPDATE repositories SET config_json = json_set(config_json, \'$.weftOnboardingNote\', ?) WHERE id = ?').run(note, repoId);
  return note;
}
