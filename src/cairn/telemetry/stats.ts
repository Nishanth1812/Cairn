import type Database from 'better-sqlite3';

// Tool names as recorded: the Cairn Context CLI commands, and the native tools the PreToolUse hook sees.
const WEFT_TOOLS = ['search', 'context'];
// Only sweeps count against adoption: a ranged Read after a Cairn Context search is the intended flow, not a miss.
const NATIVE_TOOLS = ['Read-whole', 'Grep', 'Glob', 'Bash-search'];
const SWEEP_LIST = NATIVE_TOOLS.map((tool) => `'${tool}'`).join(',');

export function getStats(db: Database.Database, since?: string) {
  const rows = db.prepare('SELECT tool, COUNT(*) AS calls, COALESCE(SUM(returned_tokens),0) AS returned FROM tool_calls WHERE (? IS NULL OR observed_at>=?) GROUP BY tool')
    .all(since ?? null, since ?? null) as { tool: string; calls: number; returned: number }[];
  const byTool = new Map(rows.map((row) => [row.tool, row]));
  const sum = (tools: string[], key: 'calls' | 'returned') => tools.reduce((total, tool) => total + (byTool.get(tool)?.[key] ?? 0), 0);
  const weftCalls = sum(WEFT_TOOLS, 'calls'), nativeCalls = sum(NATIVE_TOOLS, 'calls');
  const hook = byTool.get('hook_prompt');
  const quality = qualityStats(db, since);
  return {
    // Native sweep counts only exist when the optional per-tool hook was enabled; zero is not evidence that no sweeps happened.
    adoption: { percent: nativeCalls ? Math.round(100 * weftCalls / (weftCalls + nativeCalls)) : null, weftCalls, nativeCalls: nativeCalls || null, nativeCallsObserved: nativeCalls > 0 },
    toolTokens: { calls: weftCalls, returned: sum(WEFT_TOOLS, 'returned') },
    promptHook: { injections: hook?.calls ?? 0, returned: hook?.returned ?? 0 },
    quality,
    // Tells a consumer whether a number was measured. A zero fallbackPercent with no sweep rows means nothing was observed, not that agents never fell back.
    observability: {
      lookups: weftCalls > 0 ? 'observed' : 'none',
      nativeSweeps: nativeCalls > 0 ? 'observed' : 'not-observed',
      fallbackPercent: nativeCalls > 0 && quality.fallbackPercent !== null ? 'measured' : 'not-measured',
      followThroughPercent: quality.followThroughPercent !== null ? 'measured' : 'not-measured',
    },
    byRepo: db.prepare(`SELECT r.display_name AS repo, COUNT(*) AS lookups, COALESCE(SUM(t.returned_tokens), 0) AS returned FROM tool_calls t JOIN repositories r ON r.id = t.repo_id
      WHERE t.tool IN ('search','context') AND (? IS NULL OR t.observed_at>=?) GROUP BY r.id ORDER BY lookups DESC LIMIT 10`).all(since ?? null, since ?? null) as { repo: string; lookups: number; returned: number }[],
  };
}

/** Misses nobody had to report: lookups that came back empty, and searches an agent ran by hand right after asking Cairn. */
export function lookupSignals(db: Database.Database, since?: string) {
  const from = since ?? new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
  // ms marks rows written since lookups started recording it; older rows never stored paths for every mode.
  const empty = db.prepare(`SELECT r.display_name AS repo, t.query AS query, COUNT(*) AS n FROM tool_calls t JOIN repositories r ON r.id = t.repo_id
    WHERE t.tool IN ('search','context') AND t.ms IS NOT NULL AND t.paths IS NULL AND t.query IS NOT NULL AND t.observed_at >= ? GROUP BY r.id, t.query ORDER BY n DESC, MAX(t.id) DESC LIMIT 10`).all(from) as Array<{ repo: string; query: string; n: number }>;
  return { empty, fallbacks: fallbackSignals(db, from) };
}

// Session keys are "<session>-" for lookups and "<session>-<agent>" for hook sweeps, so a sweep belongs to every lookup
// whose key is a prefix of its own. Exact prefix keys are looked up through idx_tool_calls_session; the old LIKE join scanned
// every earlier lookup for every sweep.
function latestLookupFor(db: Database.Database, sweepSession: string, beforeId: number): { query: string | null; repoName: string | null; observedAt: string } | undefined {
  const prefixes = [...sweepSession].map((_, index) => sweepSession.slice(0, index + 1));
  return db.prepare(`SELECT t.query AS query, r.display_name AS repoName, t.observed_at AS observedAt FROM tool_calls t LEFT JOIN repositories r ON r.id = t.repo_id
    WHERE t.tool IN ('search','context') AND t.session IN (${prefixes.map(() => '?').join(',')}) AND t.id < ? ORDER BY t.id DESC LIMIT 1`)
    .get(...prefixes, beforeId) as { query: string | null; repoName: string | null; observedAt: string } | undefined;
}

function fallbackSignals(db: Database.Database, from: string): Array<{ repo: string | null; query: string | null; followed: string }> {
  const sweeps = db.prepare(`SELECT id, session, query, observed_at AS observedAt FROM tool_calls
    WHERE tool IN (${SWEEP_LIST}) AND query IS NOT NULL AND session IS NOT NULL AND observed_at >= ? ORDER BY id DESC`).all(from) as Array<{ id: number; session: string; query: string; observedAt: string }>;
  const out: Array<{ repo: string | null; query: string | null; followed: string }> = [];
  for (const sweep of sweeps) {
    if (out.length >= 10) break;
    const lookup = latestLookupFor(db, sweep.session, sweep.id);
    // Only a sweep within five minutes of the lookup it followed counts as a search "again after a lookup".
    if (!lookup || !(Date.parse(sweep.observedAt) - Date.parse(lookup.observedAt) < 5 * 60 * 1000)) continue;
    out.push({ repo: lookup.repoName, query: lookup.query, followed: sweep.query });
  }
  return out;
}

export function formatSignals({ empty, fallbacks }: ReturnType<typeof lookupSignals>): string[] {
  return [
    ...(empty.length ? [`Returned nothing (last 14 days):\n${empty.map((row) => `  ${row.repo}: ${row.query}${row.n > 1 ? ` (x${row.n})` : ''}`).join('\n')}`] : []),
    ...(fallbacks.length ? [`Searched again after a lookup:\n${fallbacks.map((row) => `  ${row.repo ?? '-'}: ${row.query ?? '-'} -> ${row.followed}`).join('\n')}`] : []),
  ];
}

/** Did Cairn Context answer, or did the agent fall back? Everything comes from rows already written; nothing is estimated. */
function qualityStats(db: Database.Database, since?: string) {
  const s = since ?? null;
  // A lookup "fell back" when the same session ran a sweep after it and before its next Cairn Context lookup.
  const fallback = db.prepare(`SELECT COUNT(*) AS lookups, COALESCE(SUM(EXISTS(
      SELECT 1 FROM tool_calls n WHERE n.session = t.session AND n.tool IN (${SWEEP_LIST}) AND n.id > t.id
        AND n.id < COALESCE((SELECT MIN(w.id) FROM tool_calls w WHERE w.session = t.session AND w.tool IN ('search','context') AND w.id > t.id), 9223372036854775807))), 0) AS fellBack
    FROM tool_calls t WHERE t.tool IN ('search','context') AND t.session IS NOT NULL AND (? IS NULL OR t.observed_at>=?)`).get(s, s) as { lookups: number; fellBack: number };
  const feedback = db.prepare('SELECT kind, COUNT(*) AS n FROM lookup_feedback WHERE (? IS NULL OR observed_at>=?) GROUP BY kind').all(s, s) as { kind: string; n: number }[];
  return {
    followThroughPercent: followThrough(db, s),
    fallbackPercent: fallback.lookups ? Math.round(100 * fallback.fellBack / fallback.lookups) : null,
    feedback: Object.fromEntries(['miss', 'bad_output', 'error'].map((kind) => [kind, feedback.find((r) => r.kind === kind)?.n ?? 0])),
  };
}

/**
 * Of the lookups that returned files, how many were followed (same session, before the next lookup) by a Read of one of them.
 * The closest observable signal that the result was useful; `null` until lookups with recorded paths exist.
 */
function followThrough(db: Database.Database, since: string | null): number | null {
  const rows = db.prepare(`SELECT session, tool, paths FROM tool_calls WHERE session IS NOT NULL AND tool IN ('search','context','Read','Read-whole') AND (paths IS NOT NULL OR tool IN ('search','context'))
    AND (? IS NULL OR observed_at>=?) ORDER BY session, id`).all(since, since) as { session: string; tool: string; paths: string | null }[];
  let eligible = 0, used = 0, session = '', open: Set<string> | null = null, hit = false;
  const close = () => { if (open) { eligible++; if (hit) used++; } open = null; hit = false; };
  for (const row of rows) {
    if (row.session !== session) { close(); session = row.session; }
    const paths = row.paths ? JSON.parse(row.paths) as string[] : [];
    if (row.tool === 'search' || row.tool === 'context') { close(); open = paths.length ? new Set(paths) : null; } // a lookup that returned nothing still ends the previous one
    else if (open && paths.some((path) => open!.has(path))) hit = true;
  }
  close();
  return eligible ? Math.round(100 * used / eligible) : null;
}
