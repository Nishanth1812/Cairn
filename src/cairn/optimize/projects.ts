// Project selection shared by every reader and by the CLI, so `audit --project` and
// `sessions --project` always name the same projects. Matching is lexical (no filesystem access).
import { DataError } from './errors.js';
import { identityKey } from './observations.js';

// Narrows a project listing to the one project a hint names, or the whole listing without a
// hint. Exact matches win; otherwise the hint must be a suffix of exactly one project name.
// Several matches are ambiguous and fail closed instead of widening the scan. The literal
// "unknown" is rejected for hosts where it is a fallback bucket for sessions whose project
// could not be read: scanning it would lump unrelated sessions together.
export function selectProjects<T extends { project: string }>(all: T[], project: string | undefined, hostLabel: string, unknownIsBucket: boolean): T[] {
  if (!project) return all;
  if (unknownIsBucket && project.toLowerCase() === 'unknown') {
    throw new DataError(`Project "unknown" is not a real ${hostLabel} project; it is the fallback for sessions whose project could not be read. Pass the full project directory to audit one project.`);
  }
  const wanted = projectPathKey(project);
  const claudeEncoded = hostLabel === 'Claude Code' && (project.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(project) || project.includes('\\'))
    ? project.replace(/\\/g, '/').replace(/[:/]/g, '-')
    : undefined;
  const encodedExact = claudeEncoded === undefined ? [] : all.filter((listing) =>
    /^[a-zA-Z]:[\\/]/.test(project) || project.includes('\\')
      ? listing.project.toLowerCase() === claudeEncoded.toLowerCase()
      : listing.project === claudeEncoded);
  const exact = encodedExact.length ? encodedExact : all.filter((listing) => projectPathKey(listing.project) === wanted);
  const candidates = exact.length ? exact : all.filter((listing) => {
    const path = projectPathKey(listing.project);
    return path.endsWith(`/${wanted.replace(/^\/+/, '')}`) ||
      (hostLabel === 'Claude Code' && !/[\\/]/.test(project) && listing.project.toLowerCase().endsWith(`-${project.toLowerCase()}`));
  });
  if (!candidates.length) throw new DataError(`No ${hostLabel} project directory matches "${project}". Available project directories: ${all.map((listing) => listing.project).join(', ')}`);
  if (candidates.length > 1) throw new DataError(`Project "${project}" is ambiguous: it matches ${candidates.map((listing) => listing.project).join(', ')}. Ask for the full project directory name.`);
  return candidates;
}

export function projectPathKey(path: string): string {
  if (/^[a-zA-Z]:(?:[\\/]|$)/.test(path) || path.startsWith('\\\\') || path.includes('\\')) return identityKey(path);
  const absolute = path.startsWith('/');
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' && parts.length && parts[parts.length - 1] !== '..') parts.pop();
    else if (part !== '..' || !absolute) parts.push(part);
  }
  return `${absolute ? '/' : ''}${parts.join('/')}`;
}

