// Tests for `cairn optimize audit --with-cairn-telemetry` (read-only join against Cairn's state DB).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const BIN = resolve('dist/context.js');
const OPT_BIN = resolve('bin/cairn.mjs');
const base = resolve('.test-tmp');
mkdirSync(base, { recursive: true });

function makeEnv(home) {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'r'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, 'c'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_CACHE_HOME: join(home, 'k'),
    WEFT_STATE_DIR: undefined,
    CLAUDE_CODE_SESSION_ID: undefined,
  };
}

function writeClaudeTranscript(home, projectDirName, sessionId) {
  const dir = join(home, '.claude', 'projects', projectDirName);
  mkdirSync(dir, { recursive: true });
  const lines = [
    JSON.stringify({
      type: 'assistant',
      sessionId,
      message: {
        id: 'msg-1',
        model: 'claude-sonnet-4-5',
        usage: { input_tokens: 100, output_tokens: 20 },
        content: [
          { type: 'tool_use', id: 'tu-1', name: 'Grep', input: { pattern: 'needle' } },
          { type: 'tool_use', id: 'tu-2', name: 'Grep', input: { pattern: 'needle' } },
        ],
      },
    }),
    JSON.stringify({
      type: 'user',
      sessionId,
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu-1', content: 'x'.repeat(25_000) },
          { type: 'tool_result', tool_use_id: 'tu-2', content: 'ok' },
        ],
      },
    }),
  ];
  writeFileSync(join(dir, `${sessionId}.jsonl`), `${lines.join('\n')}\n`, 'utf8');
}

test('audit --with-cairn-telemetry exits 0 with a clear message when no Cairn DB exists', () => {
  const home = mkdtempSync(join(base, 'opt-tel-missing-'));
  try {
    writeClaudeTranscript(home, 'demo-proj', 'ses-missing-1');
    const res = spawnSync(process.execPath, [OPT_BIN, 'optimize', 'audit', '--consent', '--with-cairn-telemetry', '--home', home, '--json'], {
      encoding: 'utf8',
      env: makeEnv(home),
    });
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.data.cairnTelemetry.available, false);
    assert.match(parsed.data.cairnTelemetry.message, /No Cairn Context database/i);
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('audit --with-cairn-telemetry joins lookup counts read-only from the Cairn state DB', () => {
  const home = mkdtempSync(join(base, 'opt-tel-hit-'));
  const repo = mkdtempSync(join(base, 'opt-tel-repo-'));
  try {
    execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'ignore' });
    writeFileSync(join(repo, 'app.ts'), 'export const telemetryProbe = 1;\n');
    const sessionId = 'ses-real-42';
    writeClaudeTranscript(home, 'demo-proj', sessionId);
    const env = { ...makeEnv(home), CLAUDE_CODE_SESSION_ID: sessionId };
    execFileSync(process.execPath, ['--no-warnings', BIN, 'search', 'telemetryProbe'], { cwd: repo, env, encoding: 'utf8' });
    execFileSync(process.execPath, ['--no-warnings', BIN, 'context', 'telemetryProbe'], { cwd: repo, env, encoding: 'utf8' });

    const jsonRes = spawnSync(process.execPath, [OPT_BIN, 'optimize', 'audit', '--consent', '--with-cairn-telemetry', '--home', home, '--json'], {
      encoding: 'utf8',
      env: makeEnv(home),
    });
    assert.equal(jsonRes.status, 0, jsonRes.stderr);
    const report = JSON.parse(jsonRes.stdout).data;
    assert.equal(report.cairnTelemetry.available, true);
    assert.equal(report.cairnTelemetry.sessions.length, 1);
    assert.deepEqual(report.cairnTelemetry.sessions[0], {
      sessionId,
      project: 'demo-proj',
      nativeSearchCalls: 2,
      largeOutputCount: 1,
      cairnLookups: 2,
    });

    const textRes = spawnSync(process.execPath, [OPT_BIN, 'optimize', 'audit', '--consent', '--with-cairn-telemetry', '--home', home], {
      encoding: 'utf8',
      env: makeEnv(home),
    });
    assert.equal(textRes.status, 0, textRes.stderr);
    assert.match(textRes.stdout, /2 cairn lookups, 2 native searches, 1 large outputs/);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('audit --with-cairn-telemetry --home reads that home\'s database, never the running user\'s', () => {
  const home = mkdtempSync(join(base, 'opt-tel-other-'));
  const user = mkdtempSync(join(base, 'opt-tel-user-'));
  try {
    writeClaudeTranscript(home, 'demo-proj', 'ses-other-1');
    const env = makeEnv(user);
    execFileSync(process.execPath, ['--no-warnings', BIN, 'init'], { cwd: user, env, encoding: 'utf8' });
    const res = spawnSync(process.execPath, [OPT_BIN, 'optimize', 'audit', '--consent', '--with-cairn-telemetry', '--home', home, '--json'], { encoding: 'utf8', env: { ...env, WEFT_STATE_DIR: join(user, 'state') } });
    assert.equal(res.status, 0, res.stderr);
    const telemetry = JSON.parse(res.stdout).data.cairnTelemetry;
    assert.equal(telemetry.available, false);
    assert.ok(telemetry.database.replaceAll('\\', '/').startsWith(home.replaceAll('\\', '/')), telemetry.database);
  } finally {
    for (const dir of [home, user]) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('audit --with-cairn-telemetry rejects non-claude hosts cleanly', () => {
  const home = mkdtempSync(join(base, 'opt-tel-host-'));
  try {
    const res = spawnSync(process.execPath, [OPT_BIN, 'optimize', 'audit', '--host', 'codex', '--consent', '--with-cairn-telemetry', '--home', home], {
      encoding: 'utf8',
      env: makeEnv(home),
    });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /claude-code host only/i);
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
