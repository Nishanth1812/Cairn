import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

/** True when an executable matching `name` exists in any directory on PATH. */
export function commandOnPath(name: string): boolean {
  const extensions = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  return (process.env.PATH ?? '').split(delimiter).some((dir) => extensions.some((extension) => existsSync(join(dir, `${name}${extension}`))));
}
