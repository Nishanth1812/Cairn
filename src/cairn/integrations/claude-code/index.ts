import { join } from 'node:path';
import { syncInstructions } from '../instructions.js';

export { runHookSafely } from './safeHook.js';

export const CLAUDE_CODE_GUIDELINES = '# Cairn Context Core Guidelines\n- Before any search across files (recursive grep, rg, find, or the Grep and Glob tools), use Cairn: `cairn context "<question>"` returns ranked, token-budgeted code.\n- For every match of a string or pattern, run `cairn context search "<term>" --exact` or `cairn context search "<a|b>" --regex`; add `--path <part>` to narrow. For a symbol\'s usages, run `cairn context search --refs <symbol>`.\n- Grep/Read remain fine for files and line ranges you already know, and for git diff review.\n- Answer from the Cairn result; read only missing lines from files with a narrow range.\n- When a Cairn result is wrong or incomplete, report it: `cairn context feedback "<what was wrong>" --kind miss|bad_output|error --query "<the query you ran>"`.\n- To audit assistant-session retrieval waste, run `cairn optimize audit --consent --project .`; review the report before making changes.';

export function syncClaudeInstructions(repoRoot: string, managedContent = CLAUDE_CODE_GUIDELINES, dryRun = false) {
  return syncInstructions(join(repoRoot, 'CLAUDE.md'), managedContent, dryRun, { confineToDir: repoRoot });
}

export { hookStateDir, installClaudeHooks, nodeCommand, runCheckpointHook, runSessionStartHook, uninstallClaudeHooks } from '../../hooks/claude.js';
