// --exact and --regex narrow chunks in SQL before matching lines; the narrowing must never lose a match.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { loadSource } from './sourceModule.mjs';

let seed = 7;
const random = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
const pick = (items) => items[random(items.length)];
// Wildcards of LIKE, its escape character, both cases, and letters that Unicode (but not SQLite) folds onto ASCII.
const PIECES = ['a', 'A', 'b', 's', 'S', 'k', 'K', 'i', '_', '%', '\\', '.', '/', '-', ' ', '1', '\u00e9', '\u00c9', '\u017f', '\u212a', '\u0130', '\u00df'];
const word = (length) => Array.from({ length }, () => pick(PIECES)).join('');

function indexOf(chunks) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE repo_index_state (repo_id TEXT, active_generation INTEGER); CREATE TABLE files (id INTEGER PRIMARY KEY, repo_id TEXT, generation_id INTEGER, path TEXT); CREATE TABLE chunks (file_id INTEGER, start_line INTEGER, safe_text TEXT)');
  db.prepare('INSERT INTO repo_index_state VALUES (?, 1)').run('r');
  chunks.forEach((text, id) => {
    db.prepare('INSERT INTO files VALUES (?, ?, 1, ?)').run(id, 'r', `f${String(id).padStart(4, '0')}`);
    db.prepare('INSERT INTO chunks VALUES (?, 1, ?)').run(id, text);
  });
  return db;
}

// Every line of every chunk, with no narrowing at all.
const everyLine = (chunks) => chunks.flatMap((text, id) => text.split(/\r?\n/).map((line, index) => ({ path: `f${String(id).padStart(4, '0')}`, line: index + 1, text: line })));
const keys = (hits) => hits.map((hit) => `${hit.path}:${hit.line}`);
const chunks = Array.from({ length: 300 }, () => Array.from({ length: 1 + random(4) }, () => word(random(30))).join(pick(['\n', '\r\n'])));

test('--exact finds the lines that lower() and instr() found', async () => {
  const { exactMatches } = await loadSource('context/lookup.ts');
  const db = indexOf([...chunks, 'x'.repeat(1500), '100% _done_ \\o/']);
  // What the SQL used to keep: ASCII needles were prefiltered with lower(), others were compared in JS alone.
  const oracle = (needle) => {
    const ascii = [...needle].every((char) => char.charCodeAt(0) <= 0x7f);
    const kept = db.prepare('SELECT f.path AS path, c.safe_text AS safeText FROM files f JOIN chunks c ON c.file_id = f.id WHERE ? IS NULL OR instr(lower(c.safe_text), lower(?)) > 0 ORDER BY f.path').all(ascii ? needle : null, needle);
    return kept.flatMap(({ path, safeText }) => safeText.split(/\r?\n/).flatMap((line, index) => (line.toLocaleLowerCase().includes(needle.toLocaleLowerCase()) ? [`${path}:${index + 1}`] : [])));
  };
  const needles = ['%', '_', '\\', '100%', '_done_', '\\o/', 'x'.repeat(1200), '\u212a', '\u00c9', ...Array.from({ length: 800 }, () => word(1 + random(4)))];
  for (const needle of needles) assert.deepEqual(keys(exactMatches(db, 'r', needle)), oracle(needle), JSON.stringify(needle));
  db.close();
});

test('indexed text cannot hold NUL, where LIKE would stop reading', async () => {
  const { readCandidate } = await loadSource('indexer/walker.ts');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'cairn-nul-'));
  try {
    await writeFile(join(dir, 'a.ts'), 'before\0after\n');
    assert.equal((await readCandidate(join(dir, 'a.ts'), 'a.ts', { mtimeMs: 0, size: 13 })).skipped, 'binary');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('--regex finds every line the pattern matches, with or without a required literal', async () => {
  const { exactMatches, requiredLiteral, searchPattern } = await loadSource('context/lookup.ts');
  // U+017F and U+212A match s and k only under the u or v flag. The prefilter relies on neither being set.
  assert.equal(searchPattern('a').flags, 'i');
  for (const [pattern, literal] of [['retryRequest', 'retryRequest'], ['abc?def', 'def'], ['abc+def', 'abc'], ['a\\.b_c%', 'a.b_c%'], ['\\x41bcd', null], ['foo\\d+bar', 'foo'], ['foo|bar', null], ['(abc)?', null], ['abc{0}', null], ['ab.cd', null]]) {
    assert.equal(requiredLiteral(searchPattern(pattern).source), literal, pattern);
  }
  // Fewer chunks than above and a long limit: thousands of searches, on a machine that may be running every other test.
  const lines = [...chunks.slice(0, 60), 'ask a\u017fk \u212a', 'foo12bar abccdef abdef', 'A.B_C% x/y \\z', 'Abcd \u0041 kkk {0} ab{,2}'];
  const db = indexOf(lines);
  const atoms = [...PIECES.filter((piece) => !'\\.'.includes(piece)), 'abc', 'foo', 'ask', '\\.', '\\\\', '\\/', '\\-', '\\d', '\\w', '\\s', '\\b', '\\B', '\\x41', '\\u0041', '\\u212a', '\\u017f', '\\k', '\\c', '\\1', '\\0', '\\_', '\\ ', '.', '*', '+', '?', '*?', '{2}', '{0,}', '{', '}', '(', ')', '[', ']', '[ab]', '|', '\\|', '^', '$'];
  let checked = 0, narrowed = 0;
  for (let round = 0; round < 3000; round++) {
    const text = Array.from({ length: 1 + random(7) }, () => pick(atoms)).join('');
    let pattern;
    try { pattern = searchPattern(text); } catch { continue; }
    const expected = everyLine(lines).filter((entry) => pattern.test(entry.text));
    assert.deepEqual(keys(exactMatches(db, 'r', text, { regex: true, maxMs: 60_000 })), keys(expected), JSON.stringify(text));
    checked++;
    if (requiredLiteral(pattern.source) !== null && expected.length) narrowed++;
  }
  assert.ok(checked > 1000 && narrowed > 25, `${checked} patterns, ${narrowed} narrowed with a match`);
  db.close();
});
