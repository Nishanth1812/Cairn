// A patched index must equal a fresh full build of the same tree: ids aside, table for table and token for token.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import Database from 'better-sqlite3';
import { loadSource } from './sourceModule.mjs';

let indexer, migrator;
before(async () => { [indexer, migrator] = await Promise.all([loadSource('indexer/indexer.ts'), loadSource('storage/migrator.ts')]); });
const roots = [];
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), 'cairn-patch-'));
  roots.push(root);
  let clock = 1_700_000_000;
  const write = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
    clock += 10; // the walk tells a change by time and size, so no two writes may share a time
    utimesSync(join(root, path), clock, clock);
  };
  for (const [path, content] of Object.entries(files)) write(path, content);
  return { root, write, remove: (path) => rmSync(join(root, path)), rename: (from, to) => { mkdirSync(dirname(join(root, to)), { recursive: true }); renameSync(join(root, from), join(root, to)); } };
}

function database(root) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrator.migrate(db);
  db.prepare("INSERT INTO repositories (id, root_path, display_name, created_at, last_seen_at) VALUES ('r', ?, 'r', 'now', 'now')").run(root);
  return db;
}

// Every indexed row, with ids replaced by what they stand for.
function dump(db) {
  const symbol = (alias) => `(SELECT f.path || ':' || x.start_line || ':' || x.name || ':' || (SELECT COUNT(*) FROM symbols y WHERE y.file_id = x.file_id AND y.name = x.name AND (y.start_line, y.id) < (x.start_line, x.id)) FROM symbols x JOIN files f ON f.id = x.file_id WHERE x.id = ${alias})`;
  db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS temp.terms USING fts5vocab(main, chunk_fts, instance)");
  const rows = (sql) => db.prepare(sql).raw().all().map((row) => JSON.stringify(row)).sort();
  return {
    files: rows('SELECT path, content_hash, size_bytes, language FROM files'),
    symbols: rows('SELECT f.path, s.name, s.kind, s.start_line, s.end_line FROM symbols s JOIN files f ON f.id = s.file_id'),
    chunks: rows('SELECT f.path, c.ordinal, c.start_line, c.end_line, c.safe_text, c.search_extra, c.token_estimate FROM chunks c JOIN files f ON f.id = c.file_id'),
    edges: rows(`SELECT ${symbol('e.source_symbol_id')}, ${symbol('e.target_symbol_id')}, e.target_text, e.kind FROM edges e`),
    references: rows('SELECT f.path, r.identifier, r.line, r.group_name, r.symbol_kind, r.reference_kind, r.specifier FROM reference_sites r JOIN files f ON f.id = r.file_id'),
    terms: rows('SELECT f.path, c.ordinal, t.term, t.col, t."offset" FROM temp.terms t JOIN chunks c ON c.id = t.doc JOIN files f ON f.id = c.file_id'),
  };
}

/** A tree with a patched index, and `check()` to patch it again and compare it with a build from nothing. */
async function patched(files) {
  const work = tree(files), db = database(work.root);
  const first = await indexer.indexRepository(db, 'r', work.root);
  const check = async (step) => {
    const summary = await indexer.indexRepositoryLocked(db, 'r', work.root, { patchSmall: true });
    assert.equal(summary.generationId, first.generationId, `${step}: the change was not patched in place`);
    const fresh = database(work.root);
    await indexer.indexRepository(fresh, 'r', work.root);
    const got = dump(db), want = dump(fresh);
    for (const table of Object.keys(want)) assert.deepEqual(got[table], want[table], `${step}: ${table}`);
    fresh.close();
  };
  return { ...work, db, check };
}

// More than 50 files, the size above which a patch once skipped the callers of common names.
const filler = Object.fromEntries(Array.from({ length: 52 }, (_, i) => [`filler/f${i}.ts`, `export const filler${i} = ${i};\n`]));
const fn = (name, body = 'return 1;') => `export function ${name}() {\n  ${body}\n}\n`;
const calls = (name, ...called) => fn(name, called.map((other) => `${other}();`).join('\n  '));

test('a patch equals a full build through renames, skipped files, same-line symbols and the edge cap', async () => {
  const many = Array.from({ length: 120 }, (_, i) => `target${i}`);
  const index = await patched({
    ...filler,
    'src/store.ts': fn('get') + fn('open') + fn('helper'),
    'src/other.ts': fn('helper'),
    'src/use.ts': calls('useStore', 'get', 'open', 'helper', 'tie'),
    'src/ties.ts': 'export function tie() { return 1; } export function tie() { return 2; }\n',
    'src/targets.ts': many.map((name) => fn(name)).join(''),
    'src/cap.ts': calls('everything', ...many, 'get'),
  });
  index.write('src/store.ts', fn('get', 'return 2;') + fn('open') + fn('helper'));
  await index.check('a body edit under a common name');
  index.write('src/ties.ts', 'export function tie() { return 3; } export function tie() { return 4; }\n');
  await index.check('same-named symbols on one line');
  index.write('src/targets.ts', `\n${many.map((name) => fn(name)).join('')}`);
  await index.check('targets of a source at the edge cap');
  index.rename('src/store.ts', 'src/deep/store.ts');
  await index.check('a renamed file');
  index.write('src/deep/store.ts', 'binary\0');
  await index.check('a file that becomes binary');
  index.write('src/deep/store.ts', fn('get') + fn('helper'));
  await index.check('a skipped file that comes back');
  index.write('src/deep/store.ts', 'x'.repeat(2 * 1024 * 1024 + 1));
  await index.check('a file that becomes oversize');
  index.write('src/deep/store.ts', fn('get') + fn('helper'));
  index.remove('src/other.ts');
  await index.check('a deleted file whose symbol is still defined elsewhere');
});

test('a patch finds every mention the full-text index must see: _, $, digits and non-ASCII neighbours', async () => {
  const names = ['snake_case_name', '_private', '$el', 'a$b', '_', '$', 'v2', 'px', 'init'];
  const index = await patched({
    ...filler,
    'src/use.ts': [
      calls('plain', ...names),
      '// 10px 2v2 调用init方法 init\u0301x \ue001init éinit init_ _init px\u00e9',
      `export const long = '${'camelCaseWord '.repeat(400)}';\n${calls('last', 'init')}`,
    ].join('\n'),
    'src/glued.ts': calls('glued', 'x') + '// 10px 0v2 \u65e5init a$b_c snake_case_name2\nconst w = 10px + 调用init方法;\n',
  });
  for (const [step, name] of names.entries()) {
    index.write(`src/def${step}.ts`, fn(name));
    await index.check(`${name} becomes defined`);
  }
  for (const [step, name] of names.entries()) {
    index.remove(`src/def${step}.ts`);
    await index.check(`${name} stops being defined`);
  }
});

test('a name beside an emoji newer than SQLite is linked the same by a patch and a full build', async () => {
  const index = await patched({ ...filler, 'src/view.tsx': 'export function view() {\n  return <p>\u{1F9E0}init \u{201C}open\u{201D} run\u{2014}stop</p>;\n}\n' });
  // `init` alone first: any other name the view mentions would get the view recomputed and hide a missed one.
  index.write('src/init.ts', fn('init'));
  await index.check('the name beside the emoji becomes defined');
  index.write('src/more.ts', fn('open') + fn('run') + fn('stop'));
  await index.check('the names beside punctuation become defined');
  const linked = index.db.prepare('SELECT DISTINCT identifier FROM reference_sites ORDER BY identifier').pluck().all();
  for (const name of ['open', 'run', 'stop']) assert.ok(linked.includes(name), `${name} beside long-established punctuation is still found`);
});

test('every character that ends a word also ends a full-text token', async () => {
  const { WORD } = await loadSource('core/referenceSites.ts');
  const db = new Database(':memory:');
  db.exec("CREATE VIRTUAL TABLE t USING fts5(x, tokenize='porter unicode61 remove_diacritics 2'); CREATE VIRTUAL TABLE v USING fts5vocab(t, instance)");
  const insert = db.prepare('INSERT INTO t(rowid, x) VALUES (?, ?)');
  const separators = [];
  db.transaction(() => {
    for (let code = 0; code <= 0x10ffff; code++) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const text = `zq${String.fromCodePoint(code)}xv`;
      if (text.match(WORD).length !== 2) continue;
      separators.push(code);
      insert.run(code + 1, text);
    }
  })();
  const split = new Set(db.prepare("SELECT doc FROM v WHERE term IN ('zq','xv') GROUP BY doc HAVING COUNT(DISTINCT term) = 2").pluck().all());
  assert.deepEqual(separators.filter((code) => !split.has(code + 1)).map((code) => code.toString(16)), []);
  db.close();
});

test('a patch equals a full build over random edit sequences', async () => {
  let seed = 1234;
  const random = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const pick = (items) => items[random(items.length)];
  const names = ['get', 'id', 'load', 'save', 'render', '_', '$', 'a_b', 'n1', 'parse'];
  const content = () => Array.from({ length: random(5) }, () => {
    const body = Array.from({ length: random(4) }, () => `${pick(names)}();`).join(' ');
    return pick([`export function ${pick(names)}() { ${body} }\n`, `export class ${pick(names)} {\n  ${pick(names)}() {\n    ${body}\n  }\n}\n`, `${body}\n// ${pick(names)}\n`, `import { ${pick(names)} } from './m${random(6)}';\nexport * from './m${random(6)}';\n`]);
  }).join('');
  const paths = Array.from({ length: 12 }, (_, i) => `${pick(['', 'a/', 'a/b/', 'c/'])}m${i}.ts`);
  const present = new Set(paths.slice(0, 8));
  const index = await patched({ ...filler, ...Object.fromEntries([...present].map((path) => [path, content()])) });
  for (let step = 0; step < 60; step++) {
    const done = [];
    for (let edit = random(3); edit >= 0; edit--) {
      const path = pick(paths), kind = present.has(path) ? pick(['edit', 'edit', 'edit', 'delete', 'binary', 'rename']) : 'edit';
      const free = paths.find((other) => !present.has(other));
      if (kind === 'delete') { index.remove(path); present.delete(path); }
      else if (kind === 'rename' && free) { index.rename(path, free); present.delete(path); present.add(free); }
      else { index.write(path, kind === 'binary' ? '\0' : content()); present.add(path); }
      done.push(`${kind} ${path}`);
    }
    await index.check(`step ${step} (${done.join(', ')})`);
  }
});
