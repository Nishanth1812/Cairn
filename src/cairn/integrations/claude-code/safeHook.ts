// A cap on a hung hook, not a speed target: typical work is 250-450 ms, and a tighter cap dropped output whenever several sessions started at once.
export const HOOK_BUDGET_MS = 2000;

const TIMED_OUT = Symbol('timed-out');

/**
 * Runs a hook under a time budget and reports every failure through `onFailure`, so nothing is dropped silently.
 * The budget only bounds work that yields: synchronous SQLite calls finish before the timer can fire, so the database
 * opens with a short busy timeout (see storage/db.ts) and an overrun of synchronous work is reported after the fact.
 */
export async function runHookSafely<T>(
  hook: () => T | Promise<T>,
  timeoutMs = HOOK_BUDGET_MS,
  ceilingMs = HOOK_BUDGET_MS,
  onFailure?: (error: Error) => unknown,
): Promise<T | undefined> {
  const timeout = Math.min(Math.max(timeoutMs, 1), ceilingMs); // Only tests raise the ceiling.
  const started = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), timeout); });
  const report = async (error: Error) => { try { await onFailure?.(error); } catch { /* Reporting must never break the host session. */ } };
  try {
    const result = await Promise.race([Promise.resolve().then(hook), expired]);
    if (result === TIMED_OUT) { await report(new Error(`hook exceeded its ${timeout} ms budget and its output was dropped`)); return undefined; }
    const elapsed = Date.now() - started;
    if (elapsed > timeout) await report(new Error(`hook took ${elapsed} ms against a ${timeout} ms budget`));
    return result;
  } catch (error) {
    await report(error instanceof Error ? error : new Error(String(error)));
    return undefined;
  } finally {
    // Clear the timer: a live one keeps the hook process running until the work is done even after the work is done.
    clearTimeout(timer);
  }
}
