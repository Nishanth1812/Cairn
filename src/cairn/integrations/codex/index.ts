import { join } from 'node:path';
import { syncInstructions } from '../instructions.js';
import { CLAUDE_CODE_GUIDELINES } from '../claude-code/index.js';

export const CODEX_GUIDELINES = CLAUDE_CODE_GUIDELINES;

export function syncCodexInstructions(repoRoot: string, managedContent = CODEX_GUIDELINES, dryRun = false) {
  return syncInstructions(join(repoRoot, 'AGENTS.md'), managedContent, dryRun, { confineToDir: repoRoot });
}
