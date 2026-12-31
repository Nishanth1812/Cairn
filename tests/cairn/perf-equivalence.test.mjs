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

test('estimateTokens counts symbols as the Unicode regex did', async () => {
  const { estimateTokens } = await loadSource('core/estimate/tokenEstimator.ts');
  const expected = (text) => {
    if (!text) return 0;
    const sample = text.slice(0, 4000);
    return Math.ceil(text.length / (sample.replace(/[\p{L}\p{N}\s]/gu, '').length / sample.length >= 0.12 ? 3 : 3.8));
  };
  const ascii = Array.from({ length: 128 }, (_, code) => String.fromCharCode(code));
  const other = ['\u0085', '\u00a0', '\u00e9', '\u00bd', '\u2028', '\u3000', '\ufeff', '\u65e5', '\u{1d400}', '\u{1f600}', '\ud800'];
  for (const char of [...ascii, ...other]) assert.equal(estimateTokens(char.repeat(100)), expected(char.repeat(100)), JSON.stringify(char));
  for (let round = 0; round < 3000; round++) {
    // Mostly letters with some punctuation, so samples fall on both sides of the density threshold.
    const alphabet = round % 2 ? ascii : [...ascii, ...other];
    const text = Array.from({ length: random(200) }, () => (random(3) ? pick(['a', 'B', '7', ' ']) : pick(alphabet))).join('');
    assert.equal(estimateTokens(text), expected(text), JSON.stringify(text));
  }
});
