import { existsSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { writeAtomic } from '../core/atomicWrite.js';
import { installClaudeHooks, nodeCommand, uninstallClaudeHooks } from '../hooks/claude.js';
import { CLAUDE_CODE_GUIDELINES } from './claude-code/index.js';
import { CODEX_GUIDELINES } from './codex/index.js';
import { findManagedBlock, syncInstructions } from './instructions.js';

export type Harness = 'claude-code' | 'codex' | 'opencode' | 't3';
export type SetupOptions = { home: string; harnesses?: Harness[]; dryRun?: boolean; uninstall?: boolean; bin?: string; hooks?: boolean; toolHints?: boolean };

export async function setupWeft(options: SetupOptions) {
  const selected = options.harnesses ?? ['claude-code', 'codex', 'opencode'];
  const harnesses = [...new Set(selected.flatMap((harness) => harness === 't3' ? ['claude-code', 'codex'] : [harness]))] as Harness[];
  const results: unknown[] = [];
  if (!options.dryRun) await setupWeft({ ...options, dryRun: true }); // a damaged or unreadable file stops setup before anything changes
  for (const harness of harnesses) {
    const dir = harness === 'claude-code' ? join(options.home, '.claude') : harness === 'codex' ? join(options.home, '.codex') : join(options.home, '.config', 'opencode');
    if (!existsSync(dir) && harness !== 'claude-code') continue;
    if (harness === 'claude-code') {
      const bin = options.bin ?? (process.argv[1] ? nodeCommand(realpathSync(resolve(process.argv[1]))) : 'cairn context');
      results.push(options.uninstall || (!options.hooks && !options.toolHints)
        ? await uninstallClaudeHooks({ home: options.home, global: true, dryRun: options.dryRun })
        : await installClaudeHooks({ home: options.home, global: true, dryRun: options.dryRun, bin, toolHints: options.toolHints }));
      const claudePath = join(dir, 'CLAUDE.md');
      if (options.uninstall) results.push(await removeManagedInstructions(claudePath, options.dryRun));
      else results.push({ path: claudePath, ...await syncInstructions(claudePath, CLAUDE_CODE_GUIDELINES, options.dryRun) });
    } else {
      const instructionPath = join(dir, 'AGENTS.md');
      if (!options.uninstall) results.push({ path: instructionPath, ...await syncInstructions(instructionPath, CODEX_GUIDELINES, options.dryRun) });
      else results.push(await removeManagedInstructions(instructionPath, options.dryRun));
    }
  }
  return results;
}

async function removeManagedInstructions(path: string, dryRun?: boolean) {
  const original = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return ''; throw error; });
  const found = findManagedBlock(original, path);
  const content = found ? original.slice(0, found.start) + original.slice(found.end) : original;
  const modified = content !== original;
  if (modified && !dryRun) await writeAtomic(path, content);
  return { path, modified };
}
