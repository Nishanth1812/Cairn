// Black-box test of the daily maintenance job on synthetic stale state in an isolated state directory.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { stateDbPath } from './stateDb.mjs';

const BIN = resolve('dist/context.js');
const home = mkdtempSync(join(tmpdir(), 'cairn-home-'));
const env = { ...process.env, CLAUDE_CODE_SESSION_ID: undefined, HOME: home, USERPROFILE: home, APPDATA: join(home, 'r'), LOCALAPPDATA: join(home, 'l'), XDG_CONFIG_HOME: join(home, 'c'), XDG_STATE_HOME: join(home, 's'), XDG_CACHE_HOME: join(home, 'k') };
const dbPath = stateDbPath(home);
const stateDir = dirname(dbPath);
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days) => new Date(Date.now() - days * DAY).toISOString();
const sha1 = (text) => createHash('sha1').update(text).digest('hex');
const maintain = () => spawnSync('node', ['--no-warnings', BIN, 'hook', 'maintenance'], { env, encoding: 'utf8' });
const age = (path, days) => utimesSync(path, new Date(Date.now() - days * DAY), new Date(Date.now() - days * DAY));
const writeOld = (name, days, text = 'x') => { const path = join(stateDir, name); writeFileSync(path, text); age(path, days); return path; };

before(() => {
  mkdirSync(join(home, 't'), { recursive: true });
  assert.equal(spawnSync('node', ['--no-warnings', BIN, 'init'], { env, encoding: 'utf8' }).status, 0);
  const db = new Database(dbPath);
  try {
    db.prepare("INSERT INTO repositories (id, root_path, display_name, created_at, last_seen_at) VALUES ('repo-maint', '/tmp/maint', 'maint', 'now', 'now')").run();
    const insertCall = db.prepare('INSERT INTO tool_calls (repo_id, tool, returned_tokens, ms, observed_at, session) VALUES (?, ?, 1, NULL, ?, ?)');
    insertCall.run('repo-maint', 'search', daysAgo(200), 'old-session-');
    insertCall.run('repo-maint', 'search', daysAgo(1), 'new-session-');
    const insertFeedback = db.prepare('INSERT INTO lookup_feedback (repo_id, session, kind, query, note, observed_at, returned, resolved_at) VALUES (?, NULL, ?, ?, ?, ?, NULL, ?)');
    insertFeedback.run('repo-maint', 'miss', 'old-resolved', 'old and resolved', daysAgo(200), daysAgo(199));
    insertFeedback.run('repo-maint', 'miss', 'old-open', 'old but still open', daysAgo(200), null);
    db.prepare("INSERT INTO tasks (id, repo_id, title, status, created_at, updated_at) VALUES ('task-maint', 'repo-maint', 'maintenance', 'active', 'now', 'now')").run();
    const changedFiles = Array.from({ length: 500 }, (_, index) => `src/generated/module-${index}.ts`);
    const payload = { taskId: 'task-maint', workingTreeFingerprint: 'fp', objective: '', status: 'active', findings: [], decisions: [JSON.stringify({ branch: 'main', changedFiles, lastCommit: 'abc' })], verification: [], nextAction: '' };
    db.prepare("INSERT INTO checkpoints (id, task_id, schema_version, revision, working_tree_fingerprint, payload_json, created_at) VALUES ('checkpoint-maint', 'task-maint', 1, NULL, 'fp', ?, 'now')").run(JSON.stringify(payload));
  } finally { db.close(); }
  writeOld('weft.db.corrupt-2026-01-01T00-00-00-000Z', 300, 'oldest backup');
  writeOld('weft.db.corrupt-2026-01-01T00-00-00-000Z-wal', 300, 'oldest backup wal');
  writeOld('weft.db.corrupt-2026-01-02T00-00-00-000Z', 300, 'second backup');
  writeOld('weft.db.corrupt-2026-01-03T00-00-00-000Z', 300, 'newest backup');
  writeOld(`weft.db.${sha1('gone-repo')}.background.lock`, 3, JSON.stringify({ pid: 999991, at: 0 }));
  writeOld(`weft.db.${sha1('live-repo')}.background.lock`, 3, JSON.stringify({ pid: process.pid, at: 0 }));
  mkdirSync(join(stateDir, 'sweep-gate'), { recursive: true });
  writeOld(join('sweep-gate', 'stale.json'), 10, '{}');
  writeOld(join('sweep-gate', 'fresh.json'), 1, '{}');
  writeOld(`hook-head-${sha1('unregistered')}`, 0, 'abc');
  writeOld(`hook-head-${sha1('repo-maint')}`, 0, 'def');
});
after(() => { rmSync(home, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); });

test('the daily job prunes stale telemetry, caps oversized checkpoints, and tidies the state folder', () => {
  const result = maintain();
  assert.equal(result.status, 0, result.stderr);
  const db = new Database(dbPath, { readonly: true });
  try {
    assert.deepEqual(db.prepare('SELECT session FROM tool_calls ORDER BY id').all().map((row) => row.session), ['new-session-']);
    assert.deepEqual(db.prepare('SELECT query FROM lookup_feedback ORDER BY id').all().map((row) => row.query), ['old-open'], 'resolved reports age out, open ones stay');
    const details = JSON.parse(JSON.parse(db.prepare("SELECT payload_json AS p FROM checkpoints WHERE id = 'checkpoint-maint'").get().p).decisions[0]);
    assert.equal(details.changedFiles.length, 200);
    assert.equal(details.changedCount, 500, 'the true count is kept');
  } finally { db.close(); }
  const names = readdirSync(stateDir);
  assert.equal(names.includes('weft.db.corrupt-2026-01-01T00-00-00-000Z'), false, 'oldest corrupt backup removed');
  assert.equal(names.includes('weft.db.corrupt-2026-01-01T00-00-00-000Z-wal'), false, 'its wal removed with it');
  assert.ok(names.includes('weft.db.corrupt-2026-01-02T00-00-00-000Z') && names.includes('weft.db.corrupt-2026-01-03T00-00-00-000Z'), 'the newest two backups kept');
  assert.equal(names.some((name) => name.includes(sha1('gone-repo'))), false, 'stale lock of a dead process removed');
  assert.ok(names.some((name) => name.includes(sha1('live-repo'))), 'a lock held by a live process is kept');
  assert.equal(existsSync(join(stateDir, 'sweep-gate', 'stale.json')), false);
  assert.ok(existsSync(join(stateDir, 'sweep-gate', 'fresh.json')), 'recent sweep-gate files are kept');
  assert.equal(names.includes(`hook-head-${sha1('unregistered')}`), false, 'head marker of an unregistered repo removed');
  assert.ok(names.includes(`hook-head-${sha1('repo-maint')}`), 'head marker of a registered repo kept');
});

test('the job runs at most once a day', () => {
  const db = new Database(dbPath);
  try { db.prepare("INSERT INTO tool_calls (repo_id, tool, returned_tokens, ms, observed_at, session) VALUES ('repo-maint', 'search', 1, NULL, ?, 'later-')").run(daysAgo(200)); } finally { db.close(); }
  assert.equal(maintain().status, 0);
  const check = new Database(dbPath, { readonly: true });
  try { assert.equal(check.prepare("SELECT COUNT(*) AS n FROM tool_calls WHERE session = 'later-'").get().n, 1, 'not due yet, so not pruned'); } finally { check.close(); }
  assert.ok(JSON.parse(readFileSync(join(stateDir, 'maintenance.json'), 'utf8')).lastRunAt > 0);
});
