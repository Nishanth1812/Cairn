import { statSync } from 'node:fs';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { hashBytes } from '../core/fingerprint/hasher.js';
import { runGit } from '../core/gitstate/gitRunner.js';
import { shouldExcludePath } from '../core/security/paths.js';
import { containsSecret, redactSecrets } from '../core/security/secretScanner.js';
import { languageOf } from './symbols.js';

export interface PreviousFile { mtimeMs: number; sizeBytes: number; hash: string }
export interface DirectorySnapshot { path: string; mtimeMs: number | null; ignoreMtimeMs: number | null; ignoreSize: number | null }
/**
 * Why a file is recorded without its content. Skipping is expected (a PNG, a bundle), so it is not a warning:
 * the file keeps a row with its stat identity, and a later edit is noticed like any other change.
 */
export type SkipReason = 'binary' | 'encoding' | 'oversize' | 'artifact';
export interface CandidateFile {
  path: string; content: string; contentHash: string; mtimeMs: number; sizeBytes: number; language?: string; unchanged?: boolean;
  /** Set for files indexed by identity only; `content` is empty and `contentHash` is `skipped:<reason>:<mtime>:<size>`. */
  skipped?: SkipReason;
}

/** Files above this size are not read or indexed. Applies to the full walk and to incremental patches alike. */
export const MAX_INDEXED_BYTES = 2 * 1024 * 1024;
/** Large JSON is data (metrics dumps, caches), not code; small package.json or tsconfig.json still index. */
export const MAX_JSON_BYTES = 256 * 1024;
/** Concurrent stat and read calls: bounded so a huge repository cannot open thousands of handles at once. */
export const MAX_CONCURRENT_READS = 32;

/**
 * Lockfiles and data dumps answer no code question and used to fill the index with NULL-language chunks, so they are
 * never walked: no row, no warning. Matched by name, so an identically named source file would be skipped too.
 */
const ARTIFACT_NAMES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'packages.lock.json', 'pnpm-lock.yaml', 'go.sum']);
const ARTIFACT_SUFFIXES = ['.lock', '.lockb', '.lockfile', '.csv', '.tsv', '.ipynb', '.map', '.min.js', '.min.css'];

export function isExcludedArtifact(name: string): boolean {
  const lower = name.toLowerCase();
  return ARTIFACT_NAMES.has(lower) || ARTIFACT_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/** The skip reason a file's size alone implies, shared by the walk and by incremental patches. */
export function sizeSkipReason(path: string, sizeBytes: number): SkipReason | undefined {
  if (sizeBytes > MAX_INDEXED_BYTES) return 'oversize';
  if (sizeBytes > MAX_JSON_BYTES && extname(path).toLowerCase() === '.json') return 'artifact';
  return undefined;
}

// gitignore globs: `*` and `?` stop at a slash, `**` as a whole path part spans folders, `[a-z]` is a character class, `\` escapes.
function globRegex(pattern: string): RegExp {
  let regex = '';
  for (let i = 0; i < pattern.length; i++) {
    const rest = pattern.slice(i), partStart = i === 0 || pattern[i - 1] === '/';
    const charClass = /^\[([!^]?)(\]?(?:\\.|[^\]\\])*)\]/.exec(rest);
    if (partStart && rest.startsWith('**/')) { regex += '(?:.*/)?'; i += 2; }
    else if (partStart && rest === '**') { regex += '.+'; i++; }
    else if (rest[0] === '*') { regex += '[^/]*'; while (pattern[i + 1] === '*') i++; }
    else if (rest[0] === '?') regex += '[^/]';
    else if (charClass?.[2]) { regex += `(?!/)[${charClass[1] ? '^' : ''}${charClass[2].replace(/^\]/, '\\]').replace(/\[/g, '\\[')}]`; i += charClass[0].length - 1; }
    else { const char = rest[0] === '\\' && rest[1] ? pattern[++i]! : rest[0]!; regex += char.replace(/[|\\{}()[\]^$+?.*/-]/g, '\\$&'); }
  }
  // Git matches ignore rules case-insensitively where the file system is.
  try { return new RegExp(`^${regex}$`, process.platform === 'linux' ? '' : 'i'); } catch { return /(?!)/; } // a malformed class such as [z-a] matches nothing, as in git
}

interface IgnoreRule { base: string; negate: boolean; directoryOnly: boolean; anchored: boolean; regex: RegExp }

function compileRules(lines: string[], base: string): IgnoreRule[] {
  const result: IgnoreRule[] = [];
  for (const line of lines) {
    let pattern = line.replace(/(?<!\\)[ \t]+$/, '');
    if (!pattern || pattern.startsWith('#')) continue;
    const negate = pattern.startsWith('!');
    if (negate) pattern = pattern.slice(1);
    const directoryOnly = pattern.endsWith('/');
    if (directoryOnly) pattern = pattern.slice(0, -1);
    const anchored = pattern.includes('/'); // a slash at the start or in the middle ties the rule to this folder
    pattern = pattern.replace(/^\//, '');
    if (pattern) result.push({ base, negate, directoryOnly, anchored, regex: globRegex(pattern) });
  }
  return result;
}

/** The last matching rule wins. Parent folders need no check: the walk never enters an ignored one. */
function ignored(path: string, rules: IgnoreRule[], directory = false): boolean {
  let excluded = false;
  for (const rule of rules) {
    if (rule.directoryOnly && !directory) continue;
    if (rule.base && !path.startsWith(`${rule.base}/`)) continue;
    const target = rule.anchored ? path.slice(rule.base ? rule.base.length + 1 : 0) : path.slice(path.lastIndexOf('/') + 1);
    if (rule.regex.test(target)) excluded = !rule.negate;
  }
  return excluded;
}

/** Runs `action` over `items` with at most `limit` in flight; results keep the input order. */
export async function mapLimited<T, R>(items: readonly T[], limit: number, action: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await action(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

const DEFAULT_IGNORED_RULES = compileRules(['node_modules/', '/dist/', '/build/'], '');

async function readIgnoreLines(filePath: string, allowSymlink = false): Promise<string[]> {
  try {
    const info = await lstat(filePath);
    if (!allowSymlink && info.isSymbolicLink()) return [];
    if (!info.isFile() && !(allowSymlink && info.isSymbolicLink())) return [];
    return (await readFile(filePath, 'utf8')).replace(/^\uFEFF/, '').split(/\r?\n/);
  } catch {
    return [];
  }
}

/** Resolves the git common directory (`.git` or worktree commondir) without spawning git. */
async function gitCommonDir(repoRoot: string): Promise<string | null> {
  const dotGit = join(repoRoot, '.git');
  // Follow a symlinked or junction `.git` directory/file, matching git itself.
  const info = await stat(dotGit).catch(() => null);
  if (!info) return null;
  if (info.isDirectory()) return dotGit;
  if (!info.isFile()) return null;
  const text = await readFile(dotGit, 'utf8').catch(() => '');
  const match = /^gitdir:\s*(.+)$/m.exec(text);
  if (!match?.[1]) return null;
  const gitDir = resolve(repoRoot, match[1].trim());
  const common = await readFile(join(gitDir, 'commondir'), 'utf8').catch(() => '');
  return common.trim() ? resolve(gitDir, common.trim()) : gitDir;
}

/** Resolves `.git/info/exclude` for ordinary checkouts and git worktrees/submodules without spawning git. */
export async function gitInfoExcludePath(repoRoot: string): Promise<string | null> {
  const commonDir = await gitCommonDir(repoRoot);
  return commonDir ? join(commonDir, 'info', 'exclude') : null;
}

export function defaultGlobalIgnorePath(): string {
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  const xdgConfig = process.env.XDG_CONFIG_HOME;
  return xdgConfig ? join(xdgConfig, 'git', 'ignore') : join(home, '.config', 'git', 'ignore');
}

/** Git config files whose modification could change `core.excludesFile`, resolved without spawning git. */
export async function gitConfigFiles(repoRoot: string): Promise<string[]> {
  const files: string[] = [];
  const commonDir = await gitCommonDir(repoRoot);
  if (commonDir) files.push(join(commonDir, 'config'));
  if (process.env.GIT_CONFIG_GLOBAL) {
    files.push(process.env.GIT_CONFIG_GLOBAL);
  } else {
    const home = process.env.HOME || process.env.USERPROFILE || homedir();
    const xdgConfig = process.env.XDG_CONFIG_HOME;
    files.push(join(home, '.gitconfig'));
    files.push(xdgConfig ? join(xdgConfig, 'git', 'config') : join(home, '.config', 'git', 'config'));
  }
  return files;
}

export function statSigSync(path: string | null): string {
  if (!path) return 'none';
  try {
    const info = statSync(path);
    return `${Math.round(info.mtimeMs)}:${info.size}`;
  } catch {
    return 'missing';
  }
}

export interface ExcludeMetadata {
  globalPath: string | null;
  configSig: string;
  fileSig: string;
}

export function computeExcludeFileSig(infoExclude: string | null, globalExclude: string | null): string {
  return [statSigSync(infoExclude), statSigSync(globalExclude), statSigSync(defaultGlobalIgnorePath())].join('|');
}

export function computeConfigSig(configFiles: readonly string[]): string {
  return configFiles.map((file) => statSigSync(file)).join('|');
}

export async function globalExcludesPath(repoRoot: string): Promise<string | null> {
  const result = await runGit(repoRoot, ['config', '--path', '--get', 'core.excludesFile'], { timeoutMs: 2000 }).catch(() => null);
  if (result && result.exitCode === 0) {
    const configured = result.stdout.trim();
    if (!configured) return null;
    return isAbsolute(configured) ? configured : resolve(repoRoot, configured);
  }
  return defaultGlobalIgnorePath();
}

async function trackedGitPaths(repoRoot: string): Promise<{ files: Set<string>; dirs: Set<string>; failed: boolean }> {
  const files = new Set<string>();
  const dirs = new Set<string>();
  if (!(await gitCommonDir(repoRoot))) return { files, dirs, failed: false };
  const result = await runGit(repoRoot, ['ls-files', '-z'], { timeoutMs: 15_000, maxBufferBytes: 64 * 1024 * 1024 }).catch(() => null);
  if (!result || result.exitCode !== 0) return { files, dirs, failed: true };
  if (!result.stdout) return { files, dirs, failed: false };
  for (const raw of result.stdout.split('\0')) {
    if (!raw) continue;
    const normalized = raw.replace(/\\/g, '/');
    files.add(normalized);
    let slash = normalized.indexOf('/');
    while (slash !== -1) {
      dirs.add(normalized.slice(0, slash));
      slash = normalized.indexOf('/', slash + 1);
    }
  }
  return { files, dirs, failed: false };
}

/**
 * Walk the repository. Returns every indexable file; files skipped on purpose come back with `skipped` set.
 * `onWarning` counts genuine I/O failures only: a failed warning blocks the fast paths, so skips must never count.
 */
export async function walkRepository(repoRoot: string, previous: Map<string, PreviousFile> = new Map(), onWarning: () => void = () => undefined, onDirectory?: (snapshot: DirectorySnapshot) => void, onExcludeMeta?: (meta: ExcludeMetadata) => void, fallbackTrackedPaths?: ReadonlySet<string>): Promise<CandidateFile[]> {
  const root = resolve(repoRoot);
  const [globalExclude, infoExclude, configFiles, tracked] = await Promise.all([globalExcludesPath(root), gitInfoExcludePath(root), gitConfigFiles(root), trackedGitPaths(root)]);
  onExcludeMeta?.({
    globalPath: globalExclude,
    configSig: computeConfigSig(configFiles),
    fileSig: computeExcludeFileSig(infoExclude, globalExclude),
  });
  // If `git ls-files` failed in a git repo (timeout/lock), warn and preserve previously indexed paths inside ignored folders.
  const previousFiles = fallbackTrackedPaths ?? previous;
  const previousDirs = new Set<string>();
  if (tracked.failed) {
    onWarning();
    for (const prevPath of previousFiles.keys()) {
      let slash = prevPath.indexOf('/');
      while (slash !== -1) {
        previousDirs.add(prevPath.slice(0, slash));
        slash = prevPath.indexOf('/', slash + 1);
      }
    }
  }
  const [globalLines, infoLines] = await Promise.all([
    globalExclude ? readIgnoreLines(globalExclude, true) : Promise.resolve([]),
    infoExclude ? readIgnoreLines(infoExclude, false) : Promise.resolve([]),
  ]);
  const baseRules: IgnoreRule[] = [
    ...DEFAULT_IGNORED_RULES,
    ...compileRules(globalLines, ''),
    ...compileRules(infoLines, ''),
  ];
  const paths: Array<{ absolute: string; path: string }> = [];
  const visit = async (directory: string, inheritedRules: IgnoreRule[] = [], trackedOnly = false): Promise<void> => {
    const ignoreFile = join(directory, '.gitignore');
    const metadata = onDirectory ? await Promise.all([stat(directory).catch(() => null), lstat(ignoreFile).then((info) => info.isFile() ? info : null, () => null)]) : undefined;
    const localLines = await readIgnoreLines(ignoreFile, false);
    const rules = localLines.length ? [...inheritedRules, ...compileRules(localLines, relative(root, directory).split(sep).join('/'))] : inheritedRules;
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { onWarning(); return; }
    if (onDirectory && metadata) onDirectory({ path: relative(root, directory).split(sep).join('/') || '.', mtimeMs: metadata[0] ? Math.round(metadata[0].mtimeMs) : null, ignoreMtimeMs: metadata[1] ? Math.round(metadata[1].mtimeMs) : null, ignoreSize: metadata[1]?.size ?? null });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const subdirs: Array<{ absolute: string; trackedOnly: boolean }> = [];
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      const path = relative(root, absolute).split(sep).join('/');
      if (shouldExcludePath(path) || entry.name === '.gitignore') continue;
      if (entry.isDirectory()) {
        // Git ignore/exclude rules never hide tracked files, but once inside an ignored folder only tracked files remain visible.
        const hidden = trackedOnly || ignored(path, rules, true);
        if (hidden && !tracked.dirs.has(path) && !(tracked.failed && previousDirs.has(path))) continue;
        subdirs.push({ absolute, trackedOnly: hidden }); continue;
      }
      if (!entry.isFile()) continue;
      if (isExcludedArtifact(entry.name)) continue;
      const isTracked = tracked.files.has(path) || (tracked.failed && previousFiles.has(path));
      if (!isTracked && (trackedOnly || ignored(path, rules))) continue;
      paths.push({ absolute, path });
    }
    if (subdirs.length) await mapLimited(subdirs, 8, (subdir) => visit(subdir.absolute, rules, subdir.trackedOnly));
  };
  await visit(root, baseRules);
  paths.sort((a, b) => a.path.localeCompare(b.path));
  const entries = await mapLimited(paths, MAX_CONCURRENT_READS, ({ absolute, path }) => candidateFor(absolute, path, previous.get(path), onWarning));
  return entries.filter((file): file is CandidateFile => file !== null);
}

/** Decide one walked file: reuse its cached row when stat identity matches, otherwise read it. Null means it vanished or failed. */
async function candidateFor(absolute: string, path: string, cached: PreviousFile | undefined, onWarning: () => void): Promise<CandidateFile | null> {
  // The indexed row as it was: same content hash, same stat identity, so a later refresh still sees the file as changed.
  const reuse = (identity: { mtimeMs: number; sizeBytes: number; hash: string }): CandidateFile => ({
    path, content: '', contentHash: identity.hash, mtimeMs: identity.mtimeMs, sizeBytes: identity.sizeBytes, language: languageOf(path), unchanged: true,
    ...(identity.hash.startsWith('skipped:') ? { skipped: identity.hash.split(':')[1] as SkipReason } : {}),
  });
  let metadata;
  try { metadata = await lstat(absolute); }
  catch (error) {
    // A file deleted mid-walk is not a failure; any other stat error is, and keeps its previous row.
    if (isMissing(error)) return null;
    onWarning();
    return cached ? reuse(cached) : null;
  }
  if (!metadata.isFile()) return null; // swapped for a symlink or folder since it was listed
  // Skipped files are reused without reading them again: that is the point of the skip cache.
  if (cached && cached.mtimeMs === Math.round(metadata.mtimeMs) && cached.sizeBytes === metadata.size) return reuse(cached);
  try { return await readCandidate(absolute, path, metadata); }
  catch {
    // Unreadable right now: keep the previous row so searches still answer from it. The old identity stays on the
    // row, so the next lookup sees the file as changed and tries again.
    onWarning();
    return cached ? reuse(cached) : null;
  }
}

function skipped(base: { path: string; mtimeMs: number; sizeBytes: number; language?: string }, reason: SkipReason): CandidateFile {
  return { ...base, content: '', contentHash: `skipped:${reason}:${Math.round(base.mtimeMs)}:${base.sizeBytes}`, skipped: reason };
}

/**
 * Read one file through the same gates the walk applies: size, binary, and UTF-8. Skipped files return with `skipped` set.
 * Throws only on I/O failure, so callers can tell "unreadable right now" (keep the old row) from "not indexable".
 */
export async function readCandidate(absolute: string, path: string, metadata: { mtimeMs: number; size: number }): Promise<CandidateFile> {
  const base = { path, mtimeMs: metadata.mtimeMs, sizeBytes: metadata.size, language: languageOf(path) };
  const bySize = sizeSkipReason(path, metadata.size);
  if (bySize) return skipped(base, bySize);
  const bytes = await readFile(absolute);
  if (bytes.includes(0)) return skipped(base, 'binary');
  let source;
  // A literal U+FFFD in the text is valid, so only the decoder can tell damaged bytes apart. It also strips a BOM.
  try { source = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return skipped(base, 'encoding'); }
  return { ...base, content: containsSecret(source) ? redactSecrets(source) : source, contentHash: hashBytes(bytes) };
}
