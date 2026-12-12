import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

// `sessions --project` and `audit --project` must name the same projects: an exact directory
// name, a directory path, or a unique suffix. Synthetic Claude Code layout in a temp home only.

const bin = resolve('bin/cairn.mjs');
const run = (args, home) => spawnSync(process.execPath, [bin, 'optimize', ...args, '--home', home], {
  encoding: 'utf8',
  env: { ...process.env, HOME: home, USERPROFILE: home },
});

function writeHome() {
  const home = mkdtempSync(join(tmpdir(), 'cairn-sessions-project-'));
  const demo = join(home, '.claude', 'projects', 'C--repos-demo');
  const other = join(home, '.claude', 'projects', 'C--work-other');
  mkdirSync(demo, { recursive: true });
  mkdirSync(other, { recursive: true });
  const line = JSON.stringify({ type: 'user', timestamp: '2026-11-01T10:00:00Z', message: { content: [] } });
  writeFileSync(join(demo, 'aaaa1111.jsonl'), `${line}\n`, 'utf8');
  writeFileSync(join(other, 'bbbb2222.jsonl'), `${line}\n`, 'utf8');
  return home;
}

const sessionIds = (run) => JSON.parse(run.stdout).data.sessions.map((session) => session.sessionId).sort();

test('sessions --project accepts the encoded name, a Windows directory path, and a unique suffix, as audit does', () => {
  const home = writeHome();
  try {
    assert.deepEqual(sessionIds(run(['sessions', '--host', 'claude-code', '--consent', '--json', '--project', 'C--repos-demo'], home)), ['aaaa1111']);
    assert.deepEqual(sessionIds(run(['sessions', '--host', 'claude-code', '--consent', '--json', '--project', 'C:\\repos\\demo'], home)), ['aaaa1111']);
    assert.deepEqual(sessionIds(run(['sessions', '--host', 'claude-code', '--consent', '--json', '--project', 'repos-demo'], home)), ['aaaa1111']);
    // The audit accepts the same spelling and lands on the same project.
    const audited = run(['audit', '--consent', '--json', '--project', 'C:\\repos\\demo'], home);
    assert.equal(audited.status, 0, audited.stderr);
    assert.equal(JSON.parse(audited.stdout).data.bounds.sessionsScanned, 1, 'the audit scans only the named project');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('sessions --project fails closed on an unknown or ambiguous name instead of listing everything', () => {
  const home = writeHome();
  try {
    const unknown = run(['sessions', '--host', 'claude-code', '--consent', '--json', '--project', 'no-such-project'], home);
    assert.notEqual(unknown.status, 0, 'an unmatched project must fail');
    assert.ok(!unknown.stdout.includes('aaaa1111') && !unknown.stdout.includes('bbbb2222'), 'an unmatched project must not list other projects');
    // A second project ending in the same name makes the suffix ambiguous: it must fail closed too.
    mkdirSync(join(home, '.claude', 'projects', 'D--old-demo'), { recursive: true });
    writeFileSync(join(home, '.claude', 'projects', 'D--old-demo', 'cccc3333.jsonl'), '{}\n', 'utf8');
    const ambiguous = run(['sessions', '--host', 'claude-code', '--consent', '--json', '--project', 'demo'], home);
    assert.notEqual(ambiguous.status, 0, 'an ambiguous suffix must fail closed');
    assert.ok(!ambiguous.stdout.includes('aaaa1111'), 'an ambiguous name must not list either project');
    const audited = run(['audit', '--consent', '--json', '--project', 'demo'], home);
    assert.notEqual(audited.status, 0, 'audit fails closed on the same ambiguous name');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
