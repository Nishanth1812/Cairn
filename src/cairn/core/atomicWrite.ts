import { randomUUID } from 'node:crypto';
import { mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Writes through an exclusive temporary file and a rename, so a reader never sees half a file. */
export async function writeAtomic(path: string, content: string): Promise<void> {
  // Renaming over a symlink (a dotfile manager's CLAUDE.md) would replace the link with a plain file.
  const target = await realpath(path).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return path; throw error; });
  await mkdir(dirname(target), { recursive: true });
  const temporary = join(dirname(target), `.${randomUUID()}.tmp`);
  try { await writeFile(temporary, content, { encoding: 'utf8', flag: 'wx' }); await rename(temporary, target); }
  finally { await rm(temporary, { force: true }); }
}
