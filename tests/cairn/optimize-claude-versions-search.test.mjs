import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { compileOptimizeModules, importBuilt, writeTempFile } from './optimize-helpers.mjs';

// Claude reader: ranged reads and versions, shell search detection, and image results. Synthetic
// transcripts in temp files only. The reader is compiled from source into a private build directory.
const buildDir = compileOptimizeModules(['src/cairn/optimize/claudeTranscript.ts']);
process.on('exit', () => rmSync(buildDir, { recursive: true, force: true }));
const { ClaudeTranscript, shellSearchOf } = await importBuilt(buildDir, 'optimize/claudeTranscript.js');

const CANARY = 'super-secret-canary-shell-321';
const APP = 'C:\\repos\\demo\\src\\app.ts';
let clock = 0;
const stamp = () => new Date(Date.parse('2026-11-01T10:00:00Z') + (clock++) * 1000).toISOString();
const assistant = (tools) => JSON.stringify({ type: 'assistant', timestamp: stamp(), message: { model: 'claude-test-model', content: tools } });
const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
const result = (id, content, extra = {}) => JSON.stringify({ type: 'user', timestamp: stamp(), message: { content: [{ type: 'tool_result', tool_use_id: id, content, ...extra }] } });
const text = (value) => [{ type: 'text', text: value }];

async function summarize(lines) {
  const fixture = writeTempFile('session.jsonl', `${lines.join('\n')}\n`);
  try {
    const transcript = new ClaudeTranscript('versions', fixture.path, 'demo', 0);
    await transcript.read();
    return transcript.summary();
  } finally { fixture.cleanup(); }
}

const readRow = (summary) => summary.reads.find((row) => row.path.toLowerCase().includes('app.ts'));

test('ten ranged reads of one file are one version, reported separately as ranged reads', async () => {
  const lines = [];
  for (let index = 0; index < 10; index++) {
    lines.push(assistant([use(`r${index}`, 'Read', { file_path: APP, offset: index * 50, limit: 50 })]));
    lines.push(result(`r${index}`, text(`lines ${index * 50} to ${index * 50 + 49}`)));
  }
  const row = readRow(await summarize(lines));
  assert.equal(row.reads, 10);
  assert.equal(row.rangedReads, 10);
  assert.equal(row.versions, 1, 'ranged reads of an unedited file are one version, not one per range');
});

test('an edit between ranged reads starts a new version; full reads still count by content', async () => {
  const lines = [
    assistant([use('f1', 'Read', { file_path: APP })]), result('f1', text('full v1')),
    assistant([use('f2', 'Read', { file_path: APP })]), result('f2', text('full v1')),
    assistant([use('g1', 'Read', { file_path: APP, offset: 0, limit: 10 })]), result('g1', text('range a')),
    assistant([use('e1', 'Edit', { file_path: APP, old_string: 'a', new_string: 'b' })]), result('e1', text('ok')),
    assistant([use('g2', 'Read', { file_path: APP, offset: 0, limit: 10 })]), result('g2', text('range b')),
    assistant([use('g3', 'Read', { file_path: APP, offset: 10, limit: 10 })]), result('g3', text('range c')),
    assistant([use('f3', 'Read', { file_path: APP })]), result('f3', text('full v2')),
  ];
  const row = readRow(await summarize(lines));
  assert.equal(row.reads, 6);
  assert.equal(row.identicalRepeats, 1, 'the second identical full read is the only identical repeat');
  assert.equal(row.rangedReads, 3);
  // Versions: full v1 (1), ranged before the edit (1), ranged after the edit (1), full v2 (1).
  assert.equal(row.versions, 4);
});

test('an edit and a read of the same file are matched by path identity, not spelling', async () => {
  const lines = [
    assistant([use('a', 'Read', { file_path: 'C:/repos/demo/src/./app.ts', offset: 0, limit: 5 })]), result('a', text('one')),
    assistant([use('w', 'Write', { file_path: 'C:\\REPOS\\demo\\src\\app.ts', content: 'x' })]), result('w', text('written')),
    assistant([use('b', 'Read', { file_path: APP, offset: 0, limit: 5 })]), result('b', text('two')),
  ];
  const row = readRow(await summarize(lines));
  assert.equal(row.versions, 2);
});

test('shell search commands are classified by first word, not by any pipe or git grep', () => {
  assert.deepEqual(shellSearchOf('rg "needle" src'), { tool: 'rg', pattern: 'needle' });
  assert.deepEqual(shellSearchOf('grep -rn needle src'), { tool: 'grep', pattern: 'needle' });
  assert.deepEqual(shellSearchOf('grep -E "a|b" file.ts'), { tool: 'grep', pattern: 'a|b' });
  assert.deepEqual(shellSearchOf('find . -name "*.ts"'), { tool: 'find', pattern: '*.ts' });
  assert.deepEqual(shellSearchOf('Select-String -Pattern todo src'), { tool: 'select-string', pattern: 'todo' });
  assert.deepEqual(shellSearchOf('cd repo && rg needle'), { tool: 'rg', pattern: 'needle' });
  assert.deepEqual(shellSearchOf('FOO=1 BAR=2 rg needle'), { tool: 'rg', pattern: 'needle' });
  assert.deepEqual(shellSearchOf('sudo rg -e needle src'), { tool: 'rg', pattern: 'needle' });
  assert.equal(shellSearchOf('npm test | grep FAIL'), undefined, 'a pipe filter is not a repo search');
  assert.equal(shellSearchOf('git grep needle'), undefined, 'git grep is not matched');
  assert.equal(shellSearchOf('echo "rg needle"'), undefined, 'an echoed command is not a search');
  assert.equal(shellSearchOf('npm run build'), undefined);
});

test('Bash and PowerShell searches count as native sweeps with a redacted pattern, and their repeats are visible', async () => {
  const shell = (id, command) => [use(id, 'Bash', { command })];
  const lines = [
    assistant(shell('s1', `PASSWORD=${CANARY} rg needle src`)), result('s1', text('hit')),
    assistant(shell('s2', `PASSWORD=${CANARY} rg needle src`)), result('s2', text('hit')),
    assistant(shell('s3', 'npm test | grep FAIL')), result('s3', text('ok')),
    assistant([use('s4', 'PowerShell', { command: 'Select-String -Pattern todo src' })]), result('s4', text('none')),
  ];
  const summary = await summarize(lines);
  assert.equal(summary.nativeSearchCalls, 3, 'two rg runs and one PowerShell Select-String; the pipe filter is not counted');
  const rg = summary.searches.find((row) => row.tool === 'Bash (rg)');
  assert.ok(rg, 'the repeated rg command is reported as a search row');
  assert.equal(rg.calls, 2);
  assert.equal(rg.pattern, 'needle');
  assert.equal(summary.searches.some((row) => row.tool === 'PowerShell (select-string)'), false, 'a single run is a native sweep but not a repeat row');
  assert.ok(!JSON.stringify(summary).includes(CANARY), 'a shell command argument must never reach the summary');
});

test('image tool results are counted by encoded size and an image read is still a read', async () => {
  const data = 'QUJD'.repeat(5000);
  const image = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }];
  const lines = [
    assistant([use('i1', 'Read', { file_path: 'C:\\repos\\demo\\shot.png' })]), result('i1', image),
    assistant([use('i2', 'Read', { file_path: 'C:\\repos\\demo\\shot.png' })]), result('i2', image),
  ];
  const summary = await summarize(lines);
  assert.equal(summary.imageResults, 2);
  assert.equal(summary.toolResultChars, data.length * 2, 'the measured size is the encoded base64 length');
  const row = summary.reads.find((entry) => entry.path.includes('shot.png'));
  assert.equal(row.reads, 2);
  assert.equal(row.identicalRepeats, 1);
  assert.equal(row.readChars, data.length * 2);
  assert.ok(!JSON.stringify(summary).includes(data.slice(0, 40)), 'image bytes are never stored in the summary');
});

test('audit reports provider-reported token totals across sessions, labelled as such, and never cost', () => {
  const home = mkdtempSync(join(tmpdir(), 'cairn-claude-totals-'));
  try {
    const project = join(home, '.claude', 'projects', 'C--repos-demo');
    mkdirSync(project, { recursive: true });
    const usage = (input, output, read, write) => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: write });
    const message = (id, model, tokens) => JSON.stringify({ type: 'assistant', timestamp: '2026-11-01T10:00:00Z', requestId: `req_${id}`, message: { id, model, usage: tokens, content: [] } });
    writeFileSync(join(project, 'one.jsonl'), `${message('m1', 'model-a', usage(10, 2, 100, 5))}\n${message('m2', 'model-b', usage(20, 4, 0, 0))}\n`, 'utf8');
    writeFileSync(join(project, 'two.jsonl'), `${message('m3', 'model-a', usage(30, 6, 50, 10))}\n`, 'utf8');
    const run = spawnSync(process.execPath, [resolve('bin/cairn.mjs'), 'optimize', 'audit', '--consent', '--json', '--home', home], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout).data;
    assert.deepEqual(report.usage.totals, { inputTokens: 60, outputTokens: 12, cacheReadTokens: 150, cacheCreationTokens: 15 });
    assert.equal(report.usage.sessionsWithProviderUsage, 2);
    assert.equal(report.usage.byModel['model-a'].inputTokens, 40);
    assert.ok(!/cost|quota|dollar|price/i.test(JSON.stringify(report.usage.totals)), 'totals carry token counts only');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
