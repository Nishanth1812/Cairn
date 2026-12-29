import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const exists = (p) => existsSync(new URL(`../../${p}`, import.meta.url));
const html = read('site/index.html');

test('every local file the page and README point to exists', () => {
  const local = [...html.matchAll(/(?:src|href)="([^"#:]+\.\w+)"/g)].map((m) => `site/${m[1]}`);
  local.push(...[...read('README.md').matchAll(/<img src="([^":]+)"/g)].map((m) => m[1]));
  assert.ok(local.length >= 2);
  assert.deepEqual(local.filter((p) => !exists(p)), []);
  assert.ok(exists('site/social-preview.png'));
  assert.ok(exists('docs/brand/mark.svg'));
  assert.ok(exists('docs/brand/banner.png'));
  assert.ok(exists('docs/brand/social-preview.png'));
});

test('each ranked chunk button maps to a code panel', () => {
  const buttons = [...html.matchAll(/data-panel="(r\d+)"/g)].map((m) => m[1]);
  const panels = [...html.matchAll(/<figure class="panel(?:\s+on)?" id="(r\d+)"/g)].map((m) => m[1]);
  assert.ok(buttons.length === 4);
  assert.deepEqual(buttons, panels);
});

test('results stay readable without scripts', () => {
  assert.match(html, /\.js \.panel:not\(\.on\)\s*\{\s*display:\s*none;?\s*\}/);
});
