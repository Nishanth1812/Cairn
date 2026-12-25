// Black-box tests for `cairn migrate devpulse`: happy path, reruns, duplicate names, TOML edge cases,
// notes, redaction, and dry runs. Fixtures are written programmatically into temp dirs; the home is isolated.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import Database from 'better-sqlite3';
import { stateDbPath } from './stateDb.mjs';

const BIN = resolve('dist/context.js');
const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'cairn-devpulse-')));
// Each test gets its own home, so repo names and ledger rows never leak between tests.
const homes = [];
let home, env, instructions;
const configBase = (h) => process.platform === 'win32'
  ? join(h, 'r')
  : process.platform === 'darwin'
    ? join(h, 'Library', 'Application Support')
    : join(h, 'c');

function freshHome() {
  home = mkdtempSync(join(tmpdir(), 'cairn-devpulse-home-'));
  homes.push(home);
  env = { ...process.env, CLAUDE_CODE_SESSION_ID: undefined, TEMP: join(home, 't'), TMP: join(home, 't'), TMPDIR: join(home, 't'), HOME: home, USERPROFILE: home, APPDATA: join(home, 'r'), LOCALAPPDATA: join(home, 'l'), XDG_CONFIG_HOME: join(home, 'c'), XDG_STATE_HOME: join(home, 's'), XDG_CACHE_HOME: join(home, 'k') };
  instructions = join(configBase(home), 'weft', 'instructions');
  mkdirSync(join(home, 't'), { recursive: true });
  assert.equal(cli(['init', '--json']).status, 0);
}
const cli = (args, cwd = base) => spawnSync('node', ['--no-warnings', BIN, ...args], { cwd, env, encoding: 'utf8' });
const migrate = (source, extra = []) => {
  const result = cli(['migrate', 'devpulse', '--source', source, '--json', ...extra]);
  assert.ok(result.status === 0 || result.status === 4, result.stdout + result.stderr);
  return { status: result.status, ...JSON.parse(result.stdout).data, warnings: JSON.parse(result.stdout).warnings };
};
const query = (sql, params = []) => { const db = new Database(stateDbPath(home), { readonly: true }); try { return db.prepare(sql).all(...params); } finally { db.close(); } };
const stableId = (value) => createHash('sha256').update(value).digest('hex');
let counter = 0;

/** Creates a fresh DevPulse source folder. Returns its path and a `write` helper for its files. */
function source(files = {}) {
  const dir = join(base, `devpulse-${counter++}`);
  mkdirSync(join(dir, 'notes'), { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}
/** A folder that counts as a registered project root. */
function project(...parts) {
  const dir = join(base, 'projects', ...parts);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir }); // repos register only Git roots
  return dir;
}
const tomlPath = (path) => path.replaceAll('\\', '\\\\');
const repoNamesAt = (paths) => query(`SELECT display_name AS name FROM repositories WHERE root_path IN (${paths.map(() => '?').join(', ')}) ORDER BY display_name`, paths).map((row) => row.name);
const noteTask = (repoPath, title) => query('SELECT t.id AS id FROM tasks t JOIN repositories r ON r.id = t.repo_id WHERE r.root_path = ? AND t.title = ?', [repoPath, title]);
const ledgerCount = (sql = '', params = []) => query(`SELECT COUNT(*) AS n FROM migration_ledger ${sql}`, params)[0].n;

beforeEach(() => freshHome());
after(() => { for (const dir of [base, ...homes]) rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); });

test('happy path imports repos, a note, and goals, with the goals written to intent.devpulse.md beside the default intent', () => {
  const api = project('happy', 'api'), web = project('happy', 'web');
  const dir = source({
    'config.toml': `[[repositories]]\nname = "api"\npath = "${tomlPath(api)}"\n\n[[repositories]]\nname = "web"\npath = "${tomlPath(web)}"\n`,
    'goals.md': '# Goals\nShip the importer.\n',
    'notes/web.md': 'Remember the Tailwind upgrade.\nWire the banner.\n',
  });
  const report = migrate(dir);
  assert.equal(report.status, 0);
  assert.equal(report.imported, 4, JSON.stringify(report));
  assert.deepEqual(repoNamesAt([api, web]), ['api', 'web']);
  assert.equal(noteTask(web, 'Imported DevPulse note: web').length, 1);
  assert.equal(readFileSync(join(instructions, 'intent.devpulse.md'), 'utf8'), '# Goals\nShip the importer.\n');
  assert.equal(readFileSync(join(instructions, 'intent.md'), 'utf8').includes('Ship the importer'), false, 'the default intent must not be overwritten');
});

test('a rerun imports nothing new, writes no second intent file, and leaves checkpoints unchanged', () => {
  const api = project('rerun', 'api');
  const dir = source({ 'config.toml': `[[repositories]]\npath = "${tomlPath(api)}"\n`, 'goals.md': 'Rerun goals\n', 'notes/api.md': 'Note body\n' });
  const first = migrate(dir);
  assert.equal(first.imported, 3);
  const checkpointsBefore = query('SELECT COUNT(*) AS n FROM checkpoints')[0].n;
  const ledgerBefore = ledgerCount();
  const second = migrate(dir);
  assert.equal(second.imported, 0, JSON.stringify(second));
  assert.equal(second.skipped, 3);
  assert.equal(query('SELECT COUNT(*) AS n FROM checkpoints')[0].n, checkpointsBefore);
  assert.equal(ledgerCount(), ledgerBefore);
  assert.equal(readdirSafe(instructions).filter((name) => name.startsWith('intent')).join(','), 'intent.devpulse.md,intent.md');
});

test('duplicate folder names get distinct display names, and a note attaches to the exact name', () => {
  const one = project('dup-one', 'api'), two = project('dup-two', 'api');
  const dir = source({
    'config.toml': `[[repositories]]\npath = "${tomlPath(one)}"\n\n[[repositories]]\npath = "${tomlPath(two)}"\n`,
    'notes/api.md': 'Only the first api.\n',
  });
  const report = migrate(dir);
  assert.equal(report.status, 0, JSON.stringify(report.warnings));
  assert.deepEqual(query("SELECT display_name AS name FROM repositories WHERE root_path IN (?, ?) ORDER BY display_name", [one, two]).map((row) => row.name), ['api', 'api-2']);
  assert.equal(noteTask(one, 'Imported DevPulse note: api').length, 1, 'the exact name wins over the suffixed repo');
  assert.equal(noteTask(two, 'Imported DevPulse note: api').length, 0);
});

test('a repo whose name is already registered is registered under a suffixed name', () => {
  const existing = project('clash', 'existing-api');
  const incoming = project('clash', 'incoming', 'api');
  assert.equal(cli(['repos', 'register', existing, '--name', 'api', '--json']).status, 0);
  const dir = source({ 'config.toml': `[[repositories]]\npath = "${tomlPath(incoming)}"\n` });
  const report = migrate(dir);
  assert.equal(report.status, 0, JSON.stringify(report.warnings));
  assert.deepEqual(query('SELECT display_name AS name FROM repositories WHERE root_path = ?', [incoming]), [{ name: 'api-2' }]);
});

test('when an insert changes no rows, the import warns and writes no ledger row, so a later run can retry it', () => {
  const clash = project('zero-row', 'clash');
  // An unrelated row already holds the id this import would use, so INSERT OR IGNORE changes nothing.
  const expectedId = stableId(`devpulse:${resolve(clash)}`);
  assert.equal(cli(['init', '--json']).status, 0);
  const db = new Database(stateDbPath(home));
  try {
    db.prepare("INSERT INTO repositories (id, root_path, display_name, created_at, last_seen_at) VALUES (?, '/somewhere/else', 'squatter', 'now', 'now')").run(expectedId);
  } finally { db.close(); }
  const dir = source({ 'config.toml': `[[repositories]]\npath = "${tomlPath(clash)}"\n` });
  const report = migrate(dir);
  assert.ok(report.warnings.some((warning) => /Could not register/.test(warning)), JSON.stringify(report.warnings));
  assert.equal(ledgerCount("WHERE target_table = 'repositories' AND target_id = ?", [expectedId]), 0);
});

test('a note with no matching repository is skipped with a warning, then imported once the repository is registered', () => {
  const api = project('late', 'api');
  const dir = source({ 'config.toml': `[[repositories]]\npath = "${tomlPath(api)}"\n`, 'notes/ghost.md': 'Orphan note.\n' });
  const first = migrate(dir);
  assert.equal(first.status, 4);
  assert.ok(first.warnings.some((warning) => /ghost\.md was not imported/.test(warning)), JSON.stringify(first.warnings));
  assert.equal(query("SELECT COUNT(*) AS n FROM tasks WHERE title = 'Imported DevPulse note: ghost'")[0].n, 0);

  const ghost = project('late', 'ghost');
  assert.equal(cli(['repos', 'register', ghost, '--json']).status, 0);
  const second = migrate(dir);
  assert.ok(second.imported >= 1, JSON.stringify(second));
  assert.equal(query("SELECT COUNT(*) AS n FROM tasks WHERE title = 'Imported DevPulse note: ghost'")[0].n, 1);
});

test('a note over 16 KB is stored truncated on a character boundary and reported', () => {
  const api = project('big', 'api');
  const body = 'é'.repeat(12 * 1024); // 24 KB of two-byte characters
  const dir = source({ 'config.toml': `[[repositories]]\npath = "${tomlPath(api)}"\n`, 'notes/api.md': body });
  const report = migrate(dir);
  assert.ok(report.warnings.some((warning) => /truncated/.test(warning)), JSON.stringify(report.warnings));
  const [row] = checkpointPayloads(api, 'Imported DevPulse note: api');
  const stored = JSON.parse(JSON.parse(row.payload).importedNotePayload);
  assert.equal(stored.truncated, true);
  assert.ok(Buffer.byteLength(stored.content) <= 16 * 1024);
  assert.ok(!stored.content.includes('�'), 'a multi-byte character must not be split');
});

test('a short note is not marked truncated', () => {
  const api = project('small', 'api');
  const dir = source({ 'config.toml': `[[repositories]]\npath = "${tomlPath(api)}"\n`, 'notes/api.md': 'short\n' });
  assert.equal(migrate(dir).warnings.length, 0);
  const [row] = checkpointPayloads(api, 'Imported DevPulse note: api');
  assert.equal(JSON.parse(JSON.parse(row.payload).importedNotePayload).truncated, false);
});

test('imported notes are real checkpoints: task resume prints them, and secrets are redacted in storage', () => {
  const api = project('secret', 'api');
  const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789ABCD';
  const dir = source({ 'config.toml': `[[repositories]]\npath = "${tomlPath(api)}"\n`, 'notes/api.md': `Deploy with ${secret}\nNext: wire the queue.\n` });
  assert.equal(migrate(dir).status, 0);
  const [task] = noteTask(api, 'Imported DevPulse note: api');
  const resume = cli(['task', 'resume', task.id, '--json'], api);
  assert.equal(resume.status, 0, resume.stdout + resume.stderr);
  const data = JSON.parse(resume.stdout).data;
  assert.equal(data.checkpoint.status, 'complete');
  assert.deepEqual(data.checkpoint.findings.map((finding) => finding.text), ['Deploy with [REDACTED_SECRET:github-token]', 'Next: wire the queue.']);
  const stored = query('SELECT payload_json AS payload FROM checkpoints').map((row) => row.payload).join('\n');
  assert.ok(!stored.includes(secret), 'the raw token must not reach the database');
});

test('a dry run reports what would happen and writes nothing', () => {
  const api = project('dry', 'api');
  const dir = source({ 'config.toml': `[[repositories]]\npath = "${tomlPath(api)}"\n`, 'goals.md': 'Dry goals\n', 'notes/api.md': 'Dry note\n' });
  const before = { repos: query('SELECT COUNT(*) AS n FROM repositories')[0].n, ledger: ledgerCount() };
  const instructionsBefore = readdirSafe(instructions);
  const report = migrate(dir, ['--dry-run']);
  assert.equal(report.dryRun, true);
  assert.equal(report.imported, 3);
  assert.equal(query('SELECT COUNT(*) AS n FROM repositories')[0].n, before.repos);
  assert.equal(ledgerCount(), before.ledger);
  assert.deepEqual(readdirSafe(instructions), instructionsBefore);
});

test('goals written with no existing intent file land in intent.md, and a retry after a lost ledger row does not duplicate them', () => {
  // A fresh home: no `init`, so no intent.md yet.
  const isolated = mkdtempSync(join(tmpdir(), 'cairn-devpulse-fresh-'));
  const freshEnv = { ...env, HOME: isolated, USERPROFILE: isolated, APPDATA: join(isolated, 'r'), LOCALAPPDATA: join(isolated, 'l'), XDG_CONFIG_HOME: join(isolated, 'c'), XDG_STATE_HOME: join(isolated, 's'), XDG_CACHE_HOME: join(isolated, 'k'), TEMP: isolated, TMP: isolated, TMPDIR: isolated };
  const freshInstructions = join(configBase(isolated), 'weft', 'instructions');
  const dir = source({ 'goals.md': 'Only goals\n' });
  try {
    // No config.toml here, so the run exits 4 with a missing-config warning; the goals import is what matters.
    const run = () => spawnSync('node', ['--no-warnings', BIN, 'migrate', 'devpulse', '--source', dir, '--json'], { cwd: base, env: freshEnv, encoding: 'utf8' });
    assert.equal(run().status, 4);
    assert.equal(readFileSync(join(freshInstructions, 'intent.md'), 'utf8'), 'Only goals\n');
    // Simulate a crash after the file was written but before its ledger row committed.
    const db = new Database(stateDbPath(isolated));
    try { db.prepare("DELETE FROM migration_ledger WHERE target_table = 'intent'").run(); } finally { db.close(); }
    assert.equal(run().status, 4);
    assert.deepEqual(readdirSafe(freshInstructions).filter((name) => name.startsWith('intent')), ['intent.md']);
  } finally { rmSync(isolated, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }); }
});

// ---- Config (TOML) edge cases ---------------------------------------------------

test('only [[repositories]] paths are imported: [settings] and top-level path keys are ignored', () => {
  const api = project('toml', 'api'), decoy = project('toml', 'decoy'), stray = project('toml', 'stray');
  const dir = source({
    'config.toml': [
      `path = "${tomlPath(stray)}"`,
      '[[repositories]]',
      `path = "${tomlPath(api)}"`,
      '',
      '[settings]',
      `path = "${tomlPath(decoy)}"`,
      '',
    ].join('\n'),
  });
  const report = migrate(dir);
  assert.equal(report.status, 0, JSON.stringify(report.warnings));
  assert.deepEqual(query('SELECT root_path AS path FROM repositories WHERE root_path IN (?, ?, ?) ORDER BY root_path', [api, decoy, stray]).map((row) => row.path), [resolve(api)]);
});

test('comments, literal Windows paths, escaped paths, and duplicate entries parse correctly', () => {
  const literal = project('toml', 'literal dir');
  const escaped = project('toml', 'escaped');
  const dir = source({
    'config.toml': [
      '# DevPulse',
      '# path = "not me"',
      '[[repositories]]  # first repo',
      `path = '${literal}'  # literal string, no escapes`,
      '',
      '[[repositories]]',
      `name = "Escaped"   # display name`,
      `path = "${tomlPath(escaped)}"`,
      '',
      '[[repositories]]',
      `path = "${tomlPath(escaped)}"`,
      '',
    ].join('\n'),
  });
  const report = migrate(dir);
  assert.equal(report.status, 0, JSON.stringify(report.warnings));
  assert.equal(query('SELECT COUNT(*) AS n FROM repositories WHERE root_path IN (?, ?)', [literal, escaped])[0].n, 2);
  assert.deepEqual(repoNamesAt([escaped]), ['Escaped']);
});

test('single-line root arrays of paths are read, and an entry without a path is reported', () => {
  const one = project('toml', 'array-one'), two = project('toml', 'array-two');
  const dir = source({
    'config.toml': `repositories = ["${tomlPath(one)}", '${two}']\n\n[[repositories]]\nname = "nopath"\n`,
  });
  const report = migrate(dir);
  assert.equal(report.status, 4);
  assert.ok(report.warnings.some((warning) => /has no path/.test(warning)), JSON.stringify(report.warnings));
  assert.equal(query('SELECT COUNT(*) AS n FROM repositories WHERE root_path IN (?, ?)', [one, two])[0].n, 2);
});

test('a registered path that does not exist on disk is skipped with a warning', () => {
  const missing = join(base, 'projects', 'does-not-exist');
  const dir = source({ 'config.toml': `[[repositories]]\npath = "${tomlPath(missing)}"\n` });
  const report = migrate(dir);
  assert.equal(report.status, 4);
  assert.ok(report.warnings.some((warning) => /does not exist/.test(warning)), JSON.stringify(report.warnings));
  assert.equal(query('SELECT COUNT(*) AS n FROM repositories WHERE root_path = ?', [missing])[0].n, 0);
});

test('a config with no repositories warns instead of importing silently', () => {
  const dir = source({ 'config.toml': '[settings]\ntheme = "dark"\n' });
  const report = migrate(dir);
  assert.ok(report.warnings.some((warning) => /No repositories were found/.test(warning)), JSON.stringify(report.warnings));
});

function checkpointPayloads(repoPath, title) {
  return query('SELECT c.payload_json AS payload FROM checkpoints c JOIN tasks t ON t.id = c.task_id JOIN repositories r ON r.id = t.repo_id WHERE r.root_path = ? AND t.title = ?', [repoPath, title]);
}

function readdirSafe(dir) {
  try { return readdirSync(dir); } catch { return []; }
}

test('a note with an upper-case .MD extension still finds its repo, and one with no repo is reported', () => {
  const api = project('upper', 'api');
  const dir = source({ 'config.toml': `[[repositories]]\npath = "${tomlPath(api)}"\n`, 'notes/api.MD': 'Upper case note\n', 'notes/nobody.Md': 'No home\n' });
  const report = migrate(dir);
  assert.equal(noteTask(api, 'Imported DevPulse note: api').length, 1, JSON.stringify(report.warnings));
  assert.match(report.warnings.join('\n'), /Note nobody\.Md was not imported: no registered repository is named nobody\./);
});
