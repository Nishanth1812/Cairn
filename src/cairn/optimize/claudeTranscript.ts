// Reader for local Claude Code session transcripts. Read-only: files are opened and never written.
// It parses only the fields the audit reports on; file content and tool output are measured
// (lengths, truncated hashes) and never retained or emitted. Unknown shapes are skipped and
// counted, so a host version change degrades to fewer observations instead of a false report.
import { lstat, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fingerprint, identityKey, redactAndClip, redactPath, safeCommandLabel, LARGE_OUTPUT_CHARS, type LargeOutputObservation, type ReadObservation, type SearchObservation, type UsageTotals } from './observations.js';
import { forEachLine, MAX_LINE_CHARS } from './lineReader.js';

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);
const asString = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
const asCount = (value: unknown): number | undefined => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const parseUsage = (usage: JsonObject): UsageTotals | undefined => {
  const inputTokens = asCount(usage.input_tokens);
  const outputTokens = asCount(usage.output_tokens);
  const cacheReadTokens = usage.cache_read_input_tokens === undefined ? 0 : asCount(usage.cache_read_input_tokens);
  const cacheCreationTokens = usage.cache_creation_input_tokens === undefined ? 0 : asCount(usage.cache_creation_input_tokens);
  if (inputTokens === undefined || outputTokens === undefined || cacheReadTokens === undefined || cacheCreationTokens === undefined) return undefined;
  return { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens };
};

// Shared shapes live in observations.ts so every host reports the same observation kinds.
// They stay re-exported here for the existing import sites (audit, tests, tooling).
export { clipTarget, emptyObservations, LARGE_OUTPUT_CHARS, fingerprint, identityKey } from './observations.js';
export type { LargeOutputObservation, ReadObservation, SearchObservation, UsageTotals } from './observations.js';

export interface SessionSummary {
  sessionId: string;
  file: string;
  project: string;
  bytes: number;
  startedAt?: string;
  endedAt?: string;
  usage: UsageTotals | null;
  usageByModel: Record<string, UsageTotals>;
  usageRecords?: { id: string; usage: UsageTotals; usageByModel: Record<string, UsageTotals> }[];
  lines: number;
  malformedLines: number;
  toolCalls: number;
  toolResultChars: number;
  reads: ReadObservation[];
  searches: SearchObservation[];
  largeOutputs: LargeOutputObservation[];
  largeOutputCount: number;
  largeOutputChars: number;
  nativeSearchCalls: number;
  imageResults: number;
}

// Model-visible text of a tool result. An image result contributes its encoded (base64) data: its
// size is measured and its bytes are only hashed for identity, never stored or emitted.
function collectText(parts: unknown): string {
  if (typeof parts === 'string') return parts;
  if (!Array.isArray(parts)) return '';
  let text = '';
  for (const part of parts) {
    if (!isObject(part)) continue;
    if (part.type === 'text' && typeof part.text === 'string') text += part.text;
    else if (part.type === 'image' && isObject(part.source) && typeof part.source.data === 'string') text += part.source.data;
  }
  return text;
}

function countImages(parts: unknown): number {
  return Array.isArray(parts) ? parts.filter((part) => isObject(part) && part.type === 'image').length : 0;
}

// Shell commands that search files. Shaped like the classifier in hooks/prompt.ts (copied, not
// imported: hook code is a separate host integration). Only the first word of each statement
// counts, so a pipe filter such as "npm test | grep fail" is not a search, and "git grep" is not
// matched at all. The pattern is best-effort (first operand, or -e / -name value) and is redacted.
const SHELL_SEARCH = /^(?:(?:sudo|xargs)\s+)?(e?grep|fgrep|rg|ag|find|findstr|Select-String|sls)(?=\s|$)/i;
const SHELL_TOOLS = new Set(['bash', 'powershell']);

function shellStatements(command: string): string[] {
  // Separators inside quotes belong to a pattern: grep -E "a|b" file.ts is one command.
  const masked = command.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, (quoted) => '_'.repeat(quoted.length));
  const parts: string[] = [];
  let from = 0;
  for (const match of masked.matchAll(/&&|\|\||;|\n|\(/g)) {
    parts.push(command.slice(from, match.index));
    from = match.index + match[0].length;
  }
  parts.push(command.slice(from));
  return parts.map((part) => part.trim());
}

export function shellSearchOf(command: string): { tool: string; pattern?: string } | undefined {
  for (const raw of shellStatements(command)) {
    // Leading VAR=value assignments (PASSWORD=... rg needle) run the command that follows them.
    const statement = raw.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '');
    const match = SHELL_SEARCH.exec(statement);
    if (!match) continue;
    // Cut at the first pipe outside quotes: grep -E "a|b" file.ts has no pipe.
    const masked = statement.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, (quoted) => '_'.repeat(quoted.length));
    const cut = masked.indexOf('|');
    const beforePipe = cut < 0 ? statement : statement.slice(0, cut);
    const words = (beforePipe.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((word) => word.replace(/^["']|["']$/g, ''));
    const tool = (match[1] ?? '').toLowerCase();
    const args = words.slice(words.findIndex((word) => word.toLowerCase() === (match[1] ?? '').toLowerCase()) + 1);
    const named = args.findIndex((word) => ['-e', '--regexp', '-name', '-iname', '-path'].includes(word));
    if (named >= 0 && args[named + 1] !== undefined) return { tool, pattern: args[named + 1] };
    const operand = tool === 'find' ? undefined : args.find((word) => !word.startsWith('-'));
    return operand === undefined ? { tool } : { tool, pattern: operand };
  }
  return undefined;
}

// Edits to a file start a new version of it for the purposes of ranged reads (see absorbUser).
const EDIT_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit']);

// A compiled view pairing tool_use with its tool_result, kept per session (never across sessions).
interface DanglingTool {
  tool: string;
  file?: string;
  command?: string;
  pattern?: string;
  searchPath?: string;
  glob?: string;
  type?: string;
  ranged?: boolean;
}

export class ClaudeTranscript {
  readonly sessions: SessionSummary[] = [];
  readonly skipped: { session: string; reason: string }[] = [];
  private readonly pending = new Map<string, DanglingTool>();
  private readonly reads = new Map<string, ReadObservation & { labels: Set<string>; seen: Set<string>; rangedEpoch: number }>();
  private readonly searches = new Map<string, SearchObservation>();
  private readonly largeOutputs: LargeOutputObservation[] = [];
  usage: UsageTotals | null = null;
  lines = 0;
  malformedLines = 0;
  toolCalls = 0;
  toolResultChars = 0;
  largeOutputCount = 0;
  largeOutputChars = 0;
  // Grep, Glob and shell search calls (every call, not only repeats) and image results measured by size.
  nativeSearchCalls = 0;
  imageResults = 0;
  // Per file: how many edit tool calls touched it so far. A read after an edit starts a new version.
  private readonly editEpochs = new Map<string, number>();
  private startedAt?: string;
  private endedAt?: string;
  private readonly usageByModel = new Map<string, UsageTotals>();
  // One entry per counted API response, keyed by message/request identity (see absorbAssistant).
  private readonly usageEntries = new Map<string, { model: string; totals: UsageTotals; hasStop: boolean; identity?: [string, string] }>();
  private readonly toolUses = new Set<string>();
  private readonly toolResults = new Set<string>();

  constructor(readonly sessionId: string, readonly file: string, readonly project: string, readonly bytes: number) {}

  async read(): Promise<void> {
    const info = await lstat(this.file);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error(`Refusing to read non-regular transcript file: ${this.file}`);
    }
    // Lines over the cap are counted as malformed without being retained (see forEachLine).
    await forEachLine(this.file, MAX_LINE_CHARS, (line) => {
      if (line === null) { this.lines++; this.malformedLines++; }
      else this.absorbLine(line);
    });
  }

  private absorbLine(line: string): void {
    const text = line.trim();
    if (!text) return;
    this.lines++;
    let entry: unknown;
    try { entry = JSON.parse(text); } catch { this.malformedLines++; return; }
    this.absorb(isObject(entry) ? entry : {});
  }

  private absorb(entry: JsonObject): void {
    const timestamp = asString(entry.timestamp);
    const time = timestamp ? Date.parse(timestamp) : NaN;
    if (Number.isFinite(time)) {
      if (!this.startedAt || time < Date.parse(this.startedAt)) this.startedAt = timestamp;
      if (!this.endedAt || time > Date.parse(this.endedAt)) this.endedAt = timestamp;
    }
    const message = isObject(entry.message) ? entry.message : undefined;
    if (!message) return;
    if (entry.type === 'assistant') this.absorbAssistant(timestamp, entry, message);
    else if (entry.type === 'user') this.absorbUser(timestamp, message);
  }

  private addUsage(model: string, totals: UsageTotals, sign: 1 | -1): void {
    this.usage ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
    const modelUsage = this.usageByModel.get(model) ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
    for (const target of [this.usage, modelUsage]) {
      target.inputTokens += sign * totals.inputTokens;
      target.outputTokens += sign * totals.outputTokens;
      target.cacheReadTokens += sign * totals.cacheReadTokens;
      target.cacheCreationTokens += sign * totals.cacheCreationTokens;
    }
    this.usageByModel.set(model, modelUsage);
  }

  private absorbAssistant(timestamp: string | undefined, entry: JsonObject, message: JsonObject): void {
    const usage = isObject(message.usage) ? message.usage : undefined;
    const parsed = usage ? parseUsage(usage) : undefined;
    const rawModel = asString(message.model);
    const synthetic = rawModel !== undefined && /^<synthetic>/i.test(rawModel);
    // The host's placeholder messages carry all-zero counts: that is no provider usage, not a usage of zero.
    const totals = synthetic && parsed && Object.values(parsed).every((count) => count === 0) ? undefined : parsed;
    if (totals) {
      // The host writes some sessions under a placeholder model name (e.g. "<synthetic>"
      // for subagent/hook traffic). Name those explicitly so downstream reports never
      // mistake them for real provider models, and never merge them into a real model row.
      const model = rawModel === undefined ? 'unknown'
        : synthetic ? 'synthetic (host placeholder, no provider usage)'
        : rawModel;
      // One API response can be written as several transcript lines sharing a message.id (and a
      // requestId), each carrying that response's full usage. Summing lines would count it once
      // per line, so count each message+request identity once. A repeated identity is a later,
      // cumulative snapshot of the same response, so it replaces the earlier one (a snapshot
      // already carrying stop_reason is the final one and is not overwritten by a later
      // non-final duplicate). The same message.id under a different requestId is a separate
      // request and is counted separately; entries with no identity cannot be told apart and
      // each is counted, never merged. Tool observations below run on every line regardless, so
      // a usage duplicate never discards the tool calls its lines carry.
      const messageId = asString(message.id);
      const requestId = asString(entry.requestId);
      const key = messageId && requestId ? JSON.stringify([messageId, requestId]) : messageId ? JSON.stringify([messageId]) : requestId ? JSON.stringify([requestId]) : undefined;
      if (!key) this.addUsage(model, totals, 1);
      else {
        const hasStop = asString(message.stop_reason) !== undefined;
        const prior = this.usageEntries.get(key);
        if (prior && prior.hasStop && !hasStop) { /* keep the final stop_reason snapshot */ }
        else {
          if (prior) this.addUsage(prior.model, prior.totals, -1);
          this.usageEntries.set(key, { model, totals, hasStop, ...(messageId && requestId ? { identity: [messageId, requestId] } : {}) });
          this.addUsage(model, totals, 1);
        }
      }
    }
    const content = Array.isArray(message.content) ? message.content : [];
    for (const item of content) {
      if (!isObject(item) || item.type !== 'tool_use') continue;
      const input = isObject(item.input) ? item.input : {};
      const tool = asString(item.name) ?? 'unknown';
      const toolId = asString(item.id);
      if (toolId && this.toolUses.has(toolId)) continue;
      const editTarget = EDIT_TOOLS.has(tool.toLowerCase()) ? asString(input.file_path) ?? asString(input.notebook_path) : undefined;
      if (editTarget) {
        const key = identityKey(editTarget);
        this.editEpochs.set(key, (this.editEpochs.get(key) ?? 0) + 1);
      }
      const ranged = input.offset !== undefined || input.limit !== undefined;
      if (toolId) { this.toolUses.add(toolId); this.toolCalls++; this.pending.set(toolId, { tool,
        file: asString(input.file_path),
        command: asString(input.command),
        pattern: asString(input.pattern),
        searchPath: asString(input.path),
        glob: asString(input.glob),
        type: asString(input.type),
        ...(ranged ? { ranged: true } : {}) }); }
      else this.toolCalls++;
    }
  }

  private absorbUser(timestamp: string | undefined, message: JsonObject): void {
    const content = Array.isArray(message.content) ? message.content : [];
    for (const item of content) {
      if (!isObject(item) || item.type !== 'tool_result') continue;
      const toolUseId = asString(item.tool_use_id);
      if (toolUseId && this.toolResults.has(toolUseId)) continue;
      if (toolUseId) this.toolResults.add(toolUseId);
      const text = collectText(item.content);
      this.imageResults += countImages(item.content);
      this.toolResultChars += text.length;
      const pending = toolUseId === undefined ? undefined : this.pending.get(toolUseId);
      if (!pending) continue;
      if (toolUseId) this.pending.delete(toolUseId);
      const mark = item.is_error === true;
      if (text.length >= LARGE_OUTPUT_CHARS) {
        this.largeOutputCount++;
        this.largeOutputChars += text.length;
        this.largeOutputs.push({ tool: pending.tool, ...describeTarget(pending), chars: text.length, fingerprint: fingerprint(text) });
      }
      if (!toolUseId) continue;
      const tool = pending.tool.toLowerCase();
      // Only Read loads a file; Write/Edit and friends name a file_path too but never read it, so
      // counting every file-bearing tool would report writes and edits as repeated reads.
      if (pending.file && !mark && text.trim() && tool === 'read') this.absorbRead(pending.file, pending.ranged === true, timestamp, text);
      // Only Grep (content search) and Glob (path search) are searches. Their identity is the
      // pattern plus the normalized search path plus the Grep glob/type filters when present:
      // the same pattern under a different filter is a different search, not a repeat of it.
      if (tool === 'grep' || tool === 'glob') {
        this.nativeSearchCalls++;
        if (pending.pattern) {
          const pattern = redactAndClip(pending.pattern);
          const searchPath = redactAndClip(pending.searchPath ?? '');
          const glob = pending.glob ? redactAndClip(pending.glob) : undefined;
          const type = pending.type ? redactAndClip(pending.type) : undefined;
          const key = createHash('sha256').update(JSON.stringify([pending.tool, pending.pattern, identityKey(pending.searchPath ?? ''), pending.glob ?? '', pending.type ?? ''])).digest('hex');
          const record = this.searches.get(key) ?? { tool: pending.tool, pattern, searchPath, calls: 0, ...(glob ? { glob } : {}), ...(type ? { type } : {}) };
          record.calls++;
          this.searches.set(key, record);
        }
      }
      // A shell search (rg, grep, find, Select-String ...) run through Bash or PowerShell is the same
      // native sweep Cairn Context asks agents to avoid. Its identity is the whole command, hashed and
      // never stored; the report names the tool and the best-effort pattern only.
      const shell = SHELL_TOOLS.has(tool) && pending.command ? shellSearchOf(pending.command) : undefined;
      if (shell && pending.command) {
        this.nativeSearchCalls++;
        const key = createHash('sha256').update(JSON.stringify(['shell', pending.tool, pending.command])).digest('hex');
        const record = this.searches.get(key) ?? { tool: `${pending.tool} (${shell.tool})`, pattern: shell.pattern === undefined ? '(no pattern)' : redactAndClip(shell.pattern), searchPath: '', calls: 0 };
        record.calls++;
        this.searches.set(key, record);
      }
    }
  }

  // Full reads are versions by content hash. Ranged reads (offset/limit) show part of a file, so
  // they never add a version by content: ranged reads of one file are one version until an edit
  // to that file starts a new one. Every read counts toward reads and identical repeats.
  private absorbRead(file: string, ranged: boolean, timestamp: string | undefined, text: string): void {
    const hash = fingerprint(text);
    if (!hash) return;
    const key = identityKey(file);
    const record = this.reads.get(key) ?? { path: redactPath(file), reads: 0, versions: 0, identicalRepeats: 0, rangedReads: 0, readChars: 0, firstTimestamp: timestamp, lastTimestamp: timestamp, labels: new Set<string>(), seen: new Set<string>(), rangedEpoch: -1 };
    this.reads.set(key, record);
    if (record.seen.has(hash)) record.identicalRepeats++;
    record.seen.add(hash);
    if (ranged) {
      const epoch = this.editEpochs.get(key) ?? 0;
      record.rangedReads = (record.rangedReads ?? 0) + 1;
      if (record.rangedEpoch !== epoch) { record.versions++; record.rangedEpoch = epoch; }
    } else if (!record.labels.has(hash)) {
      record.labels.add(hash);
      record.versions++;
    }
    record.reads++;
    record.readChars = (record.readChars ?? 0) + text.length;
    if (timestamp) record.lastTimestamp = timestamp;
  }

  summary(): SessionSummary {
    const reads = [...this.reads.values()]
      .filter((record) => record.reads > 1)
      .map((record) => ({ path: record.path, reads: record.reads, versions: record.versions, identicalRepeats: record.identicalRepeats, rangedReads: record.rangedReads, readChars: record.readChars, firstTimestamp: record.firstTimestamp, lastTimestamp: record.lastTimestamp }))
      .sort((a, b) => b.identicalRepeats - a.identicalRepeats || b.reads - a.reads);
    const searches = [...this.searches.values()].filter((record) => record.calls > 1).sort((a, b) => b.calls - a.calls);
    const large = [...this.largeOutputs].sort((a, b) => b.chars - a.chars).slice(0, 5);
    return {
      sessionId: this.sessionId,
      file: this.file,
      project: this.project,
      bytes: this.bytes,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      usage: this.usage ? { ...this.usage } : null,
      usageByModel: Object.fromEntries(this.usageByModel),
      ...([...this.usageEntries.values()].some((entry) => entry.identity) ? { usageRecords: [...this.usageEntries.values()].flatMap((entry) => entry.identity ? [{ id: createHash('sha256').update(JSON.stringify(entry.identity)).digest('hex'), usage: { ...entry.totals }, usageByModel: { [entry.model]: { ...entry.totals } } }] : []) } : {}),
      lines: this.lines,
      malformedLines: this.malformedLines,
      toolCalls: this.toolCalls,
      toolResultChars: this.toolResultChars,
      reads,
      searches,
      largeOutputs: large,
      largeOutputCount: this.largeOutputCount,
      largeOutputChars: this.largeOutputChars,
      nativeSearchCalls: this.nativeSearchCalls,
      imageResults: this.imageResults,
    };
  }
}

// Large-output targets are surfaced in the audit, so a shell command is reported by its
// executable name only (see safeCommandLabel): arguments are dropped entirely because they
// can hold credentials, and pattern-matching redaction cannot recognize every secret shape.
// Paths and patterns are redacted before they enter observations; the secret scanner remains
// best-effort, but raw targets never leave this reader.
function describeTarget(pending: DanglingTool): { target: string } {
  if (pending.file) return { target: redactAndClip(identityKey(pending.file)) };
  if (pending.command) return { target: safeCommandLabel(pending.command) };
  if (pending.pattern) return { target: `pattern ${redactAndClip(pending.pattern)}` };
  return { target: pending.tool };
}

export interface ProjectListing { project: string; sessions: { sessionId: string; file: string; bytes: number | null }[] }

export function claudeProjectsRoot(home: string): string {
  return join(home, '.claude', 'projects');
}

// Lists every project directory and every transcript file in it, including the per-session
// subdirectories this host uses for agent transcripts. A file whose size cannot be read (deleted
// mid-scan, locked) is listed with bytes: null and only counted if the later read succeeds, so a
// missing size never becomes a fake zero.
export async function listClaudeProjects(home: string): Promise<ProjectListing[]> {
  const root = claudeProjectsRoot(home);
  const projects: ProjectListing[] = [];
  const dirs = (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
  for (const dir of dirs) {
    const base = join(root, dir.name);
    const walk = async (prefix: string): Promise<{ sessionId: string; file: string; bytes: number | null }[]> => {
      const sessions: { sessionId: string; file: string; bytes: number | null }[] = [];
      const entries = await readdir(join(base, prefix), { withFileTypes: true });
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) sessions.push(...await walk(relative));
        else if (entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith('.jsonl')) {
          const path = join(base, relative);
          let bytes: number | null = null;
          try {
            const info = await lstat(path);
            if (!info.isFile() || info.isSymbolicLink()) continue;
            bytes = info.size;
          } catch { bytes = null; }
          sessions.push({ sessionId: entry.name.replace(/\.jsonl$/, ''), file: path, bytes });
        }
      }
      return sessions;
    };
    projects.push({ project: dir.name, sessions: await walk('') });
  }
  return projects;
}
