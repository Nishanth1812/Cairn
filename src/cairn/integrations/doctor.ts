import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { commandOnPath } from '../core/env.js';
import { readSettingsText } from '../hooks/claude.js';
import { CLAUDE_CODE_GUIDELINES } from './claude-code/index.js';
import { CODEX_GUIDELINES } from './codex/index.js';
import { checkInstructions } from './instructions.js';

export type IntegrationCheck = { id: string; status: 'installed' | 'missing' | 'stale' | 'conflict'; detail?: string; fix?: string; required?: boolean };

// A missing settings file is healthy; one that cannot be parsed is not. The parser's message is left out: it quotes the file.
async function jsonFile(path: string): Promise<{ settings?: Record<string, unknown>; problem?: string }> {
  try {
    const text = await readSettingsText(path);
    return { settings: text === undefined ? undefined : JSON.parse(text) as Record<string, unknown> };
  } catch (error) { return { problem: `${path} ${error instanceof SyntaxError ? 'is not valid JSON' : 'cannot be read'}` }; }
}

function hookCommand(settings: Record<string, unknown> | undefined): string | undefined {
  const hooks = settings?.hooks;
  if (!hooks || typeof hooks !== 'object') return undefined;
  for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop', 'PreCompact', 'PreToolUse']) {
    const entries = (hooks as Record<string, unknown>)[event];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const nested = entry && typeof entry === 'object' ? (entry as { hooks?: unknown }).hooks : undefined;
      if (!Array.isArray(nested)) continue;
      for (const hook of nested) {
        const command = hook && typeof hook === 'object' ? (hook as { command?: unknown }).command : undefined;
        if (typeof command === 'string' && command.includes('# weft-')) return command;
      }
    }
  }
  return undefined;
}

function hookStatus(command: string | undefined): 'missing' | 'installed' | 'stale' {
  if (!command) return 'missing';
  const direct = /^\s*node(?:\.exe)?\s+"((?:\\.|[^"\\])+)"/i.exec(command)?.[1]?.replace(/\\(["$`\\])/g, '$1');
  if (direct) return existsSync(direct) ? 'installed' : 'stale';
  const executable = /^\s*([^\s]+)/.exec(command)?.[1];
  return executable && commandOnPath(executable) ? 'installed' : 'stale';
}

// Events that carry a Cairn Context hook, by event name.
function weftHookEvents(settings: Record<string, unknown> | undefined): string[] {
  const hooks = settings?.hooks;
  if (!hooks || typeof hooks !== 'object') return [];
  return Object.entries(hooks as Record<string, unknown>).filter(([, entries]) => Array.isArray(entries) && entries.some((entry) => {
    const nested = entry && typeof entry === 'object' ? (entry as { hooks?: unknown }).hooks : undefined;
    return Array.isArray(nested) && nested.some((hook) => typeof (hook as { command?: unknown })?.command === 'string' && ((hook as { command: string }).command).includes('# weft-'));
  })).map(([event]) => event);
}

export async function checkIntegrations(home: string): Promise<IntegrationCheck[]> {
  const { settings: claude, problem } = await jsonFile(join(home, '.claude', 'settings.json'));
  // setup removes Claude hooks unless --hooks is passed, and PreToolUse hints only survive with --tool-hints: the fix must keep what is installed.
  const toolHints = weftHookEvents(claude).includes('PreToolUse');
  const hookFix = `cairn context setup --harness claude-code --hooks${toolHints ? ' --tool-hints' : ''}`;
  const requiredHooks = ['SessionStart', 'UserPromptSubmit', 'Stop', 'PreCompact'];
  const hookSettings = claude?.hooks && typeof claude.hooks === 'object' ? claude.hooks as Record<string, unknown> : {};
  const hasRequiredHooks = requiredHooks.every((event) => Array.isArray(hookSettings[event]) && (hookSettings[event] as Array<{ hooks?: unknown }>).some((entry) => Array.isArray(entry.hooks) && (entry.hooks as Array<{ command?: unknown }>).some((hook) => typeof hook.command === 'string' && hook.command.includes('# weft-hook'))));
  const configuredHook = hookCommand(claude);
  const claudeHookStatus = !configuredHook ? 'installed' : hasRequiredHooks ? hookStatus(configuredHook) : 'missing';
  const instructionChecks = await Promise.all([
    checkInstructions(join(home, '.claude', 'CLAUDE.md'), CLAUDE_CODE_GUIDELINES),
    checkInstructions(join(home, '.codex', 'AGENTS.md'), CODEX_GUIDELINES),
    checkInstructions(join(home, '.config', 'opencode', 'AGENTS.md'), CODEX_GUIDELINES),
  ]);
  const harnessDirs = [join(home, '.claude'), join(home, '.codex'), join(home, '.config', 'opencode')];
  const anyInstalled = instructionChecks.some((result) => result.matches);
  const instructions: IntegrationCheck[] = instructionChecks.map((result, index) => {
    const id = ['claude-code instructions', 'codex instructions', 'opencode instructions'][index]!;
    const required = index === 0 ? (!anyInstalled || existsSync(harnessDirs[0]!)) : existsSync(harnessDirs[index]!);
    // setup refuses a file with damaged markers, so suggesting it would only fail: the file needs a hand edit.
    if (result.damaged) return { id, status: 'conflict', detail: result.diff, fix: 'keep one BEGIN and one END marker in that file, or remove both', required: true };
    // Claude setup without --hooks uninstalls them, so its fix must carry the flags for whatever is installed.
    const fix = index === 0 && configuredHook ? hookFix : `cairn context setup --harness ${['claude-code', 'codex', 'opencode'][index]!}`;
    return { id, status: result.matches ? 'installed' : 'missing', ...(!result.matches ? { fix } : {}), ...(required ? { required: true } : {}) };
  });
  // Hooks are opt-in: no hooks is a normal, healthy install. The status stays `installed`; the detail says what the opt-in adds.
  const hooks: IntegrationCheck = problem ? { id: 'claude-code hooks', status: 'conflict', detail: problem, fix: 'repair that file, then run cairn context doctor again' }
    : !configuredHook
    ? { id: 'claude-code hooks', status: 'installed', detail: 'hooks not installed (opt-in: add --hooks)' }
    : claudeHookStatus === 'installed' ? { id: 'claude-code hooks', status: 'installed' }
      : { id: 'claude-code hooks', status: claudeHookStatus, detail: claudeHookStatus === 'stale' ? 'stale command path' : 'hooks partially installed; required hooks are missing', fix: hookFix };
  // An output-compression hook (caveman) can replace function bodies in Read and git diff output with "body elided", which defeats a search that points at that code. Agents reported it four times.
  const compression: IntegrationCheck[] = JSON.stringify(claude?.hooks ?? {}).toLowerCase().includes('caveman')
    ? [{ id: 'output compression', status: 'conflict', detail: 'a caveman hook can replace code with "body elided" in Read and git diff output', fix: 'exclude source files from its compression, or recover text with caveman_retrieve' }]
    : [];
  return [hooks, ...instructions, ...compression];
}
