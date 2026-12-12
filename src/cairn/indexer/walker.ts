import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join, relative, resolve, sep } from 'node:path';
import { hashBytes } from '../core/fingerprint/hasher.js';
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

function globRegex(pattern: string): RegExp {
  let regex = '';
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === '*' && pattern[i + 1] === '*') { regex += '.*'; i++; }
    else if (char === '*') regex += '[^/]*';
    else if (char === '?') regex += '[^/]';
    else regex += char.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
  }
  return new RegExp(`^${regex}$`);
}

interface IgnoreRule { base: string; pattern: string; negate: boolean; directoryOnly: boolean; anchored: boolean; regex: RegExp }

function compileRules(lines: string[], base: string): IgnoreRule[] {
  const result: IgnoreRule[] = [];
  for (const source of lines) {
    let pattern = source.trim();
    if (!pattern || pattern.startsWith('#')) continue;
    const negate = pattern.startsWith('!');
    if (negate) pattern = pattern.slice(1);
    if (pattern.startsWith('\\!')) pattern = pattern.slice(1);
    const directoryOnly = pattern.endsWith('/');
    pattern = pattern.replace(/^\//, '').replace(/\/$/, '');
    result.push({ base, pattern, negate, directoryOnly, anchored: pattern.includes('/'), regex: globRegex(pattern) });
  }
  return result;
}

function ignored(path: string, rules: IgnoreRule[], directory = false): boolean {
  let excluded = false;
  for (const rule of rules) {
    if (rule.base && !path.startsWith(`${rule.base}/`)) continue;
    const relativePath = rule.base ? path.slice(rule.base.length + 1) : path;
    const parts = relativePath.split('/');
    const candidates = rule.anchored
      ? rule.directoryOnly ? parts.map((_, index) => parts.slice(0, index + 1).join('/')) : [relativePath]
      : parts;
    const matches = candidates.some((part) => rule.regex.test(part) && (!rule.directoryOnly || directory || part !== relativePath || relativePath.includes('/')));
    if (matches) excluded = !rule.negate;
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

/**
 * Walk the repository. Returns every indexable file; files skipped on purpose come back with `skipped` set.
 * `onWarning` counts genuine I/O failures only: a failed warning blocks the fast paths, so skips must never count.
 */
export async function walkRepository(repoRoot: string, previous: Map<string, PreviousFile> = new Map(), onWarning: () => void = () => undefined, onDirectory?: (snapshot: DirectorySnapshot) => void): Promise<CandidateFile[]> {
  const root = resolve(repoRoot);
  const paths: Array<{ absolute: string; path: string }> = [];
  const visit = async (directory: string, inheritedRules: IgnoreRule[] = []): Promise<void> => {
    const metadata = onDirectory ? await Promise.all([stat(directory).catch(() => null), stat(join(directory, '.gitignore')).catch(() => null)]) : undefined;
    let rules = inheritedRules;
    try { rules = [...rules, ...compileRules((await readFile(join(directory, '.gitignore'), 'utf8')).split(/\r?\n/), relative(root, directory).split(sep).join('/'))]; } catch { /* no ignore file */ }
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { onWarning(); return; }
    if (onDirectory && metadata) onDirectory({ path: relative(root, directory).split(sep).join('/') || '.', mtimeMs: metadata[0] ? Math.round(metadata[0].mtimeMs) : null, ignoreMtimeMs: metadata[1] ? Math.round(metadata[1].mtimeMs) : null, ignoreSize: metadata[1]?.size ?? null });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      const path = relative(root, absolute).split(sep).join('/');
      if (shouldExcludePath(path) || entry.name === '.gitignore') continue;
      if (entry.isDirectory()) {
        if (ignored(path, rules, true)) continue;
        await visit(absolute, rules); continue;
      }
      if (!entry.isFile()) continue;
      if (ignored(path, rules) || isExcludedArtifact(entry.name)) continue;
      paths.push({ absolute, path });
    }
  };
  await visit(root);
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
  try { metadata = await stat(absolute); }
  catch (error) {
    // A file deleted mid-walk is not a failure; any other stat error is, and keeps its previous row.
    if (isMissing(error)) return null;
    onWarning();
    return cached ? reuse(cached) : null;
  }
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
  const source = bytes.toString('utf8').replace(/^﻿/, '');
  if (source.includes('�')) return skipped(base, 'encoding');
  return { ...base, content: containsSecret(source) ? redactSecrets(source) : source, contentHash: hashBytes(bytes) };
}
