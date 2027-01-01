// Orchestrates the read-only, consent-gated audit. One report shape serves every host so
// opportunities stay comparable: Claude Code transcripts, Codex rollouts and the OpenCode
// SQLite database are read the same read-only way, but each host's gaps stay explicit in
// its limitations instead of being smoothed over. The audit aggregates observations,
// separates provider-reported usage from estimates, ranks only observed opportunities and
// never infers subscription quota, dollars, or unobserved categories.
import { existsSync, statSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { ClaudeTranscript, emptyObservations, listClaudeProjects, claudeProjectsRoot, type ProjectListing } from './claudeTranscript.js';
import { CodexTranscript, listCodexProjects, codexProjectsRoot } from './codexTranscript.js';
import { opencodeDatabasePath, readOpenCodeDatabase, type OpenCodeSessionSummary } from './opencodeTranscript.js';
import { clipTarget, identityKey, redactAndClip, redactPath, type LargeOutputObservation, type ReadObservation, type SearchObservation, type UsageTotals } from './observations.js';
import { redactSafe } from '../core/security/redactor.js';
import { DataError } from './errors.js';
import { selectProjects } from './projects.js';
import { hostCoverage } from './hosts.js';

export { DataError } from './errors.js';

export type AuditHost = 'claude-code' | 'codex' | 'opencode';

export interface AuditBounds {
  projectsPresent: number;
  projectsScanned: number;
  sessionsScanned: number;
  sessionsSkipped: number;
  bytesRead: number;
  linesRead: number;
  malformedLines: number;
}

export interface UsageModelTotals { sessions: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number; reasoningTokens?: number }
interface UsageRecord { id: string; usage: UsageTotals; usageByModel?: Record<string, UsageTotals> }

export interface ReadRow { project: string; session: string; path: string; reads: number; identicalRepeats: number; versions: number; rangedReads?: number; readChars?: number; firstTimestamp?: string; lastTimestamp?: string }

export interface SearchRow { project: string; session: string; tool: string; pattern: string; searchPath: string; calls: number; glob?: string; type?: string; include?: string }

export interface AuditReport {
  host: AuditHost;
  scope: { project: string | null; sessionId?: string };
  bounds: AuditBounds;
  usage: {
    source: 'provider-reported-per-message-or-estimate';
    sessionsWithProviderUsage: number;
    sessionsWithoutProviderUsage: number;
    estimatedTokensWithoutUsage: number;
    // Provider-reported token totals across the audited sessions. Never cost, never quota.
    totals: UsageTotals;
    byModel: Record<string, UsageModelTotals>;
    notes: string[];
  };
  opportunities: {
    repeatedReads: ReadRow[];
    repeatedSearches: SearchRow[];
    largeToolOutputs: { count: number; chars: number; estimatedTokens: number; samples: { tool: string; target: string; chars: number }[] };
  };
  byProject: Array<{ project: string; sessions: number; repeatedReads: number; identicalReReads: number; repeatedSearches: number; largeOutputs: number; largeChars: number }>;
  coverage: { id: AuditHost; label: string; reader: 'implemented' | 'not implemented'; categories: Record<string, { coverage: string; detail: string }> };
  limitations: string[];
  overhead: { elapsedMs: number };
  // Per-session counts, present only when requested (Claude Code): joined with Cairn Context telemetry by session id.
  sessions?: Array<{ sessionId: string; project: string; nativeSearchCalls: number; largeOutputCount: number }>;
}

export interface AuditOptions { home: string; explicitHome?: boolean; project?: string; sessionId?: string; maxSessions?: number; host?: AuditHost; recent?: boolean; perSession?: boolean }

const MAX_ROWS = 10;
const estimate = (chars: number): number => Math.round(chars / 4 * 1.1);

function fileMtime(path: string): number {
  try { return statSync(path).mtimeMs; } catch { return Number.NEGATIVE_INFINITY; }
}

function selectSession<T extends { sessionId: string }>(sessions: T[], sessionId: string | undefined, host: string): T[] {
  if (sessionId === undefined) return sessions;
  const matches = sessions.filter((session) => session.sessionId === sessionId);
  if (!matches.length) throw new DataError(`No ${host} session with ID "${sessionId}" was found in the selected project(s).`);
  if (matches.length > 1) throw new DataError(`Session ID "${sessionId}" matches multiple ${host} transcripts; narrow the audit with --project.`);
  return matches;
}

// What the aggregation needs from any host's per-session summary. Hosts differ only in how
// they obtain these values; the ranking below is shared so it cannot drift per host.
interface NormalizedSession {
  project: string;
  sessionId: string;
  usage: UsageTotals | null;
  usageByModel: Record<string, UsageTotals>;
  usageRecords?: UsageRecord[];
  toolResultChars: number;
  reads: ReadObservation[];
  searches: SearchObservation[];
  largeOutputs: LargeOutputObservation[];
  largeOutputCount: number;
  largeOutputChars: number;
  nativeSearchCalls?: number;
  imageResults?: number;
  messages?: number;
  parts?: number;
  malformedRows?: number;
}

interface BuildInput {
  host: AuditHost;
  project: string | null;
  sessionId?: string;
  bounds: AuditBounds;
  sessions: NormalizedSession[];
  limitations: string[];
  usageNote: string;
  started: number;
  home: string;
  explicitHome?: boolean;
}

const zeroUsage = (): UsageTotals => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 });
function addUsageTotals(a: UsageTotals, b: UsageTotals): UsageTotals {
  const result: UsageTotals = { inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens, cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens, cacheCreationTokens: a.cacheCreationTokens + b.cacheCreationTokens };
  if (a.reasoningTokens !== undefined || b.reasoningTokens !== undefined) result.reasoningTokens = (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0);
  return result;
}
function subtractUsageTotals(a: UsageTotals, b: UsageTotals): UsageTotals {
  const result: UsageTotals = { inputTokens: Math.max(0, a.inputTokens - b.inputTokens), outputTokens: Math.max(0, a.outputTokens - b.outputTokens), cacheReadTokens: Math.max(0, a.cacheReadTokens - b.cacheReadTokens), cacheCreationTokens: Math.max(0, a.cacheCreationTokens - b.cacheCreationTokens) };
  if (a.reasoningTokens !== undefined || b.reasoningTokens !== undefined) result.reasoningTokens = Math.max(0, (a.reasoningTokens ?? 0) - (b.reasoningTokens ?? 0));
  return result;
}
function hasUsage(usage: UsageTotals): boolean {
  return usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheCreationTokens + (usage.reasoningTokens ?? 0) > 0;
}
function addUsageToAggregate(target: UsageTotals, usage: UsageTotals): void {
  target.inputTokens += usage.inputTokens;
  target.outputTokens += usage.outputTokens;
  target.cacheReadTokens += usage.cacheReadTokens;
  target.cacheCreationTokens += usage.cacheCreationTokens;
  if (usage.reasoningTokens !== undefined) target.reasoningTokens = (target.reasoningTokens ?? 0) + usage.reasoningTokens;
}
function addModelUsage(totals: Map<string, UsageModelTotals>, model: string, usage: UsageTotals, countSession = true): void {
  const total = totals.get(model) ?? { sessions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
  if (countSession) total.sessions++;
  total.inputTokens += usage.inputTokens;
  total.outputTokens += usage.outputTokens;
  total.cacheReadTokens += usage.cacheReadTokens;
  total.cacheCreationTokens += usage.cacheCreationTokens;
  if (usage.reasoningTokens !== undefined) total.reasoningTokens = (total.reasoningTokens ?? 0) + usage.reasoningTokens;
  totals.set(model, total);
}

function buildReport(input: BuildInput): AuditReport {
  const aggregated = emptyObservations();
  const modelTotals = new Map<string, UsageModelTotals>();
  const reads = new Map<string, ReadRow>();
  const searches = new Map<string, SearchRow>();
  const usageRecordValues = new Map<string, Set<string>>();
  const conflictingUsageIds = new Set<string>();
  const largeSamples: { tool: string; target: string; chars: number }[] = [];
  // Per-project rollup: users act per repo, so findings are grouped by project.
  const projectTotals = new Map<string, { project: string; sessions: number; repeatedReads: number; identicalReReads: number; repeatedSearches: number; largeOutputs: number; largeChars: number }>();
  const projectTally = (name: string): { project: string; sessions: number; repeatedReads: number; identicalReReads: number; repeatedSearches: number; largeOutputs: number; largeChars: number } => {
    let tally = projectTotals.get(name);
    if (!tally) { tally = { project: name, sessions: 0, repeatedReads: 0, identicalReReads: 0, repeatedSearches: 0, largeOutputs: 0, largeChars: 0 }; projectTotals.set(name, tally); }
    return tally;
  };
  let sessionsWithProviderUsage = 0;
  let sessionsWithoutProviderUsage = 0;
  let estimatedTokensWithoutUsage = 0;

  for (const summary of input.sessions) {
    if (summary.usage) {
      sessionsWithProviderUsage++;
      const records = summary.usageRecords ?? [];
      const keyedUsage = records.reduce((total, record) => addUsageTotals(total, record.usage), zeroUsage());
      const remainder = subtractUsageTotals(summary.usage, keyedUsage);
      addUsageToAggregate(aggregated.usage, remainder);
      const modelSessionKeys = new Set<string>();
      for (const [model, usage] of Object.entries(summary.usageByModel)) {
        modelSessionKeys.add(model);
        const keyed = records.reduce((total, record) => addUsageTotals(total, record.usageByModel?.[model] ?? zeroUsage()), zeroUsage());
        const unkeyed = subtractUsageTotals(usage, keyed);
        addModelUsage(modelTotals, model, unkeyed, false);
        if (hasUsage(unkeyed)) modelSessionKeys.add(model);
      }
      for (const record of records) {
        const value = JSON.stringify([record.usage, record.usageByModel ?? {}]);
        const key = `${input.host}|${record.id}`;
        const previous = usageRecordValues.get(key);
        if (previous?.has(value)) continue;
        if (previous) { conflictingUsageIds.add(key); previous.add(value); }
        else usageRecordValues.set(key, new Set([value]));
        addUsageToAggregate(aggregated.usage, record.usage);
        for (const [model, usage] of Object.entries(record.usageByModel ?? {})) {
          addModelUsage(modelTotals, model, usage, false);
          modelSessionKeys.add(model);
        }
      }
      for (const model of modelSessionKeys) (modelTotals.get(model) as UsageModelTotals).sessions++;
    } else {
      // No provider-reported usage in a session means the token side is only estimable there.
      sessionsWithoutProviderUsage++;
      estimatedTokensWithoutUsage += estimate(summary.toolResultChars);
    }
    const tally = projectTally(summary.project);
    tally.sessions++;
    // Per-session rows, keyed so sessions stay isolated (cross-session reuse is not serviceable).
    for (const read of summary.reads) {
      const key = `${summary.project}|${summary.sessionId}|${identityKey(read.path)}`;
      const row = reads.get(key) ?? { project: summary.project, session: summary.sessionId, path: read.path, reads: 0, identicalRepeats: 0, versions: 0, rangedReads: 0, readChars: 0, firstTimestamp: read.firstTimestamp, lastTimestamp: read.lastTimestamp };
      row.reads += read.reads;
      row.rangedReads = (row.rangedReads ?? 0) + (read.rangedReads ?? 0);
      row.identicalRepeats += read.identicalRepeats;
      row.versions += read.versions;
      row.readChars = (row.readChars ?? 0) + (read.readChars ?? 0);
      if (read.lastTimestamp) row.lastTimestamp = read.lastTimestamp;
      reads.set(key, row);
      tally.repeatedReads += read.reads;
      tally.identicalReReads += read.identicalRepeats;
    }
    for (const search of summary.searches) {
      // The identity includes the filters: the same pattern under a different glob/type/include
      // is a different search, not a repeat of the same one.
      const key = `${summary.project}|${summary.sessionId}|${search.tool}|${search.pattern}|${identityKey(search.searchPath)}|${search.glob ?? ''}|${search.type ?? ''}|${search.include ?? ''}`;
      const row = searches.get(key) ?? { project: summary.project, session: summary.sessionId, tool: search.tool, pattern: search.pattern, searchPath: search.searchPath, calls: 0, ...(search.glob ? { glob: search.glob } : {}), ...(search.type ? { type: search.type } : {}), ...(search.include ? { include: search.include } : {}) };
      row.calls += search.calls;
      searches.set(key, row);
      tally.repeatedSearches += search.calls;
    }
    aggregated.largeOutputCount += summary.largeOutputCount;
    aggregated.largeOutputChars += summary.largeOutputChars;
    tally.largeOutputs += summary.largeOutputCount;
    tally.largeChars += summary.largeOutputChars;
    for (const sample of summary.largeOutputs.slice(0, 2)) largeSamples.push({ tool: sample.tool, target: clipTarget(sample.target), chars: sample.chars });
  }

  const inventory = hostCoverage(input.home, { ignoreEnv: input.explicitHome }).find((entry) => entry.id === input.host);
  if (!inventory) throw new DataError('Host coverage table failed to load.');
  return {
    host: input.host,
    scope: {
      project: input.project ?? (input.sessionId && input.sessions.length === 1 ? input.sessions[0]!.project : null),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    },
    bounds: input.bounds,
    usage: {
      source: 'provider-reported-per-message-or-estimate',
      sessionsWithProviderUsage,
      sessionsWithoutProviderUsage,
      estimatedTokensWithoutUsage,
      totals: { ...aggregated.usage },
      byModel: Object.fromEntries([...modelTotals.entries()].sort()),
      notes: [
        input.usageNote,
        'Cache reads and cache creation are reported separately and never merged.',
        ...(conflictingUsageIds.size ? [`${conflictingUsageIds.size} repeated request identity/identities carried different usage snapshots; both were retained because neither can be assumed final.`] : []),
      ],
    },
    opportunities: {
      repeatedReads: [...reads.values()].sort((a, b) => b.identicalRepeats - a.identicalRepeats || b.reads - a.reads).slice(0, MAX_ROWS),
      repeatedSearches: [...searches.values()].sort((a, b) => b.calls - a.calls).slice(0, MAX_ROWS),
      largeToolOutputs: {
        count: aggregated.largeOutputCount,
        chars: aggregated.largeOutputChars,
        estimatedTokens: estimate(aggregated.largeOutputChars),
        samples: largeSamples.sort((a, b) => b.chars - a.chars).slice(0, MAX_ROWS),
      },
    },
    byProject: [...projectTotals.values()].sort((a, b) => b.largeChars + b.identicalReReads - (a.largeChars + a.identicalReReads)),
    coverage: { id: inventory.id, label: inventory.label, reader: inventory.reader, categories: inventory.categories },
    limitations: input.sessionId
      ? [...input.limitations, 'The selected session ID identifies a transcript; whether that session is still running is unknown.']
      : input.limitations,
    overhead: { elapsedMs: Math.round((performance.now() - input.started) * 10) / 10 },
  };
}

async function runClaudeAudit(options: AuditOptions, maxSessions: number, started: number): Promise<AuditReport> {
  const root = claudeProjectsRoot(options.home);
  if (!existsSync(root)) throw new DataError(`No Claude Code local data found at ${root}. Either Claude Code has not run here, or its session data lives somewhere else.`);
  const all = await listClaudeProjects(options.home);
  if (!all.length) throw new DataError(`No Claude Code project transcripts found under ${root}. Either Claude Code has not run here, or its session data lives somewhere else.`);
  const listings = selectProjects(all, options.project, 'Claude Code', false);

  const bounds: AuditBounds = { projectsPresent: all.length, projectsScanned: listings.length, sessionsScanned: 0, sessionsSkipped: 0, bytesRead: 0, linesRead: 0, malformedLines: 0 };
  const sessions: NormalizedSession[] = [];
  const readFailures: { session: string; reason: string }[] = [];

  const queued = selectSession(listings.flatMap((listing) => listing.sessions.map((session) => ({ project: listing.project, ...session, recentTime: options.recent ? fileMtime(session.file) : undefined }))), options.sessionId, 'Claude Code');
  if (options.sessionId) bounds.projectsScanned = new Set(queued.map((session) => session.project)).size;
  // Largest first when the session cap is hit: the sessions most likely to hold complete
  // multi-file work are the audited ones. The cap and any skipped sessions are always reported.
  queued.sort(options.recent
    ? (a, b) => (b.recentTime as number) - (a.recentTime as number) || a.file.localeCompare(b.file)
    : (a, b) => (b.bytes ?? 0) - (a.bytes ?? 0));
  for (const entry of queued) {
    if (bounds.sessionsScanned >= maxSessions) { bounds.sessionsSkipped++; continue; }
    const transcript = new ClaudeTranscript(entry.sessionId, entry.file, entry.project, entry.bytes ?? 0);
    try { await transcript.read(); }
    catch (error) {
      // A failed read is unknown data, never a zero contribution: report it and move on.
      bounds.sessionsSkipped++;
      readFailures.push({ session: entry.file, reason: error instanceof Error ? `${(error as NodeJS.ErrnoException).code ?? 'error'}: ${error.message}` : String(error) });
      continue;
    }
    bounds.sessionsScanned++;
    bounds.bytesRead += entry.bytes ?? 0;
    bounds.linesRead += transcript.lines;
    bounds.malformedLines += transcript.malformedLines;
    sessions.push(transcript.summary());
  }

  const limitations: string[] = [
    'Read-only: this run opened host files for reading only, installed nothing and changed nothing.',
    'Claude Code transcript layout is undocumented; counts can be incomplete when sessions are truncated, rotated, or being written concurrently, and a host version change can change what is observable. The per-session subdirectories holding agent transcripts are also an undocumented detail.',
    'Provider token counts are API accounting recorded per assistant message. They say nothing measured about subscription quota or cost, and this report never converts them into either.',
    'Repeated provider requests are deduplicated only when message and request identity are both available and totals match; anonymous usage remains summed per file, and conflicting snapshots are retained and flagged.',
    'Token estimates use the project estimator (chars/4 x 1.1), not a model tokenizer.',
    'Reports contain file paths, search patterns, sizes and truncated content fingerprints - never file or output content. Redaction of incidental secrets in those text fields is best-effort and not a guarantee.',
    'Reads and searches are counted within one session only, so cross-session reuse is never claimed.',
    'Versions: a full read is a new version when its content differs. Ranged reads (offset/limit) are reported separately and count as one version of a file until an edit to that file starts another.',
    'Shell searches (rg, grep, find, findstr, Select-String) run through Bash or PowerShell are counted as searches by their first word; the pattern is the first operand or the -e/-name value, best-effort and redacted. Pipe filters and git grep are not counted.',
    'Reinstate nothing: this audit does not deduplicate, compact or rewrite anything and installs no hooks.',
  ];
  const imageResults = sessions.reduce((total, session) => total + (session.imageResults ?? 0), 0);
  if (imageResults > 0) limitations.push(`${imageResults} image tool result(s) were measured by their encoded size; image content is never stored.`);
  if (options.recent) limitations.push('Recent-first selection uses transcript file modification time as an estimate, not a host session timestamp; ties use file path order.');
  if (readFailures.length > 0) limitations.push(`${readFailures.length} session file(s) could not be read and are excluded as unknown: ${readFailures.map((entry) => `${entry.session} (${entry.reason})`).join('; ')}`);
  if (bounds.malformedLines > 0) limitations.push(`${bounds.malformedLines} transcript line(s) were unparseable and skipped; this commonly includes lines being written while the file was read.`);
  const withoutUsage = sessions.filter((session) => !session.usage).length;
  if (withoutUsage > 0) limitations.push(`${withoutUsage} of ${sessions.length} audited sessions carry no provider-reported usage; their token side is only estimated (from observed tool-result sizes; assistant commentary is not measurable).`);
  if (bounds.sessionsSkipped > 0) limitations.push(`${bounds.sessionsSkipped} session file(s) beyond the ${maxSessions}-session cap were not scanned; rerun with --project to focus scope instead of inferring from partial data.`);

  const report = buildReport({
    host: 'claude-code',
    project: options.project ?? null,
    sessionId: options.sessionId,
    bounds,
    sessions,
    limitations,
    usageNote: 'Token counts are taken verbatim per assistant message when the host records usage, and summed per model; sessions without usage are estimated and separately flagged.',
    started,
    home: options.home,
    explicitHome: options.explicitHome,
  });
  if (!options.perSession) return report;
  return { ...report, sessions: sessions.map((session) => ({ sessionId: session.sessionId, project: session.project, nativeSearchCalls: session.nativeSearchCalls ?? 0, largeOutputCount: session.largeOutputCount })) };
}

async function runCodexAudit(options: AuditOptions, maxSessions: number, started: number): Promise<AuditReport> {
  const codexOpts = { ignoreEnv: options.explicitHome === true };
  const root = codexProjectsRoot(options.home, codexOpts);
  if (!existsSync(root)) throw new DataError(`No Codex local data found at ${root}. Either Codex has not run here, or its session data lives somewhere else (CODEX_HOME).`);
  let all: ProjectListing[];
  try {
    all = await listCodexProjects(options.home, codexOpts);
  } catch (error) {
    throw new DataError(`Codex session directory under ${root} could not be listed (${error instanceof Error && 'code' in error ? String((error as { code?: unknown }).code ?? 'error') : 'error'}: ${error instanceof Error ? error.message : String(error)}); its sessions are excluded as unknown.`);
  }
  if (!all.length) throw new DataError(`No Codex session rollouts found under ${root}. Either Codex has not run here, or its session data lives somewhere else (CODEX_HOME).`);
  const listings = selectProjects(all, options.project, 'Codex', true);

  const bounds: AuditBounds = { projectsPresent: all.length, projectsScanned: listings.length, sessionsScanned: 0, sessionsSkipped: 0, bytesRead: 0, linesRead: 0, malformedLines: 0 };
  const sessions: NormalizedSession[] = [];
  const readFailures: { session: string; reason: string }[] = [];

  const queued = selectSession(listings.flatMap((listing) => listing.sessions.map((session) => ({ project: listing.project, ...session, recentTime: options.recent ? fileMtime(session.file) : undefined }))), options.sessionId, 'Codex');
  if (options.sessionId) bounds.projectsScanned = new Set(queued.map((session) => session.project)).size;
  queued.sort(options.recent
    ? (a, b) => (b.recentTime as number) - (a.recentTime as number) || a.file.localeCompare(b.file)
    : (a, b) => (b.bytes ?? 0) - (a.bytes ?? 0));
  for (const entry of queued) {
    if (bounds.sessionsScanned >= maxSessions) { bounds.sessionsSkipped++; continue; }
    const transcript = new CodexTranscript(entry.sessionId, entry.file, entry.project, entry.bytes ?? 0);
    try { await transcript.read(); }
    catch (error) {
      bounds.sessionsSkipped++;
      readFailures.push({ session: entry.file, reason: error instanceof Error ? `${(error as NodeJS.ErrnoException).code ?? 'error'}: ${error.message}` : String(error) });
      continue;
    }
    bounds.sessionsScanned++;
    bounds.bytesRead += entry.bytes ?? 0;
    bounds.linesRead += transcript.lines;
    bounds.malformedLines += transcript.malformedLines;
    sessions.push(transcript.summary());
  }

  const limitations: string[] = [
    'Read-only: this run opened host files for reading only, installed nothing and changed nothing.',
    'Codex rollout layout is verified against upstream openai/codex but is not a documented stable API; a host version change can change what is observable.',
    'Compressed rollouts (rollout-*.jsonl.zst) and archived_sessions/ are excluded, not counted as zero: sessions visible only there are not part of this audit.',
    'Repeated reads and searches are not reported for Codex: file access goes through opaque shell commands, so no per-file read identity is fabricated. Tool calls and output sizes are still measured.',
    'Per-model usage attributes each response delta to the model named by the most recent turn_context line; sessions without one attribute to unknown.',
    'Provider token counts are API accounting recorded per response. They say nothing measured about subscription quota or cost, and this report never converts them into either.',
    'Token estimates use the project estimator (chars/4 x 1.1), not a model tokenizer.',
    'Reports contain executable names, tool names, sizes and truncated content fingerprints - never command arguments, file content or tool output content. Redaction of incidental secrets in those text fields is best-effort and not a guarantee.',
    'Sessions are counted within one rollout only, so cross-session reuse is never claimed.',
    'Reinstate nothing: this audit does not deduplicate, compact or rewrite anything and installs no hooks.',
  ];
  if (options.recent) limitations.push('Recent-first selection uses rollout file modification time as an estimate, not a host session timestamp; ties use file path order.');
  if (readFailures.length > 0) limitations.push(`${readFailures.length} session file(s) could not be read and are excluded as unknown: ${readFailures.map((entry) => `${entry.session} (${entry.reason})`).join('; ')}`);
  if (bounds.malformedLines > 0) limitations.push(`${bounds.malformedLines} rollout line(s) were unparseable and skipped; this commonly includes lines being written while the file was read.`);
  const withoutUsage = sessions.filter((session) => !session.usage).length;
  if (withoutUsage > 0) limitations.push(`${withoutUsage} of ${sessions.length} audited sessions carry no provider-reported usage; their token side is only estimated (from observed tool-result sizes; assistant commentary is not measurable).`);
  if (bounds.sessionsSkipped > 0) limitations.push(`${bounds.sessionsSkipped} session file(s) beyond the ${maxSessions}-session cap were not scanned; rerun with --project to focus scope instead of inferring from partial data.`);

  return buildReport({
    host: 'codex',
    project: options.project ?? null,
    sessionId: options.sessionId,
    bounds,
    sessions,
    limitations,
    usageNote: 'Token counts are the latest cumulative snapshot per session, never a sum of snapshots; per-response deltas only attribute them to models and are summed per model.',
    started,
    home: options.home,
    explicitHome: options.explicitHome,
  });
}

async function runOpenCodeAudit(options: AuditOptions, maxSessions: number, started: number): Promise<AuditReport> {
  const database = opencodeDatabasePath({ home: options.home, ...(options.explicitHome ? { env: {} } : {}) });
  const summary = await readOpenCodeDatabase(database, { project: options.project, sessionId: options.sessionId, maxSessions });
  if (!summary.bounds.sessionsListed) throw new DataError(`No OpenCode sessions found in ${database}. Either OpenCode has not run here, or its database lives somewhere else (XDG_DATA_HOME / OPENCODE_DB).`);
  const sessions: NormalizedSession[] = summary.sessions.map((session: OpenCodeSessionSummary) => ({
    project: session.project,
    sessionId: session.sessionId,
    usage: session.usage,
    usageByModel: session.usageByModel,
    messages: session.messages,
    parts: session.parts,
    malformedRows: session.malformedRows,
    toolResultChars: session.toolResultChars,
    reads: session.reads,
    searches: session.searches,
    largeOutputs: session.largeOutputs,
    largeOutputCount: session.largeOutputCount,
    largeOutputChars: session.largeOutputChars,
  }));
  const bounds: AuditBounds = {
    projectsPresent: summary.bounds.projectsListed,
    projectsScanned: summary.bounds.projectsScanned,
    sessionsScanned: sessions.length,
    sessionsSkipped: summary.bounds.sessionsSkipped,
    bytesRead: sessions.length ? summary.bytes : 0,
    linesRead: sessions.reduce((total, session) => total + (session.messages ?? 0) + (session.parts ?? 0), 0),
    malformedLines: sessions.reduce((total, session) => total + (session.malformedRows ?? 0), 0),
  };

  const limitations = [...summary.limitations];
  if (bounds.malformedLines > 0) limitations.push(`${bounds.malformedLines} message/part row(s) were unparseable and skipped; this commonly includes rows being written while the database was read.`);
  const withoutUsage = sessions.filter((session) => !session.usage).length;
  if (withoutUsage > 0) limitations.push(`${withoutUsage} of ${sessions.length} audited sessions carry no provider-reported usage; their token side is only estimated (from observed tool-result sizes; assistant commentary is not measurable).`);
  if (summary.bounds.sessionsSkipped > summary.skipped.length) limitations.push(`${summary.bounds.sessionsSkipped - summary.skipped.length} matching session(s) beyond the ${maxSessions}-session cap were not scanned; rerun with --project to focus scope instead of inferring from partial data.`);

  return buildReport({
    host: 'opencode',
    project: options.project ?? null,
    sessionId: options.sessionId,
    bounds,
    sessions,
    limitations,
    usageNote: 'Token counts are taken verbatim per assistant message when the host records usage, and summed per model; sessions without usage are estimated and separately flagged.',
    started,
    home: options.home,
    explicitHome: options.explicitHome,
  });
}

// The one place every host's report passes through before it is returned. Readers redact their own
// observations, and this pass redacts the text fields again, so a reader that forgets cannot leak a
// path, pattern, label or message into the output. Counts, sizes and identities are left untouched.
export function redactReport(report: AuditReport): AuditReport {
  const clean = (text: string): string => redactSafe(text);
  return {
    ...report,
    scope: { ...report.scope, ...(report.scope.project === null ? {} : { project: clean(report.scope.project) }) },
    opportunities: {
      ...report.opportunities,
      repeatedReads: report.opportunities.repeatedReads.map((row) => ({ ...row, project: clean(row.project), session: clean(row.session), path: redactPath(row.path) })),
      repeatedSearches: report.opportunities.repeatedSearches.map((row) => ({
        ...row,
        project: clean(row.project),
        pattern: redactAndClip(row.pattern),
        searchPath: redactAndClip(row.searchPath),
        ...(row.glob === undefined ? {} : { glob: redactAndClip(row.glob) }),
        ...(row.type === undefined ? {} : { type: redactAndClip(row.type) }),
        ...(row.include === undefined ? {} : { include: redactAndClip(row.include) }),
      })),
      largeToolOutputs: {
        ...report.opportunities.largeToolOutputs,
        samples: report.opportunities.largeToolOutputs.samples.map((sample) => ({ ...sample, tool: clean(sample.tool), target: clipTarget(clean(sample.target)) })),
      },
    },
    byProject: report.byProject.map((row) => ({ ...row, project: clean(row.project) })),
    limitations: report.limitations.map(clean),
  };
}

export async function runAudit(options: AuditOptions): Promise<AuditReport> {
  const started = performance.now();
  const maxSessions = options.maxSessions ?? 500;
  const host = options.host ?? 'claude-code';
  if (host === 'codex') return redactReport(await runCodexAudit(options, maxSessions, started));
  if (host === 'opencode') return redactReport(await runOpenCodeAudit(options, maxSessions, started));
  return redactReport(await runClaudeAudit(options, maxSessions, started));
}
