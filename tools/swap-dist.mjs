#!/usr/bin/env node
// postbuild: move the freshly built dist-next/ into place as dist/.
//
// Agents run dist/context.js from installed hooks, so dist/ must never be missing or half-replaced. On Windows a folder stays
// locked while another process holds a file in it (an editor, antivirus, or a running hook), so each rename is retried. If
// dist/ still cannot move, the swap is abandoned: dist/ is left as it was and dist-next/ is removed. If the second rename
// fails, the first is undone. Nothing is left half-swapped without a message saying what to do.
import { existsSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const live = join(root, 'dist'), next = join(root, 'dist-next'), previous = join(root, 'dist-old');
const ATTEMPTS = 6;
const LOCKED = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function retry(action) {
  for (let attempt = 1; ; attempt++) {
    try { return action(); } catch (error) {
      if (attempt >= ATTEMPTS || !LOCKED.has(error.code)) throw error;
      pause(200 * attempt);
    }
  }
}

function discard(path) {
  try { retry(() => rmSync(path, { recursive: true, force: true })); return true; } catch { return false; }
}

function fail(message) {
  console.error(`swap-dist: ${message}`);
  process.exit(1);
}

if (!existsSync(next)) fail('dist-next/ is missing, so the build did not finish. dist/ was left unchanged; run npm run build again.');

// Recover from an earlier swap that stopped midway: when dist/ is gone, dist-old/ is still the last good build.
if (!existsSync(live) && existsSync(previous)) {
  try { retry(() => renameSync(previous, live)); } catch (error) { fail(`dist/ is missing and dist-old/ could not be restored (${error.code ?? error.message}). Rename dist-old to dist by hand.`); }
}
if (existsSync(previous) && !discard(previous)) {
  discard(next);
  fail('a leftover dist-old/ is locked. Close programs that use it, then run npm run build again. dist/ is unchanged.');
}

if (existsSync(live)) {
  try { retry(() => renameSync(live, previous)); } catch (error) {
    discard(next);
    fail(`dist/ is locked (${error.code ?? error.message}), probably by a running cairn process or an editor. Close it and run npm run build again. dist/ is unchanged.`);
  }
}

try { retry(() => renameSync(next, live)); } catch (error) {
  // Put the previous build back so agents keep a working dist/context.js.
  let restored = !existsSync(previous);
  if (!restored) { try { retry(() => renameSync(previous, live)); restored = true; } catch { restored = false; } }
  discard(next);
  fail(restored
    ? `could not move dist-next/ into dist/ (${error.code ?? error.message}). The previous dist/ was restored; run npm run build again.`
    : `could not move dist-next/ into dist/ (${error.code ?? error.message}), and the previous build is in dist-old/. Rename dist-old to dist by hand.`);
}

if (!discard(previous)) console.warn('swap-dist: dist-old/ could not be removed; delete it by hand. It is not part of the package.');
