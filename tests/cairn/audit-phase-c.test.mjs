// Regression tests for Phase C: repo-scoped FTS5, chunk-level FTS delete/update triggers,
// populated pre-v11/v11/v15 -> v17 migration fixtures, repos unregister cascade + FTS integrity,
// and incremental auto-vacuum reporting.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { cliFixture } from './cliFixture.mjs';
import { loadSource } from './sourceModule.mjs';

test('populated v1 database upgrades cleanly through v17 preserving repos, files, chunks, FTS and triggers (TEST-02, TEST-08)', async () => {
  const { migrate } = await loadSource('storage/migrator.ts');
  const { searchChunks } = await loadSource('context/search.ts');
  const dir = mkdtempSync(join(tmpdir(), 'cairn-mig-v1-'));
  try {
    const dbPath = join(dir, 'v1.db');
    const db = new Database(dbPath);
    try {
      // Seed a realistic v1 schema + populated repo, generation, file, symbol, and chunk.
      db.exec(`
        CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL, checksum TEXT NOT NULL);
        CREATE TABLE repositories (id TEXT PRIMARY KEY, root_path TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, config_json TEXT NOT NULL DEFAULT '{}');
        CREATE TABLE repo_config_overrides (repo_id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE, config_json TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE index_generations (id INTEGER PRIMARY KEY AUTOINCREMENT, repo_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE, fingerprint TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, completed_at TEXT, UNIQUE(repo_id, fingerprint));
        CREATE TABLE repo_index_state (repo_id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE, active_generation INTEGER REFERENCES index_generations(id), schema_version INTEGER NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE files (id INTEGER PRIMARY KEY AUTOINCREMENT, repo_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE, generation_id INTEGER NOT NULL REFERENCES index_generations(id) ON DELETE CASCADE, path TEXT NOT NULL, content_hash TEXT NOT NULL, mtime_ms INTEGER NOT NULL, size_bytes INTEGER NOT NULL, language TEXT, parser_id TEXT, indexed_at TEXT NOT NULL, UNIQUE(generation_id, path));
        CREATE INDEX idx_files_lookup ON files(repo_id, path);
        CREATE TABLE symbols (id INTEGER PRIMARY KEY AUTOINCREMENT, file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE, name TEXT NOT NULL, kind TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, parent_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE);
        CREATE INDEX idx_symbols_name ON symbols(name);
        CREATE TABLE edges (source_symbol_id INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE, target_symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE, target_text TEXT, kind TEXT NOT NULL, confidence REAL NOT NULL, PRIMARY KEY(source_symbol_id, target_symbol_id, target_text, kind));
        CREATE TABLE chunks (id INTEGER PRIMARY KEY AUTOINCREMENT, file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE, ordinal INTEGER NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, content_hash TEXT NOT NULL, safe_text TEXT NOT NULL, token_estimate INTEGER NOT NULL, UNIQUE(file_id, ordinal));
        CREATE VIRTUAL TABLE chunk_fts USING fts5(safe_text, content='chunks', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
        CREATE TRIGGER chunks_ai AFTER INSERT ON chunks BEGIN INSERT INTO chunk_fts(rowid, safe_text) VALUES (new.id, new.safe_text); END;
        CREATE TRIGGER chunks_ad AFTER DELETE ON chunks BEGIN INSERT INTO chunk_fts(chunk_fts, rowid, safe_text) VALUES('delete', old.id, old.safe_text); END;
        CREATE TRIGGER chunks_au AFTER UPDATE ON chunks BEGIN INSERT INTO chunk_fts(chunk_fts, rowid, safe_text) VALUES('delete', old.id, old.safe_text); INSERT INTO chunk_fts(rowid, safe_text) VALUES (new.id, new.safe_text); END;
        CREATE TABLE tasks (id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE, title TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE checkpoints (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, schema_version INTEGER NOT NULL, revision TEXT, working_tree_fingerprint TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE sessions (id TEXT PRIMARY KEY, repo_id TEXT REFERENCES repositories(id) ON DELETE SET NULL, harness TEXT NOT NULL, model TEXT, started_at TEXT NOT NULL, ended_at TEXT);
        CREATE TABLE usage_events (id TEXT PRIMARY KEY, session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL, source TEXT NOT NULL, provenance TEXT NOT NULL, observed_at TEXT NOT NULL, model TEXT, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER, cached_input_tokens INTEGER, cache_write_tokens INTEGER, cost_micros INTEGER, pricing_snapshot_id TEXT, confidence REAL, raw_metadata_json TEXT NOT NULL DEFAULT '{}');
        CREATE TABLE cache_diagnostics (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE, observed_at TEXT NOT NULL, cache_kind TEXT NOT NULL, hit_tokens INTEGER, miss_tokens INTEGER, provenance TEXT NOT NULL, details_json TEXT NOT NULL DEFAULT '{}');
        CREATE TABLE migration_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, source_type TEXT NOT NULL, source_key TEXT NOT NULL UNIQUE, imported_at TEXT NOT NULL, target_table TEXT NOT NULL, target_id TEXT NOT NULL);
        INSERT INTO schema_migrations VALUES (1, '2026-01-01T00:00:00Z', 'legacy-v1');
        INSERT INTO repositories VALUES ('repo-v1', '/tmp/v1', 'v1-repo', 'now', 'now', '{}');
        INSERT INTO index_generations (id, repo_id, fingerprint, status, started_at, completed_at) VALUES (1, 'repo-v1', 'fp1', 'ready', 'now', 'now');
        INSERT INTO repo_index_state VALUES ('repo-v1', 1, 1, 'now');
        INSERT INTO files (id, repo_id, generation_id, path, content_hash, mtime_ms, size_bytes, language, indexed_at) VALUES (1, 'repo-v1', 1, 'src/billing.ts', 'h1', 1000, 50, 'typescript', 'now');
        INSERT INTO symbols (file_id, name, kind, start_line, end_line) VALUES (1, 'legacyInvoice', 'function', 1, 3);
        INSERT INTO chunks (file_id, ordinal, start_line, end_line, content_hash, safe_text, token_estimate) VALUES (1, 0, 1, 3, 'h1', 'export function legacyInvoice() { return bodyTokenOld; }', 10);
      `);
      const warnings = [];
      const ran = migrate(db, () => '2027-01-01T00:00:00Z', { onWarning: (m) => warnings.push(m) });
      assert.equal(ran[0], 2);
      assert.equal(ran.at(-1), 17);
      assert.ok(warnings.some((w) => /migration 1 text differs/.test(w)));
      assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v, 17);
      // FTS integrity check passes and legacy data is searchable via repo-scoped FTS.
      db.exec("INSERT INTO chunk_fts(chunk_fts) VALUES('integrity-check')");
      const hits = searchChunks(db, 'repo-v1', 'legacyInvoice', 10);
      assert.equal(hits.length, 1);
      assert.equal(hits[0].path, 'src/billing.ts');

      // Direct chunk UPDATE and DELETE keep chunk_fts in sync (DATA-03).
      db.prepare("UPDATE chunks SET safe_text = 'export function legacyInvoice() { return bodyTokenNew; }' WHERE id = 1").run();
      db.exec("INSERT INTO chunk_fts(chunk_fts) VALUES('integrity-check')");
      assert.equal(searchChunks(db, 'repo-v1', 'bodyTokenNew', 10).length, 1);
      assert.equal(searchChunks(db, 'repo-v1', 'bodyTokenOld', 10).length, 0);
      db.prepare('DELETE FROM chunks WHERE id = 1').run();
      db.exec("INSERT INTO chunk_fts(chunk_fts) VALUES('integrity-check')");
      assert.equal(searchChunks(db, 'repo-v1', 'bodyTokenNew', 10).length, 0);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); }
});

test('repos unregister cascades all index tables and preserves FTS integrity (TEST-05, DATA-06)', () => {
  const fx = cliFixture('unregister-fts', {
    'src/alpha.ts': 'export function alphaToken() { return 1; }\n',
    'src/beta.ts': "import { alphaToken } from './alpha';\nexport const b = alphaToken();\n",
  });
  try {
    fx.json(['search', 'alphaToken']);
    const other = fx.addRepo('second', { 'src/keep.ts': 'export function keepToken() { return 2; }\n' });
    fx.json(['search', 'keepToken'], { cwd: other });
    const unregistered = fx.json(['repos', 'unregister', 'repo']);
    assert.equal(unregistered.ok, true);
    fx.withDb((db) => {
      db.exec("INSERT INTO chunk_fts(chunk_fts) VALUES('integrity-check')");
      const remainingRepos = db.prepare('SELECT display_name FROM repositories').all().map((r) => r.display_name);
      assert.deepEqual(remainingRepos, ['second']);
      const orphanFiles = db.prepare('SELECT COUNT(*) AS n FROM files WHERE repo_id NOT IN (SELECT id FROM repositories)').get().n;
      assert.equal(orphanFiles, 0);
    });
    assert.equal(fx.json(['search', 'keepToken'], { cwd: other }).data[0].path, 'src/keep.ts');
  } finally { fx.cleanup(); }
});

test('new databases enable incremental auto_vacuum and maintenance reports skipped when disabled (PERF-10, DATA-02)', async () => {
  const { isolatedHome } = await import('./isolatedHome.mjs');
  const { stateDbPath } = await import('./stateDb.mjs');
  const fresh = isolatedHome('vac-fresh');
  const legacy = isolatedHome('vac-legacy');
  try {
    assert.equal(fresh.cli(['init']).status, 0);
    const freshDb = new Database(stateDbPath(fresh.home), { readonly: true });
    try { assert.equal(freshDb.pragma('auto_vacuum', { simple: true }), 2, 'fresh DB enables INCREMENTAL auto_vacuum'); }
    finally { freshDb.close(); }
    const freshClean = JSON.parse(fresh.cli(['clean', '--scope', 'all', '--yes', '--json']).stdout);
    assert.equal(freshClean.ok, true);
    assert.equal(freshClean.data.maintenance.incrementalVacuum, 'ok');

    // Legacy database created with default auto_vacuum=0 before Cairn init.
    const legacyDbPath = stateDbPath(legacy.home);
    mkdirSync(join(legacyDbPath, '..'), { recursive: true });
    const legacyDb = new Database(legacyDbPath);
    legacyDb.close();
    assert.equal(legacy.cli(['init']).status, 0);
    const legacyClean = JSON.parse(legacy.cli(['clean', '--scope', 'all', '--yes', '--json']).stdout);
    assert.equal(legacyClean.ok, true);
    assert.equal(legacyClean.data.maintenance.incrementalVacuum, 'skipped', 'maintenance reports skipped when auto_vacuum=0');
  } finally {
    fresh.remove();
    legacy.remove();
  }
});
