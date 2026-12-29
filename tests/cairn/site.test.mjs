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

test('page renders without JavaScript', () => {
  assert.doesNotMatch(html, /<script[\s>]/i);
});
