// A cap on a hung hook, not a speed target: typical work is 250-450 ms, and a tighter cap dropped output whenever several sessions started at once.
export const HOOK_BUDGET_MS = 2000;

export async function runHookSafely<T>(hook: () => T | Promise<T>, timeoutMs = HOOK_BUDGET_MS, ceilingMs = HOOK_BUDGET_MS): Promise<T | undefined> {
  const timeout = Math.min(Math.max(timeoutMs, 1), ceilingMs); // Only tests raise the ceiling.
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), timeout); });
  // Clear the timer: a live one keeps the hook process running until the work is done even after the work is done.
  return Promise.race([Promise.resolve().then(hook), expired]).finally(() => clearTimeout(timer));
}
