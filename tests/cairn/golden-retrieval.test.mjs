// Runs the Cairn golden retrieval query set in `npm test` / CI to catch ranking regressions (TEST-01, TEST-06).
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { isolatedHome } from './isolatedHome.mjs';

test('golden retrieval queries reference existing repo files and meet hit@3 / hit@5 regression floors', () => {
  const queries = JSON.parse(readFileSync(resolve('tests/cairn/golden/queries.json'), 'utf8'))
    .filter((entry) => !entry.repo);
  assert.ok(queries.length >= 60, `expected >= 60 Cairn golden queries, got ${queries.length}`);
  for (const entry of queries) {
    for (const file of entry.expectedTop3) {
      assert.ok(existsSync(resolve(file)), `golden query "${entry.query}" references missing file ${file}`);
    }
  }

  const { cli, remove } = isolatedHome('golden-bench');
  try {
    const repo = resolve('.');
    assert.equal(cli(['init']).status, 0);
    assert.equal(cli(['repos', 'register', repo], { cwd: repo }).status, 0);
    const bench = cli(['bench', 'retrieval', '--json'], { cwd: repo });
    assert.equal(bench.status, 0, bench.stdout + bench.stderr);
    const report = JSON.parse(bench.stdout).data;
    assert.ok(report.tuning.hitAt3 >= 0.80, `hit@3 regressed below 0.80: ${report.tuning.hitAt3}`);
    assert.ok(report.tuning.hitAt5 >= 0.88, `hit@5 regressed below 0.88: ${report.tuning.hitAt5}`);
  } finally {
    remove();
  }
});
