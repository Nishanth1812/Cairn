import { hasPromptSearchIntent } from '../hooks/promptIntent.js';

type HookInput = { cwd?: string; prompt?: string; filePath?: string; path?: string; pattern?: string; ranged?: boolean; tool?: string; command?: string; session?: string };
// Claude Code writes the payload at once, but a busy machine delivers it late. The wait comes out of the hook's own budget.
const STDIN_WAIT_MS = 1000;
const MAX_HOOK_STDIN_BYTES = 1024 * 1024; // 1 MiB cap prevents a huge stdin payload from spiking hook memory

function parseHookInput(raw: string): HookInput {
  const parsed = JSON.parse(raw) as { session_id?: unknown; agent_id?: unknown; cwd?: unknown; prompt?: unknown; tool_name?: unknown; tool_input?: { file_path?: unknown; path?: unknown; pattern?: unknown; offset?: unknown; limit?: unknown; command?: unknown } };
  return { session: typeof parsed.session_id === 'string' ? `${parsed.session_id}-${typeof parsed.agent_id === 'string' ? parsed.agent_id : ''}` : undefined, cwd: typeof parsed.cwd === 'string' ? parsed.cwd : undefined, prompt: typeof parsed.prompt === 'string' ? parsed.prompt : undefined,
    filePath: typeof parsed.tool_input?.file_path === 'string' ? parsed.tool_input.file_path : undefined, path: typeof parsed.tool_input?.path === 'string' ? parsed.tool_input.path : undefined, pattern: typeof parsed.tool_input?.pattern === 'string' ? parsed.tool_input.pattern : undefined, ranged: parsed.tool_input?.offset != null || parsed.tool_input?.limit != null, tool: typeof parsed.tool_name === 'string' ? parsed.tool_name : undefined, command: typeof parsed.tool_input?.command === 'string' ? parsed.tool_input.command : undefined };
}

/** Ends at the first of: a complete JSON payload (the host may keep stdin open), end of input, byte cap, or the wait limit. */
async function readHookInput(onDropped: (reason: string) => void, timeoutMs = STDIN_WAIT_MS): Promise<HookInput> {
  if (process.stdin.isTTY) return {};
  return new Promise((done) => {
    let raw = '';
    let bytes = 0;
    let settled = false;
    const finish = (input: HookInput) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.destroy(); // an open pipe would keep the process alive
      done(input);
    };
    const timer = setTimeout(() => { onDropped(`payload not complete after ${timeoutMs} ms (${raw.length} bytes read); hook ran without it`); finish({}); }, timeoutMs);
    process.stdin.setEncoding('utf8').on('data', (chunk: string) => {
      bytes += Buffer.byteLength(chunk, 'utf8');
      if (bytes > MAX_HOOK_STDIN_BYTES) {
        onDropped(`payload exceeded ${MAX_HOOK_STDIN_BYTES} byte cap; hook ran without it`);
        finish({});
        return;
      }
      raw += chunk;
      if (!raw.trimEnd().endsWith('}')) return;
      try { finish(parseHookInput(raw)); } catch { /* not complete yet */ }
    }).once('end', () => {
      if (settled) return;
      try { finish(parseHookInput(raw)); }
      catch (error) { onDropped(`payload is not JSON (${raw.length} bytes): ${error instanceof Error ? error.message : String(error)}`); finish({}); }
    }).once('error', (error) => { onDropped(`payload could not be read: ${error.message}`); finish({}); });
  });
}

const EVENTS = new Set(['session-start', 'user-prompt-submit', 'pre-tool-use', 'stop', 'pre-compact', 'maintenance']);

// Kept apart from the command router so a hook only loads the modules it needs (every session start and stop pays this).
export async function runHookCommand(event: string | undefined): Promise<{ code: number; data?: string }> {
  const logFailure = async (error: unknown) => { try { const { hookStateDir, logHookFailure } = await import('../hooks/claude.js'); await logHookFailure(hookStateDir(), error); } catch { /* Hooks must remain silent and successful when state storage is unavailable. */ } };
  const tag = (error: Error) => new Error(`${event ?? 'hook'}: ${error.message}`);
  const started = Date.now();
  try {
    if (!event || !EVENTS.has(event)) { await logFailure(new Error(`Unknown hook event: ${event ?? ''}`)); return { code: 0 }; }
    // Claude Code sends the event payload as JSON on stdin; only the prompt and PreToolUse hooks need it.
    const input: HookInput = event === 'user-prompt-submit' || event === 'pre-tool-use' ? await readHookInput((reason) => void logFailure(tag(new Error(reason)))) : {};
    if (event === 'user-prompt-submit' && !hasPromptSearchIntent(input.prompt ?? '')) return { code: 0 };
    const { HOOK_BUDGET_MS, runHookSafely } = await import('../integrations/claude-code/safeHook.js');
    const remainingBudget = () => Math.max(1, HOOK_BUDGET_MS - (Date.now() - started));
    const data = await runHookSafely(async () => {
      if (event === 'maintenance') { const { runMaintenanceIfDue } = await import('../storage/maintenance.js'); const { hookStateDir } = await import('../hooks/claude.js'); await runMaintenanceIfDue(hookStateDir()); return ''; }
      if (event === 'pre-tool-use') { const { hookStateDir } = await import('../hooks/claude.js'); return (await import('../hooks/prompt.js')).runReadNudge({ stateDir: hookStateDir(), cwd: input.cwd, filePath: input.filePath, path: input.path, pattern: input.pattern, ranged: input.ranged, tool: input.tool, command: input.command, session: input.session }); }
      if (event === 'user-prompt-submit') { const { hookStateDir } = await import('../hooks/claude.js'); return (await import('../hooks/prompt.js')).runPromptHook({ stateDir: hookStateDir(), cwd: input.cwd, prompt: input.prompt ?? '' }); }
      if (event === 'session-start') {
        const [{ hookStateDir, plain, prefetchGitState, runSessionStartHook }, { ensureRepoOnboarded }, { HOOK_BUSY_TIMEOUT_MS }] = await Promise.all([import('../hooks/claude.js'), import('../onboarding/auto.js'), import('../storage/db.js')]);
        const stateDir = hookStateDir();
        prefetchGitState(process.cwd(), stateDir);
        // The hook never starts an indexer (spawnIndex: false) and reuses one database connection across onboarding and context building.
        const onboarded = await ensureRepoOnboarded(process.cwd(), { spawnIndex: false, stateDir, busyTimeoutMs: HOOK_BUSY_TIMEOUT_MS, keepDbOpen: true });
        if ('reason' in onboarded && onboarded.reason === 'not-git') return plain(await (await import('../onboarding/workspace.js')).workspaceHint(process.cwd(), stateDir), 1000);
        const sharedDb = 'db' in onboarded ? onboarded.db : undefined;
        const sharedRepo = 'id' in onboarded && 'rootPath' in onboarded && 'name' in onboarded ? { id: onboarded.id, rootPath: onboarded.rootPath, name: onboarded.name } : undefined;
        try {
          // Even when auto-onboarding is disabled or the folder is protected (e.g. TEMP), an explicitly registered repo still gets session-start context.
          const context = await runSessionStartHook({ stateDir, disableDetachedIndex: true, budgetMs: remainingBudget(), db: sharedDb, repo: sharedRepo });
          // Due at most once a day, and started detached: the hook itself never waits for maintenance.
          (await import('../storage/maintenance.js')).startMaintenanceIfDue(stateDir);
          return context;
        } finally {
          sharedDb?.close();
        }
      }
      const { hookStateDir, runCheckpointHook } = await import('../hooks/claude.js');
      await runCheckpointHook({ stateDir: hookStateDir(), budgetMs: remainingBudget() });
      return '';
    }, remainingBudget(), undefined, (error) => logFailure(tag(error)));
    return { code: 0, data: data || undefined };
  } catch (error) { await logFailure(error); return { code: 0 }; }
}
