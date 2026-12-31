// Faster code paths must answer exactly as the straightforward code they replaced; each test keeps that code as its oracle.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadSource } from './sourceModule.mjs';

// A seeded generator, so a failure can be reproduced.
let seed = 42;
const random = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
const pick = (items) => items[random(items.length)];

test('rankTargetIds orders candidates as the comparator with localeCompare did, keeping ties in order', async () => {
  const { rankTargetIds } = await loadSource('indexer/indexer.ts');
  const dirs = ['', 'src/', 'src/a/', 'src/a/b/', 'src/A/', 'lib/', 'src/\u00e9/', 'src/e\u0301/', 'src/z/'];
  const names = ['a.ts', 'A.ts', 'a-b.ts', 'a_b.ts', 'a10.ts', 'a2.ts', '\u00e9.ts', 'e\u0301.ts', '\u65e5.ts', 'z.ts'];
  const dirOf = (path) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
  const shared = (a, b) => { const x = a.split('/'), y = b.split('/'); let n = 0; while (n < Math.min(x.length, y.length) - 1 && x[n] === y[n]) n++; return n; };
  for (let round = 0; round < 500; round++) {
    const sourcePath = `${pick(dirs)}${pick(names)}`;
    const candidates = Array.from({ length: 6 + random(40) }, (_, id) => ({ id, fileId: random(6), path: `${pick(dirs)}${pick(names)}` }));
    const expected = [...candidates].sort((a, b) => (a.fileId === 1 ? 0 : 1) - (b.fileId === 1 ? 0 : 1)
      || (dirOf(a.path) === dirOf(sourcePath) ? 0 : 1) - (dirOf(b.path) === dirOf(sourcePath) ? 0 : 1)
      || shared(sourcePath, b.path) - shared(sourcePath, a.path)
      || a.path.localeCompare(b.path)).slice(0, 5).map((c) => c.id);
    assert.deepEqual(rankTargetIds(1, sourcePath, candidates), expected);
  }
});
