// Imports one src/cairn module with its dependencies for unit tests: bundled by the repo's bundler, held in memory, no files written.
import { resolve } from 'node:path';
import { rolldown } from 'rolldown';

export async function loadSource(path) {
  const bundle = await rolldown({ input: resolve('src/cairn', path), platform: 'node', external: ['better-sqlite3', /^node:/] });
  const { output } = await bundle.generate({ format: 'esm' });
  await bundle.close();
  return import(`data:text/javascript;base64,${Buffer.from(output[0].code).toString('base64')}`);
}
