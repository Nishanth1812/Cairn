import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { writeAtomic } from '../core/atomicWrite.js';

export const BEGIN_MANAGED_BLOCK = '<!-- BEGIN WEFT MANAGED BLOCK -->';
export const END_MANAGED_BLOCK = '<!-- END WEFT MANAGED BLOCK -->';

function managedBlock(content: string): string {
  return `${BEGIN_MANAGED_BLOCK}\n${content.replace(/\r?\n$/, '')}\n${END_MANAGED_BLOCK}`;
}

/**
 * The one reading of the markers: a [start, end) range for one BEGIN followed by one END, nothing when there are none.
 * Anything else throws, because guessing where the block ends would replace or delete the user's own text.
 */
export function findManagedBlock(text: string, path: string): { start: number; end: number } | undefined {
  const begins = text.split(BEGIN_MANAGED_BLOCK).length - 1, ends = text.split(END_MANAGED_BLOCK).length - 1;
  if (!begins && !ends) return undefined;
  const start = text.indexOf(BEGIN_MANAGED_BLOCK), end = text.indexOf(END_MANAGED_BLOCK);
  if (begins !== 1 || ends !== 1 || end < start) throw new DamagedMarkers(path, begins, ends);
  return { start, end: end + END_MANAGED_BLOCK.length };
}

export class DamagedMarkers extends Error {
  constructor(path: string, begins: number, ends: number) {
    super(`Damaged managed block markers in ${path} (${begins} BEGIN, ${ends} END). Keep exactly one "${BEGIN_MANAGED_BLOCK}" followed by one "${END_MANAGED_BLOCK}", or remove them all, then retry. The file was not changed.`);
  }
}

async function assertConfinedTarget(targetPath: string, confineToDir: string): Promise<void> {
  const info = await lstat(targetPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (info?.isSymbolicLink()) {
    throw new Error(`Refusing to modify ${targetPath}: symlinked instruction files inside a repository are not followed.`);
  }
  const realRoot = await realpath(resolve(confineToDir));
  const realParent = await realpath(dirname(resolve(targetPath)));
  const rel = relative(realRoot, realParent);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Refusing to modify ${targetPath}: resolved path leaves repository ${realRoot}.`);
  }
}

export async function syncInstructions(targetPath: string, managedContent: string, dryRun = false, options: { confineToDir?: string } = {}): Promise<{ modified: boolean; content: string }> {
  if (options.confineToDir) await assertConfinedTarget(targetPath, options.confineToDir);
  let original: string;
  try { original = await readFile(targetPath, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    original = '';
  }
  const block = managedBlock(managedContent);
  const found = findManagedBlock(original, targetPath);
  let content: string;
  if (found) {
    content = original.slice(0, found.start) + block + original.slice(found.end);
  } else {
    content = original ? `${original}${original.endsWith('\n') ? '' : '\n'}${block}\n` : `${block}\n`;
  }
  const modified = content !== original;
  if (modified && !dryRun) await writeAtomic(targetPath, content);
  return { modified, content };
}

export async function checkInstructions(targetPath: string, expectedContent: string): Promise<{ matches: boolean; diff?: string; damaged?: boolean }> {
  let actual: string;
  try { actual = await readFile(targetPath, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    actual = '';
  }
  const expectedBlock = managedBlock(expectedContent);
  let found: { start: number; end: number } | undefined;
  try { found = findManagedBlock(actual, targetPath); }
  catch (error) {
    if (!(error instanceof DamagedMarkers)) throw error;
    return { matches: false, diff: error.message, damaged: true };
  }
  const currentBlock = found ? actual.slice(found.start, found.end) : '';
  return currentBlock === expectedBlock ? { matches: true } : { matches: false, diff: `Expected:\n${expectedBlock}\nActual:\n${currentBlock || '(missing)'}` };
}
