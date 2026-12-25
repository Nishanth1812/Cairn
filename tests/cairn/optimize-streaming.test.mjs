import assert from 'node:assert/strict';
import { rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { compileOptimizeModules, importBuilt, writeTempFile } from './optimize-helpers.mjs';

// Streaming regressions for the Claude and Codex readers: long lines, chunk boundaries, large
// files. Every fixture is synthetic and written to a temp directory.

const buildDir = compileOptimizeModules([
  'src/cairn/optimize/claudeTranscript.ts',
  'src/cairn/optimize/codexTranscript.ts',
  'src/cairn/optimize/lineReader.ts',
]);
process.on('exit', () => rmSync(buildDir, { recursive: true, force: true }));
const { forEachLine, splitLines, LINE_READ_CHUNK_BYTES } = await importBuilt(buildDir, 'optimize/lineReader.js');
const { ClaudeTranscript } = await importBuilt(buildDir, 'optimize/claudeTranscript.js');
const { CodexTranscript } = await importBuilt(buildDir, 'optimize/codexTranscript.js');

const CHUNK_CHARS = LINE_READ_CHUNK_BYTES; // one file read; ASCII fixtures make bytes equal characters
const userResult = (id, text) => JSON.stringify({ type: 'user', timestamp: '2026-11-01T10:00:00Z', message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }] } });
const assistantUsage = (id, output) => JSON.stringify({ type: 'assistant', timestamp: '2026-11-01T10:00:01Z', message: { id, model: 'claude-test-model', usage: { input_tokens: 3, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, content: [] } });

async function collect(file, maxChars) {
  const lines = [];
  await forEachLine(file, maxChars, (line) => lines.push(line));
  return lines;
}

test('forEachLine delivers lines across chunk boundaries, trims a trailing CR and keeps an unterminated last line', async () => {
  const long = 'a'.repeat(CHUNK_CHARS * 3 + 17);
  const fixture = writeTempFile('lines.txt', `first\r\n${long}\nthird\r\n\nlast-no-newline-${'z'.repeat(CHUNK_CHARS)}`);
  try {
    const lines = await collect(fixture.path, Number.POSITIVE_INFINITY);
    assert.deepEqual(lines.map((line) => line.length), [5, long.length, 5, 0, `last-no-newline-${'z'.repeat(CHUNK_CHARS)}`.length]);
    assert.equal(lines[1], long);
    assert.equal(lines[4].slice(0, 16), 'last-no-newline-');
  } finally { fixture.cleanup(); }
});

test('forEachLine reports a line over the cap as null without retaining it, and keeps later lines', async () => {
  const huge = 'x'.repeat(CHUNK_CHARS * 2 + 5);
  const fixture = writeTempFile('capped.txt', `short\n${huge}\nafter\n${huge}`);
  try {
    assert.deepEqual(await collect(fixture.path, CHUNK_CHARS), ['short', null, 'after', null]);
  } finally { fixture.cleanup(); }
});

test('a >64 KiB transcript line split across many chunks is parsed exactly once with its full size', async () => {
  const text = 'T'.repeat(CHUNK_CHARS * 5 + 123);
  const fixture = writeTempFile('session.jsonl', [userResult('big1', text), assistantUsage('msg_after', 9), 'not json {'].join('\n') + '\n');
  try {
    const transcript = new ClaudeTranscript('s1', fixture.path, 'demo', statSync(fixture.path).size);
    await transcript.read();
    const summary = transcript.summary();
    assert.equal(summary.toolResultChars, text.length);
    assert.equal(summary.largeOutputCount, 0, 'an untracked tool_result is measured but not attributed to a tool');
    assert.equal(summary.usage?.outputTokens, 9);
    assert.equal(transcript.lines, 3);
    assert.equal(transcript.malformedLines, 1);
  } finally { fixture.cleanup(); }
});

test('CRLF split exactly at a chunk boundary is one line terminator, not a blank or corrupted line', async () => {
  // Line 1 is exactly CHUNK_CHARS - 1 characters, so its "\r" is the last character of the first
  // chunk and its "\n" opens the second chunk.
  const head = { type: 'user', timestamp: '2026-11-01T10:00:00Z', message: { content: [] } };
  const padding = CHUNK_CHARS - 1 - JSON.stringify(head).length - '"pad":""'.length - 1;
  const first = JSON.stringify({ ...head, pad: 'p'.repeat(padding) });
  assert.equal(first.length, CHUNK_CHARS - 1);
  const fixture = writeTempFile('crlf.jsonl', `${first}\r\n${assistantUsage('msg_crlf', 4)}\r\n`);
  try {
    const transcript = new ClaudeTranscript('s2', fixture.path, 'demo', 0);
    await transcript.read();
    assert.equal(transcript.lines, 2);
    assert.equal(transcript.malformedLines, 0);
    assert.equal(transcript.summary().usage?.outputTokens, 4);
  } finally { fixture.cleanup(); }
});

async function* chunksOf(text, size) {
  for (let index = 0; index < text.length; index += size) yield text.slice(index, index + size);
}

test('a 16 MB single line is split in linear time (the old rescanning splitter took ~1 s; file I/O is excluded)', async () => {
  const line = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'huge1', content: [{ type: 'text', text: 'B'.repeat(16 * 1024 * 1024) }] }] } });
  let delivered = 0;
  const started = process.cpuUsage(); // CPU time, so other work on the machine does not count
  await splitLines(chunksOf(`${line}\n`, 64 * 1024), Number.POSITIVE_INFINITY, (text) => { delivered++; assert.equal(text, line); });
  const elapsed = process.cpuUsage(started).user / 1000;
  assert.equal(delivered, 1);
  assert.ok(elapsed < 1000, `16 MB line split took ${Math.round(elapsed)} ms; the splitter must be linear`);
});

test('a 16 MB single line from a real file is read whole and measured exactly', async () => {
  const text = 'B'.repeat(16 * 1024 * 1024);
  const fixture = writeTempFile('huge-line.jsonl', `${userResult('huge1', text)}\n`);
  try {
    const transcript = new ClaudeTranscript('s3', fixture.path, 'demo', statSync(fixture.path).size);
    await transcript.read();
    assert.equal(transcript.summary().toolResultChars, text.length);
    assert.equal(transcript.malformedLines, 0);
  } finally { fixture.cleanup(); }
});

test('a Codex rollout of about 20 MB streams fully and reads its final cumulative usage', async () => {
  const filler = JSON.stringify({ timestamp: '2026-11-01T10:00:02Z', type: 'event_msg', payload: { type: 'agent_message', message: 'p'.repeat(1000) } });
  const lines = [
    JSON.stringify({ timestamp: '2026-11-01T10:00:00Z', type: 'session_meta', payload: { id: 's4', cwd: 'C:\\repos\\demo' } }),
  ];
  for (let index = 0; index < 20_000; index++) lines.push(filler);
  const usage = { input_tokens: 100, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 7, reasoning_output_tokens: 0, total_tokens: 107 };
  lines.push(JSON.stringify({ timestamp: '2026-11-01T10:00:03Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: usage, last_token_usage: usage } } }));
  const fixture = writeTempFile('rollout-2026-11-01T10-00-00-s4.jsonl', lines.join('\n'));
  try {
    const bytes = statSync(fixture.path).size;
    assert.ok(bytes > 19 * 1024 * 1024, `fixture is ${bytes} bytes; it must exceed 19 MB to exercise the streaming path`);
    const transcript = new CodexTranscript('s4', fixture.path, 'C:\\repos\\demo', bytes);
    await transcript.read();
    assert.equal(transcript.lines, lines.length);
    assert.equal(transcript.malformedLines, 0);
    assert.equal(transcript.summary().usage?.outputTokens, 7);
  } finally { fixture.cleanup(); }
});

test('an unreadable transcript path fails loudly instead of reading as an empty session', async () => {
  const fixture = writeTempFile('placeholder.txt', '');
  const missing = join(fixture.dir, 'does-not-exist.jsonl');
  try {
    await assert.rejects(new ClaudeTranscript('s5', missing, 'demo', 0).read(), /ENOENT/);
    await assert.rejects(new CodexTranscript('s5', missing, 'demo', 0).read(), /ENOENT/);
  } finally { fixture.cleanup(); }
});


test('a ~20 MB Codex rollout with CRLF endings and no final newline reads the same as its LF form', async () => {
  const filler = JSON.stringify({ timestamp: '2026-11-01T10:00:02Z', type: 'event_msg', payload: { type: 'agent_message', message: 'p'.repeat(1000) } });
  const lines = [JSON.stringify({ timestamp: '2026-11-01T10:00:00Z', type: 'session_meta', payload: { id: 's5', cwd: 'C:\\repos\\demo' } })];
  for (let index = 0; index < 20_000; index++) lines.push(filler);
  const usage = { input_tokens: 100, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 7, reasoning_output_tokens: 0, total_tokens: 107 };
  lines.push(JSON.stringify({ timestamp: '2026-11-01T10:00:03Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: usage, last_token_usage: usage } } }));
  const fixture = writeTempFile('rollout-2026-11-01T10-00-00-s5.jsonl', lines.join('\r\n'));
  try {
    const bytes = statSync(fixture.path).size;
    assert.ok(bytes > 19 * 1024 * 1024, `fixture is ${bytes} bytes`);
    const transcript = new CodexTranscript('s5', fixture.path, 'C:\\repos\\demo', bytes);
    await transcript.read();
    assert.equal(transcript.lines, lines.length);
    assert.equal(transcript.malformedLines, 0);
    assert.equal(transcript.summary().usage?.outputTokens, 7);
  } finally { fixture.cleanup(); }
});
