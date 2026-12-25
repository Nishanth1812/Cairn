import { randomUUID } from 'node:crypto';
import { mkdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Writes through an exclusive temporary file and a rename, so a reader never sees half a file. */
export async function writeAtomic(path: string, content: string): Promise<void> {
  // Renaming over a symlink (a dotfile manager's CLAUDE.md) would replace the link with a plain file.
  const target = await realpath(path).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return path; throw error; });
  await mkdir(dirname(target), { recursive: true });
  // Settings files can hold tokens: a file its owner made private must not come back readable by everyone.
  const mode = await stat(target).then((file) => file.mode & 0o777, () => 0o666);
  const temporary = join(dirname(target), `.${randomUUID()}.tmp`);
  try { await writeFile(temporary, content, { encoding: 'utf8', flag: 'wx', mode }); await rename(temporary, target); }
  finally { await rm(temporary, { force: true }); }
}
