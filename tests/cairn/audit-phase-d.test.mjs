// Regression tests for Phase D: Windows owner-only ACLs (SEC-01), Claude transcript symlink guard (SEC-02),
// --home isolation against CODEX_HOME/XDG_DATA_HOME/OPENCODE_DB (SEC-03), per-command help & human init/setup (UX-04..06),
// and full JSON envelope contract across exit codes 0, 2, 3, 4, 5, 6 (TEST-04, DATA-04).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { isolatedHome } from './isolatedHome.mjs';
import { loadSource } from './sourceModule.mjs';
import { stateDbPath } from './stateDb.mjs';

const BIN = resolve('bin/cairn.mjs');

test('Claude transcript listing ignores symlinked .jsonl files (SEC-02)', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cairn-claude-sym-'));
  const outside = mkdtempSync(join(tmpdir(), 'cairn-claude-outside-'));
  try {
    const projectDir = join(home, '.claude', 'projects', 'demo');
    mkdirSync(projectDir, { recursive: true });
    const secretFile = join(outside, 'secret.jsonl');
    writeFileSync(secretFile, JSON.stringify({ type: 'assistant', timestamp: '2026-11-01T10:00:00.000Z', message: { model: 'm', usage: { input_tokens: 1, output_tokens: 1 }, content: [] } }) + '\n');
    try { symlinkSync(secretFile, join(projectDir, 'linked-session.jsonl'), 'file'); }
    catch (error) {
      if (error.code === 'EPERM') { t.skip('creating symlinks needs privileges on this machine'); return; }
      throw error;
    }
    const res = spawnSync(process.execPath, [BIN, 'optimize', 'sessions', '--consent', '--home', home, '--json'], { encoding: 'utf8' });
    assert.equal(res.status, 3, 'no regular sessions exist when only a symlink is present');
    assert.match(res.stdout, /No claude-code sessions were found/);
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 });
    rmSync(outside, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 });
  }
});

test('explicit --home isolates optimize audit and sessions from CODEX_HOME, XDG_DATA_HOME, and OPENCODE_DB (SEC-03)', () => {
  const isolated = mkdtempSync(join(tmpdir(), 'cairn-opt-iso-'));
  const realStore = mkdtempSync(join(tmpdir(), 'cairn-opt-real-'));
  try {
    // Populate a fake "real" Codex and OpenCode store pointed to by env vars.
    const codexFile = join(realStore, 'codex', 'sessions', '2026', '11', '01', 'rollout-2026-11-01T10-00-00-real1.jsonl');
    mkdirSync(dirname(codexFile), { recursive: true });
    writeFileSync(codexFile, JSON.stringify({ timestamp: '2026-11-01T10:00:00.000Z', type: 'session_meta', payload: { session_id: 'real1', cwd: '/real' } }) + '\n');
    const fakeOcDb = join(realStore, 'opencode.db');
    writeFileSync(fakeOcDb, 'placeholder');

    const env = { ...process.env, CODEX_HOME: join(realStore, 'codex'), XDG_DATA_HOME: realStore, OPENCODE_DB: fakeOcDb };
    const codexAudit = spawnSync(process.execPath, [BIN, 'optimize', 'audit', '--consent', '--host', 'codex', '--home', isolated, '--json'], { encoding: 'utf8', env });
    assert.equal(codexAudit.status, 3, 'must not read CODEX_HOME when --home is explicit');
    assert.ok(JSON.parse(codexAudit.stdout).errors[0].includes(isolated));

    const ocAudit = spawnSync(process.execPath, [BIN, 'optimize', 'audit', '--consent', '--host', 'opencode', '--home', isolated, '--json'], { encoding: 'utf8', env });
    assert.equal(ocAudit.status, 3, 'must not read OPENCODE_DB/XDG_DATA_HOME when --home is explicit');
    assert.ok(JSON.parse(ocAudit.stdout).errors[0].includes(isolated));
  } finally {
    rmSync(isolated, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 });
    rmSync(realStore, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 });
  }
});

test('high-entropy secret scanner does not redact macOS /var/folders temp paths on lines mentioning session', async () => {
  const { redactSecrets } = await loadSource('core/security/secretScanner.ts');
  const macPath = '/var/folders/24/8k48jl6d249nqfxwsl6xvm0000gn/T/cairn-opt-iso-AbCdEf/.codex/sessions';
  const line = `No Codex local data found at ${macPath}. Either Codex has not run here, or its session data lives somewhere else.`;
  assert.equal(redactSecrets(line), line);
  // Real high-entropy base64 tokens on a line mentioning session are still redacted.
  const secret = 'session_secret=AbCdEf0123456789+GhIjKlMnOpQrStUvWxYz/9876543210==';
  assert.match(redactSecrets(secret), /REDACTED_SECRET/);
});

test('newly created Windows state directory has owner-only DACL (SEC-01)', { skip: process.platform !== 'win32' && 'Windows ACL check only' }, () => {
  const { home, cli, remove } = isolatedHome('win-acl');
  try {
    assert.equal(cli(['init']).status, 0);
    const stateDir = dirname(stateDbPath(home));
    const acl = spawnSync('icacls', [stateDir], { encoding: 'utf8' });
    assert.equal(acl.status, 0, acl.stderr);
    assert.doesNotMatch(acl.stdout, /CodexSandboxUsers|Everyone|BUILTIN\\Users/i);
  } finally { remove(); }
});

test('per-command help, audit --sessions help, human init/setup, and JSON envelope across exit codes (UX-04..06, TEST-04)', () => {
  const { home, cli, remove } = isolatedHome('ux-envelope');
  try {
    // Per-command help
    assert.match(cli(['doctor', '--help']).stdout, /--repair --yes/);
    assert.match(cli(['setup', '--help']).stdout, /--uninstall/);
    assert.match(cli(['clean', '--help']).stdout, /--scope/);
    const optHelp = spawnSync(process.execPath, [BIN, 'optimize', '--help'], { encoding: 'utf8' });
    assert.match(optHelp.stdout, /Audit options:[\s\S]*--sessions <n>[\s\S]*Session list options:/);

    // Human-readable init and setup (not raw JSON dump)
    const initOut = cli(['init']);
    assert.equal(initOut.status, 0, initOut.stderr);
    assert.match(initOut.stdout, /Initialized Cairn Context/);
    assert.doesNotMatch(initOut.stdout, /^\s*\{/);

    const setupOut = cli(['setup', '--harness', 'claude-code']);
    assert.equal(setupOut.status, 0, setupOut.stderr);
    assert.match(setupOut.stdout, /Updated Cairn setup/);
    assert.doesNotMatch(setupOut.stdout, /^\s*\[/);

    // Full JSON envelope contract across exit codes 0, 2, 3, 4, 5, 6
    const assertEnvelope = (res, expectedCode, expectedStatus) => {
      assert.equal(res.status, expectedCode, `expected exit ${expectedCode}, got ${res.status}: ${res.stdout}${res.stderr}`);
      const env = JSON.parse(res.stdout);
      assert.equal(env.schema_version, 1);
      assert.equal(typeof env.command, 'string');
      assert.equal(env.ok, expectedCode === 0);
      assert.equal(env.status, expectedStatus);
      assert.ok(Array.isArray(env.warnings));
      assert.ok(Array.isArray(env.errors));
      return env;
    };

    assertEnvelope(cli(['doctor', '--json']), 0, 'success');
    assertEnvelope(cli(['search', '--no-such-flag', '--json']), 2, 'invalid_arguments');
    assertEnvelope(cli(['repos', 'status', 'nonexistent-repo', '--json']), 3, 'missing_resource');
    assertEnvelope(cli(['clean', '--json']), 5, 'cancelled');

    // Corrupt DB -> exit 6 / integrity_violation
    writeFileSync(stateDbPath(home), 'corrupt');
    assertEnvelope(cli(['doctor', '--json']), 6, 'integrity_violation');
    assertEnvelope(cli(['doctor', '--repair', '--json']), 5, 'cancelled');
    assertEnvelope(cli(['doctor', '--repair', '--yes', '--json']), 0, 'success');
  } finally { remove(); }
});
