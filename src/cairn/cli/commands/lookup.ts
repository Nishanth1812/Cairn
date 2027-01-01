// Hot-path CLI handler for `cairn context "<query>"` and `cairn context search ...`.
// Kept isolated from setup, doctor, health, bench, verify, and migration modules so lookups start fast.
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { loadConfig } from '../../config/manager.js';
import { estimateTokens } from '../../core/estimate/tokenEstimator.js';
import { redactSafe } from '../../core/security/redactor.js';
import { exactMatches, searchPattern, SYMBOL_KINDS, symbolsByKind } from '../../context/lookup.js';
import { packContext } from '../../context/packer.js';
import { queryTerms } from '../../context/query.js';
import { rankCandidates } from '../../context/ranker.js';
import { countSearchFiles, searchChunks, searchReferences } from '../../context/search.js';
import { FileLimitExceeded, IndexingInProgress } from '../../indexer/indexer.js';
import { refreshIndex } from '../../indexer/refresh.js';
import { ensureRepoOnboarded, indexWithinLimit } from '../../onboarding/auto.js';
import { onboardWorkspace } from '../../onboarding/workspace.js';
import { isStorageError, storageFailure } from '../../storage/storageErrors.js';
import { recordToolCall } from '../../telemetry/toolCalls.js';
import { contextAnswer, formatContext, formatExact, formatHit, formatReferences, formatSearch, formatSymbols, searchRecord } from '../format.js';
import { database, fail, getDatabaseElapsed, gitRootOf, option, optionsOf, paths, positional, PRIVATE_DIR, repoRow, reportTiming, requireCount, validateFlags, withMigrateWarnings, type Result } from './shared.js';

// A group holding one repeated atom, itself repeated: `(a+)+`, `(\w*)*`, `([a-z]+)+`. Such patterns backtrack exponentially on near-miss lines.
const NESTED_QUANTIFIER = /\((?:\?:)?(?:\\?.|\[[^\]]*\])[+*]\)[+*{]/;

function checkRegexPattern(pattern: string): void {
  try { searchPattern(pattern); } catch (error) { fail(`Invalid --regex pattern: ${(error as Error).message}`, 2); }
  // The search itself stops at a time limit; the common mistake is refused up front with advice instead of a wait.
  if (NESTED_QUANTIFIER.test(pattern)) fail(`--regex pattern "${pattern}" repeats a quantified group, such as (a+)+, which can take minutes on near-miss lines. Use a+ or a flat pattern instead.`, 2);
}

export async function runLookupCommand(args: string[], compactOutput = false): Promise<Result> {
  const [group] = args;
  validateFlags(args);
  // `--refs <symbol>` takes the symbol inline; `search "<symbol>" --refs`, the form agents were taught, takes it from the query words.
  const options = optionsOf(args), refsAt = options.indexOf('--refs');
  const refsMode = refsAt >= 0;
  const refsInline = refsMode && options[refsAt + 1] !== undefined && !options[refsAt + 1]!.startsWith('--') ? options[refsAt + 1] : undefined;
  if (refsMode && group !== 'search') fail('--refs is available with search only.', 2);
  const values = positional(args.slice(1));
  if (!values.length && refsInline === undefined) fail(refsMode ? 'Usage: cairn context search --refs <symbol> [repo], or cairn context search "<symbol>" --refs [repo]' : `Usage: cairn context ${group} <query> [repo]`, 2);
  await mkdir(paths.state, PRIVATE_DIR); // first use on a fresh machine needs no separate init
  const db = database(false);
  try {
    const explicitRepo = option(args, '--repo');
    const last = values.at(-1);
    const cwdRepo = (() => { try { return repoRow(db); } catch { return undefined; } })();
    const namesRepo = !explicitRepo && last !== undefined && values.length > (refsInline !== undefined ? 0 : 1) && !!db.prepare('SELECT 1 FROM repositories WHERE display_name = ? OR id = ?').get(last, last);
    // Inside any git checkout the trailing word is part of the query ("user login" run in repo login searches both words); elsewhere it selects the repo.
    const checkout = gitRootOf(process.cwd()), insideGit = existsSync(join(checkout, '.git'));
    const repoIndex = namesRepo && !insideGit ? values.length - 1 : -1;
    const repoArg = explicitRepo ?? (repoIndex < 0 ? undefined : values[repoIndex]);
    const query = refsInline ?? values.filter((_value, index) => index !== repoIndex).join(' ');
    if (!query) fail(`Usage: cairn context ${group} <query> [repo]`, 2);
    if (group === 'search' && options.includes('--regex')) checkRegexPattern(query); // before any indexing: a bad pattern costs nothing
    const indexingNotices: string[] = []; // lines printed as warnings with the result, not failures
    if (namesRepo && insideGit) indexingNotices.push(`"${last}" is part of the query because this folder is inside ${cwdRepo?.display_name ?? basename(checkout)}; use --repo ${last} to search that repository.`);
    if (namesRepo && !insideGit) indexingNotices.push(`Searching repository ${last}: the last word was taken as the repository name. Use --repo to choose another.`);
    let repos: Array<ReturnType<typeof repoRow>>;
    try { repos = [repoRow(db, repoArg)]; } catch (error) {
      // An unregistered git checkout (a new clone or worktree) is registered and indexed on first use instead of failing.
      if (repoArg) throw error;
      if (!insideGit) {
        // A plain folder that holds repos (a workspace) is searched across all of them.
        repos = (await onboardWorkspace(db, process.cwd(), { spawnIndex: false })).map((child) => repoRow(db, child.id));
        if (!repos.length) throw error;
      } else {
        const onboarding = await ensureRepoOnboarded(process.cwd(), { spawnIndex: false, db });
        const reason = 'reason' in onboarding ? onboarding.reason : undefined; // 'registered': another process finished first
        if (reason === 'disabled') fail(`${checkout} is not registered, and automatic registration is off. Run \`cairn context repos register\` here, or \`cairn context auto on\`.`, 3);
        if (reason === 'protected') fail(`${checkout} is a home, system or temporary folder, which is not indexed automatically. Run \`cairn context repos register\` here to index it anyway.`, 3);
        repos = [repoRow(db, undefined)];
      }
    }
    // The tracked-file limit applies on every path and before any refresh: an over-limit repo that is not indexed yet is
    // reported at once, instead of starting a background index that exits and leaves the search waiting.
    const maxTrackedFiles = (await loadConfig()).maxTrackedFiles, usable: typeof repos = [], skipped: string[] = [];
    for (const candidate of repos) {
      const indexed = db.prepare('SELECT active_generation AS generation FROM repo_index_state WHERE repo_id = ?').get(candidate.id) as { generation: number | null } | undefined;
      const note = indexed?.generation == null ? await indexWithinLimit(candidate.root_path, maxTrackedFiles, db, candidate.id) : null;
      if (note) skipped.push(`${candidate.display_name}: ${note} Raise maxTrackedFiles in ${join(paths.config, 'config.json')} and retry.`); else usable.push(candidate);
    }
    if (!usable.length) fail(skipped.join(' '), 3);
    repos = usable;
    indexingNotices.push(...skipped);
    const refreshStarted = performance.now();
    for (const repo of repos) {
      try {
        await refreshIndex(db, repo.id, repo.root_path, {
          reindex: true,
          maxFiles: maxTrackedFiles,
          onNotice: (message) => indexingNotices.push(`${repo.display_name}: ${message} Raise maxTrackedFiles in ${join(paths.config, 'config.json')} and retry.`),
        });
      }
      catch (error) {
        if (error instanceof FileLimitExceeded) {
          indexingNotices.push(`${repo.display_name}: ${error.message} Raise maxTrackedFiles in ${join(paths.config, 'config.json')} and retry.`);
          continue;
        }
        if (!(error instanceof IndexingInProgress)) throw error;
        const state = db.prepare('SELECT active_generation FROM repo_index_state WHERE repo_id = ?').get(repo.id) as { active_generation: number | null } | undefined;
        if (state?.active_generation == null) return withMigrateWarnings({ code: 0, data: error.message });
        indexingNotices.push(`Indexing ${repo.display_name} in the background; the lock wait expired, so results below use the last ready generation and may be stale. Retry shortly.`);
      }
    }
    reportTiming('db_open', getDatabaseElapsed());
    reportTiming('refresh', performance.now() - refreshStarted);
    const queryStarted = performance.now();
    const multi = repos.length > 1; // a workspace: results carry the repo name as a path prefix
    const prefixed = <T extends { path: string }>(repo: (typeof repos)[number], item: T): T => multi ? { ...item, path: `${repo.display_name}/${item.path}` } : item;
    // Records the call for adoption, with the tokens the agent actually received.
    const sessionId = process.env.CLAUDE_CODE_SESSION_ID;
    const session = sessionId ? `${sessionId}-` : null;
    // Tokens are counted on what the agent receives: the printed text, or the JSON payload under --json.
    const respond = <T>(data: T, text: string, found: Array<{ path: string }> = [], omitted = 0): Result => {
      const shown = text || (refsMode ? `No references. --refs needs a symbol defined in the repository; for any other text use search --exact "${query}".` : 'No matches.');
      reportTiming('query_pack', performance.now() - queryStarted);
      try { recordToolCall(db, { repoId: multi ? null : repos[0]!.id, tool: group!, session, returnedTokens: estimateTokens(compactOutput ? shown : JSON.stringify(data)), ms: Math.round(performance.now() - queryStarted), query: redactSafe(query), paths: multi ? undefined : [...new Set(found.map((item) => item.path))] }); }
      catch (error) { if (isStorageError(error)) throw storageFailure(paths.state, error, 64 * 1024); /* Other telemetry failures must not interrupt the session. */ }
      const warnings = [...indexingNotices, ...(omitted ? [`${omitted} more results omitted (raise --limit or --budget)`] : [])];
      return withMigrateWarnings({ code: 0, data: compactOutput && group === 'search' ? shown : data, ...(warnings.length ? { warnings } : {}) });
    };
    const limit = requireCount(option(args, '--limit'), '--limit', refsMode ? 100 : 20);
    const budget = requireCount(option(args, '--budget'), '--budget', group === 'context' ? 1000 : 1500);
    // Every lookup mode stops at the token budget, so a broad query cannot return tens of thousands of tokens; the first item always fits.
    const fit = <T>(items: T[], text: (item: T) => string): T[] => { let used = 0; const kept: T[] = []; for (const item of items) { used += estimateTokens(text(item)); if (kept.length && used > budget) break; kept.push(item); } return kept; };
    const candidateLimit = Math.max(100, limit);
    const rankedWithMeta = () => {
      const saturatedRepos: typeof repos = [];
      const allHits = repos.flatMap((repo) => {
        const raw = searchChunks(db, repo.id, query, candidateLimit);
        if (raw.length >= candidateLimit) saturatedRepos.push(repo);
        return rankCandidates(raw, query).map((hit) => prefixed(repo, hit));
      }).sort((a, b) => b.score - a.score);
      return { allHits, saturatedRepos };
    };
    if (group === 'search' && refsMode) {
      // Inline form: only an optional repo may follow. Query-word form: exactly one word is the symbol, plus an optional repo.
      const extra = values.length - (repoIndex < 0 ? 0 : 1);
      if (refsInline !== undefined ? extra > 0 : extra !== 1 || /\s/.test(query)) fail('Usage: cairn context search --refs <symbol> [repo], or cairn context search "<symbol>" --refs [repo]', 2);
      const all = repos.flatMap((repo) => searchReferences(db, repo.id, query).map((hit) => prefixed(repo, hit)));
      const shown = fit(all.slice(0, limit), (hit) => `${hit.path}:${hit.line} [${hit.referenceKind}] ${hit.groupName}`);
      const formatted = formatReferences(shown, all.length);
      return respond(shown, formatted, shown, all.length - shown.length);
    }
    if (group === 'search' && (options.includes('--exact') || options.includes('--regex'))) {
      const regex = options.includes('--regex'), within = option(args, '--path')?.replace(/\\/g, '/').toLowerCase();
      const all = repos.flatMap((repo) => exactMatches(db, repo.id, query, { regex, within, pathPrefix: multi ? `${repo.display_name}/` : '' }).map((match) => prefixed(repo, match)));
      // This mode promises every match, so only a budget the caller asked for cuts it below --limit.
      const limited = all.slice(0, requireCount(option(args, '--limit'), '--limit', 100)), shownMatches = option(args, '--budget') === undefined ? limited : fit(limited, (match) => formatExact([match], 1));
      const formatted = formatExact(shownMatches, all.length, all.slice(shownMatches.length));
      return respond(shownMatches, formatted, shownMatches, all.length - shownMatches.length);
    }
    const kind = group === 'search' ? option(args, '--kind') : undefined;
    if (kind) {
      if (!SYMBOL_KINDS.includes(kind)) fail(`--kind for search must be one of ${SYMBOL_KINDS.join(', ')}`, 2);
      // The query's words narrow the list to matching names or paths; `*` lists every symbol of the kind.
      const terms = query === '*' ? [] : (query.match(/[\p{L}\p{N}_]+/gu) ?? []);
      const all = repos.flatMap((repo) => symbolsByKind(db, repo.id, kind, terms).map((hit) => prefixed(repo, hit))), shownHits = fit(all.slice(0, requireCount(option(args, '--limit'), '--limit', 100)), (hit) => formatSymbols([hit], 1));
      return respond(shownHits, formatSymbols(shownHits, all.length), shownHits, all.length - shownHits.length);
    }
    const words = queryTerms(query), kindOf = (word: string) => SYMBOL_KINDS.find((symbolKind) => [symbolKind, `${symbolKind}s`, `${symbolKind}es`].includes(word.toLocaleLowerCase()));
    const isDefinitionWord = (word: string) => /^definitions?$/i.test(word);
    const inferredKind = group === 'search' && words.some(isDefinitionWord) ? words.map(kindOf).find(Boolean) : undefined;
    if (inferredKind) {
      const terms = words.filter((term) => !kindOf(term) && !isDefinitionWord(term));
      const pathTerms = terms.filter((term) => /^(?:frontend|backend|app|routes?|pages?|components?)$/i.test(term));
      const all = repos.flatMap((repo) => symbolsByKind(db, repo.id, inferredKind, terms).filter((hit) => pathTerms.every((term) => hit.path.toLocaleLowerCase().includes(term.toLocaleLowerCase()))).map((hit) => prefixed(repo, hit))), shownHits = fit(all.slice(0, requireCount(option(args, '--limit'), '--limit', 100)), (hit) => formatSymbols([hit], 1));
      return respond(shownHits, formatSymbols(shownHits, all.length), shownHits, all.length - shownHits.length);
    }
    if (group === 'search') {
      const { allHits: ranked, saturatedRepos } = rankedWithMeta();
      const uniqueRanked = ranked.filter((hit, index) => ranked.findIndex((other) => other.path === hit.path) === index);
      const hits = fit(uniqueRanked.slice(0, limit), (hit) => formatHit(hit, query));
      // Avoid a redundant second FTS query unless a repo actually hit its candidate cap.
      const total = saturatedRepos.length === 0
        ? uniqueRanked.length
        : repos.reduce((count, repo) => count + (saturatedRepos.includes(repo) ? countSearchFiles(db, repo.id, query) : new Set(uniqueRanked.filter((h) => !multi || h.path.startsWith(`${repo.display_name}/`)).map((h) => h.path)).size), 0);
      const omitted = Math.max(0, total - hits.length);
      const formatted = `${formatSearch(hits, query)}${omitted ? `\n\n... ${omitted} more results (raise --limit or --budget)` : ''}`;
      return respond(hits.map((hit) => searchRecord(hit, query)), formatted, hits, omitted);
    }
    const { allHits: results } = rankedWithMeta();
    const contextPaths = new Set(results.filter((hit, index) => results.findIndex((other) => other.path === hit.path) === index).slice(0, 2).map((hit) => hit.path));
    const contextHits = compactOutput ? results.filter((hit) => contextPaths.has(hit.path)) : results;
    const packed = packContext(contextHits, budget, query);
    const answer = contextAnswer(packed.items, query);
    return respond({ ...packed, answer }, formatContext(packed.items, query), packed.items, packed.omittedCount);
  } finally { db.close(); }
}
