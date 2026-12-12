// Hardening tests for the OpenCode reader: redaction of every text field, per-session schema
// choice in a mixed v1/v2 database, JSON-side extraction of tool output, private snapshot cleanup,
// and ranged reads. Every database is synthetic and built here in a temp directory. The CLI test
// runs the built CLI with its data root forced into that temp directory.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { compileOptimizeModules, importBuilt, repoRoot } from './optimize-helpers.mjs';

process.env.SQLITE_USE_URI ??= '1';
const Database = (await import('better-sqlite3')).default;
const buildDir = compileOptimizeModules(['src/cairn/optimize/opencodeTranscript.ts']);
process.on('exit', () => rmSync(buildDir, { recursive: true, force: true }));
const { readOpenCodeDatabase } = await importBuilt(buildDir, 'optimize/opencodeTranscript.js');

const CANARY = 'super-secret-canary-oc-hard-555';
const T0 = Date.parse('2026-11-01T10:00:00.000Z');
const LARGE = 'L'.repeat(25_000);

function tempHome() {
  const home = mkdtempSync(join(tmpdir(), 'cairn-opencode-hard-'));
  const dataDir = join(home, '.local', 'share', 'opencode');
  mkdirSync(dataDir, { recursive: true });
  return { home, dbPath: join(dataDir, 'opencode.db') };
}

const V1_SCHEMA = `
  CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, slug TEXT NOT NULL, directory TEXT NOT NULL, title TEXT NOT NULL, version TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
  CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);`;
const V2_SCHEMA = `
  CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, directory TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
  CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));`;

// A v1 session: message tokens plus tool parts. Parts reuse one v1 shape: tool/state/input/output.
function addV1Session(db, id, directory, rows) {
  db.prepare('INSERT INTO session VALUES (?,?,?,?,?,?,?,?)').run(id, 'proj', 'slug', directory, 'fixture', '1.0.0', T0, T0 + 60000);
  let offset = 0;
  for (const row of rows) {
    offset += 1000;
    db.prepare('INSERT INTO message VALUES (?,?,?,?,?)').run(`${id}_m${offset}`, id, T0 + offset, T0 + offset, JSON.stringify({ role: 'assistant', providerID: 'test', modelID: 'v1-model', tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } } }));
    for (const [index, part] of row.parts.entries()) {
      db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)').run(`${id}_p${offset}_${index}`, `${id}_m${offset}`, id, T0 + offset, T0 + offset, JSON.stringify(part));
    }
  }
}

function toolPartV1(tool, input, output, status = 'completed') {
  return { type: 'tool', tool, callID: `c${Math.random()}`, state: { status, input, output } };
}

function buildMixedDatabase(dbPath) {
  const db = new Database(dbPath);
  db.pragma('journal_mode = DELETE');
  db.exec(V1_SCHEMA + V2_SCHEMA);
  // Session only in v1 (the mixed database also holds v2 tables).
  addV1Session(db, 'ses_v1only', 'C:\\repos\\demo', [
    { parts: [toolPartV1('read', { filePath: 'C:\\repos\\demo\\src\\app.ts' }, 'app v1')] },
    { parts: [toolPartV1('read', { filePath: 'C:\\repos\\demo\\src\\app.ts' }, 'app v1')] },
  ]);
  // Session only in v2.
  db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?)').run('ses_v2only', 'proj', 'C:\\repos\\demo', T0, T0 + 1000);
  db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)').run('msg_v2', 'ses_v2only', 'assistant', 1, T0, JSON.stringify({ type: 'assistant', model: { id: 'v2-model', providerID: 'test' }, tokens: { input: 7, output: 3, reasoning: 1, cache: { read: 2, write: 4 } } }));
  db.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?)').run('msg_v2', 'ses_v2only', 0, 'tool', 'call1', JSON.stringify({ type: 'tool', name: 'grep', state: { status: 'completed', input: { pattern: 'needle' }, content: [{ type: 'text', text: LARGE }] } }));
  // Session with no rows in either schema.
  db.prepare('INSERT INTO session VALUES (?,?,?,?,?,?,?,?)').run('ses_empty', 'proj', 'slug', 'C:\\repos\\demo', 'empty', '1.0.0', T0, T0);
  db.close();
}

test('no OpenCode text field leaks a secret-looking path, pattern, include or output label (JSON and text)', () => {
  const { home, dbPath } = tempHome();
  try {
    const db = new Database(dbPath);
    db.pragma('journal_mode = DELETE');
    db.exec(V1_SCHEMA);
    addV1Session(db, 'ses_secret', `C:\\repos\\demo\\token=${CANARY}`, [
      { parts: [toolPartV1('read', { filePath: `C:\\repos\\demo\\token=${CANARY}.txt` }, 'synthetic a'), ] },
      { parts: [toolPartV1('read', { filePath: `C:\\repos\\demo\\token=${CANARY}.txt` }, 'synthetic a')] },
      { parts: [toolPartV1('grep', { pattern: `token=${CANARY}`, path: `C:\\repos\\demo\\token=${CANARY}`, include: `*token=${CANARY}*` }, 'match')] },
      { parts: [toolPartV1('grep', { pattern: `token=${CANARY}`, path: `C:\\repos\\demo\\token=${CANARY}`, include: `*token=${CANARY}*` }, 'match')] },
      { parts: [toolPartV1('read', { filePath: `C:\\repos\\demo\\token=${CANARY}-big.txt` }, LARGE)] },
      { parts: [toolPartV1('bash', { command: `PASSWORD=${CANARY} npm test` }, LARGE)] },
    ]);
    db.close();
    const run = spawnSync(process.execPath, [resolve(repoRoot, 'bin', 'cairn.mjs'), 'optimize', 'audit', '--host', 'opencode', '--consent', '--json', '--home', home], {
      encoding: 'utf8',
      env: { ...process.env, XDG_DATA_HOME: '', OPENCODE_DB: '', HOME: home, USERPROFILE: home },
    });
    assert.equal(run.status, 0, run.stderr);
    const textRun = spawnSync(process.execPath, [resolve(repoRoot, 'bin', 'cairn.mjs'), 'optimize', 'audit', '--host', 'opencode', '--consent', '--home', home], {
      encoding: 'utf8',
      env: { ...process.env, XDG_DATA_HOME: '', OPENCODE_DB: '', HOME: home, USERPROFILE: home },
    });
    assert.equal(textRun.status, 0, textRun.stderr);
    for (const output of [run.stdout, run.stderr, textRun.stdout, textRun.stderr]) {
      assert.ok(!output.includes(CANARY), 'OpenCode audit output must never contain the canary');
    }
    const report = JSON.parse(run.stdout).data;
    assert.ok(report.opportunities.repeatedReads.length >= 1, 'the redacted read is still reported');
    assert.ok(report.opportunities.repeatedSearches.length >= 1, 'the redacted search is still reported');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('reader output redacts paths, patterns, includes and large-output targets before the audit sees them', async () => {
  const { home, dbPath } = tempHome();
  try {
    const db = new Database(dbPath);
    db.pragma('journal_mode = DELETE');
    db.exec(V1_SCHEMA);
    addV1Session(db, 'ses_r', `C:\\repos\\demo`, [
      { parts: [toolPartV1('read', { filePath: `C:\\repos\\demo\\token=${CANARY}.txt` }, 'a')] },
      { parts: [toolPartV1('read', { filePath: `C:\\repos\\demo\\token=${CANARY}.txt` }, 'a')] },
      { parts: [toolPartV1('grep', { pattern: `token=${CANARY}`, include: `*token=${CANARY}*` }, 'm')] },
      { parts: [toolPartV1('grep', { pattern: `token=${CANARY}`, include: `*token=${CANARY}*` }, 'm')] },
      { parts: [toolPartV1('read', { filePath: `C:\\repos\\demo\\token=${CANARY}-big.txt` }, LARGE)] },
    ]);
    db.close();
    const summary = await readOpenCodeDatabase(dbPath, {});
    const text = JSON.stringify(summary.sessions);
    assert.ok(!text.includes(CANARY), 'the reader must not retain the canary in any session field');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a v1-only session in a mixed v1+v2 database is read with v1, and a session with no rows is flagged', async () => {
  const { home, dbPath } = tempHome();
  try {
    buildMixedDatabase(dbPath);
    const summary = await readOpenCodeDatabase(dbPath, {});
    const byId = new Map(summary.sessions.map((session) => [session.sessionId, session]));
    const v1 = byId.get('ses_v1only');
    assert.equal(v1.schema, 'v1');
    assert.equal(v1.messages, 2, 'the v1-only session must not be read as zero messages');
    assert.equal(v1.toolCalls, 2);
    assert.deepEqual(v1.usage, { inputTokens: 20, outputTokens: 4, cacheReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0 });
    assert.equal(v1.reads[0]?.reads, 2);
    const v2 = byId.get('ses_v2only');
    assert.equal(v2.schema, 'v2');
    assert.deepEqual(v2.usage, { inputTokens: 7, outputTokens: 3, cacheReadTokens: 2, cacheCreationTokens: 4, reasoningTokens: 1 });
    assert.equal(v2.largeOutputCount, 1);
    const empty = byId.get('ses_empty');
    assert.equal(empty.yieldedNothing, true);
    assert.equal(empty.usage, null);
    assert.ok(summary.limitations.some((line) => line.includes('no message or part rows') && line.includes('ses_empty')), 'an empty session must be reported as a limitation');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('large tool outputs are measured without loading whole sessions: the output lengths match exactly', async () => {
  const { home, dbPath } = tempHome();
  try {
    const db = new Database(dbPath);
    db.pragma('journal_mode = DELETE');
    db.exec(V2_SCHEMA);
    db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?)').run('ses_big', 'proj', 'C:\\repos\\demo', T0, T0);
    const texts = ['x'.repeat(21_000), 'y'.repeat(30_000)];
    texts.forEach((text, index) => {
      db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)').run(`m${index}`, 'ses_big', 'assistant', index + 1, T0 + index, JSON.stringify({ type: 'assistant', model: { id: 'm', providerID: 'p' } }));
      db.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?)').run(`m${index}`, 'ses_big', 0, 'tool', `c${index}`, JSON.stringify({ type: 'tool', name: 'bash', state: { status: 'completed', input: { command: 'npm test' }, content: [{ type: 'text', text }] } }));
    });
    db.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?)').run('m1', 'ses_big', 1, 'text', null, JSON.stringify({ type: 'text', text: 'z'.repeat(100_000) }));
    db.close();
    const summary = await readOpenCodeDatabase(dbPath, {});
    const session = summary.sessions.find((entry) => entry.sessionId === 'ses_big');
    assert.equal(session.largeOutputCount, 2);
    assert.equal(session.largeOutputChars, texts[0].length + texts[1].length);
    assert.equal(session.toolResultChars, texts[0].length + texts[1].length);
    assert.equal(session.parts, 3, 'non-tool parts are counted as parts without loading their text');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('ranged reads of one file are one version until the file is edited; ranged reads are reported separately', async () => {
  const { home, dbPath } = tempHome();
  try {
    const db = new Database(dbPath);
    db.pragma('journal_mode = DELETE');
    db.exec(V1_SCHEMA);
    const file = 'C:\\repos\\demo\\src\\app.ts';
    const ranged = (offset) => ({ parts: [toolPartV1('read', { filePath: file, offset, limit: 20 }, `lines from ${offset}`)] });
    const rows = [];
    for (let index = 0; index < 10; index++) rows.push(ranged(index * 20));
    rows.push({ parts: [toolPartV1('edit', { filePath: file, oldString: 'a', newString: 'b' }, 'edited')] });
    for (let index = 0; index < 3; index++) rows.push(ranged(index * 20 + 500));
    addV1Session(db, 'ses_ranged', 'C:\\repos\\demo', rows);
    db.close();
    const summary = await readOpenCodeDatabase(dbPath, {});
    const read = summary.sessions[0].reads.find((entry) => entry.path.toLowerCase().includes('app.ts'));
    assert.equal(read.reads, 13);
    assert.equal(read.rangedReads, 13);
    assert.equal(read.versions, 2, 'ten ranged reads are one version; an edit starts a second one');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a snapshot-backed read removes orphaned snapshots older than an hour and leaves its own directory clean', async () => {
  const { home, dbPath } = tempHome();
  const scratch = mkdtempSync(join(tmpdir(), 'cairn-opencode-temp-'));
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
  // The snapshot is written under the temp directory; point it at a private one for this test.
  process.env.TMPDIR = scratch;
  process.env.TEMP = scratch;
  process.env.TMP = scratch;
  let writer;
  try {
    const staleDir = join(scratch, 'cairn-opencode-snap-stale-orphan');
    const freshDir = join(scratch, 'cairn-opencode-snap-fresh-live');
    const unrelatedDir = join(scratch, 'not-ours-old');
    for (const dir of [staleDir, freshDir, unrelatedDir]) mkdirSync(dir);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(staleDir, twoHoursAgo, twoHoursAgo);
    utimesSync(unrelatedDir, twoHoursAgo, twoHoursAgo);
    // A WAL database with its writer still open has a -wal sidecar, which forces the snapshot path.
    writer = new Database(dbPath);
    writer.pragma('journal_mode = WAL');
    writer.exec(V1_SCHEMA);
    addV1Session(writer, 'ses_snap', 'C:\\repos\\demo', [{ parts: [toolPartV1('read', { filePath: 'C:\\repos\\demo\\a.ts' }, 'a')] }]);
    const summary = await readOpenCodeDatabase(dbPath, {});
    assert.equal(summary.sessions[0].messages, 1);
    assert.equal(existsSync(staleDir), false, 'an orphaned snapshot older than one hour must be removed');
    assert.equal(existsSync(freshDir), true, 'a recent snapshot directory is left alone');
    assert.equal(existsSync(unrelatedDir), true, 'directories without the snapshot prefix are never touched');
    const leftovers = readdirSync(scratch).filter((name) => name.startsWith('cairn-opencode-snap-') && name !== 'cairn-opencode-snap-fresh-live');
    assert.deepEqual(leftovers, [], 'the reader removes its own snapshot once the read finishes');
  } finally {
    writer?.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(scratch, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

