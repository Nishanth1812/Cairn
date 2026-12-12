// Reader for local OpenCode session data in its current SQLite format. Read-only: a quiet
// database is opened read-only; a live one is opened read-only only long enough to make a
// private SQLite backup, which is then read-only. A live journal/WAL sidecar
// uses SQLite's online backup API to make a consistent point-in-time snapshot
// (including committed WAL content) in a private temporary directory. The main
// database and WAL are not changed; SQLite may create or update transient
// reader marks in the source -shm file. Only the fields the
// audit reports on are selected; message text, tool output and raw command strings are measured
// (lengths, truncated hashes) and never retained or emitted. Cost, quota and subscription data
// are never read or inferred. Unknown or incompatible shapes degrade to a DataError, and
// unreported usage stays unknown (usage: null) rather than becoming zero.
//
// Verified against upstream OpenCode source (anomalyco/opencode, formerly sst/opencode):
// - Data root: XDG_DATA_HOME or ~/.local/share on every platform, then "opencode"
//   (packages/util/src/global-roots.ts, packages/core/src/global.ts), with the database at
//   <data>/opencode.db, overridable by OPENCODE_DB (absolute, or relative to the data root;
//   the CLI's database-path.ts). Release-channel databases (opencode-<channel>.db) are not
//   discovered here; only opencode.db and an explicit OPENCODE_DB override are read.
// - v1 (current stable line): tables session(id, project_id, directory, time_created, ...),
//   message(id, session_id, time_created, data JSON), part(id, message_id, session_id, data
//   JSON) in packages/opencode/src/session/session.sql.ts. Message data is the MessageV2
//   Info union (role user|assistant; assistant carries providerID, modelID and tokens
//   {input, output, reasoning, cache:{read, write}}); part data is a MessageV2 Part
//   discriminated by data.type, with tool parts carrying {tool, callID, state} and completed
//   state carrying {input, output} (packages/opencode/src/session/message-v2.ts).
// - v2 (packages/core/src/session/sql.ts): tables session_v2 (same identity columns plus
//   denormalised token columns, which this reader deliberately does not use), session_message
//   (id, session_id, type, seq, data JSON) and session_part (message_id, session_id, ordinal,
//   type, call_id, data JSON). Session-message data is the SessionMessage Info union
//   (packages/schema/src/session-message.ts): assistant messages carry model {id, providerID}
//   and tokens (packages/schema/src/token-usage.ts) and their content lives in session_part
//   rows as AssistantContent (text|reasoning|tool); a tool part carries {name, state} and
//   completed state carries {input, content: [{type: "text", text} | {type: "file", ...}]}.
// - Tool inputs (packages/opencode/src/tool/*.ts and packages/core/src/tool/*.ts): read
//   takes filePath (v1) or path (v2); grep/glob take pattern plus optional path/include;
//   bash (v1, also v2 core) and shell (v2 plugin) take command.
//
// The pre-SQLite flat-file layout (storage/session|message|part JSON files) is intentionally
// not read: it is frozen at migration time and has no verified reader here, so sessions that
// exist only there are reported as unavailable, never as zero.
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import type Database from 'better-sqlite3';
import { DataError } from './errors.js';
import { selectProjects } from './projects.js';
import {
  addUsage,
  fingerprint,
  identityKey,
  LARGE_OUTPUT_CHARS,
  redactAndClip,
  redactPath,
  safeCommandLabel,
  type LargeOutputObservation,
  type ReadObservation,
  type SearchObservation,
  type UsageTotals,
} from './observations.js';

type Db = Database.Database;
type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);
const asString = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const asCount = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const parseJson = (value: unknown): JsonObject | undefined => {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};
const isoTime = (value: unknown): string | undefined => {
  const ms = asCount(value);
  return ms !== undefined && ms > 0 ? new Date(ms).toISOString() : undefined;
};
const emptyUsage = (): UsageTotals => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 });
const sqliteCode = (error: unknown): string =>
  error instanceof Error && 'code' in error ? String((error as { code?: unknown }).code ?? 'error') : 'error';

// ---------------------------------------------------------------------------
// Paths (XDG / OPENCODE_DB), mirroring upstream global-roots and database-path.
// ---------------------------------------------------------------------------

export interface OpenCodePathOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
}

/** OpenCode's data directory: $XDG_DATA_HOME/opencode, else ~/.local/share/opencode on every platform. */
export function opencodeDataRoot(options: OpenCodePathOptions = {}): string {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const xdg = env.XDG_DATA_HOME;
  return xdg ? join(xdg, 'opencode') : join(home, '.local', 'share', 'opencode');
}

/**
 * The SQLite file to read. OPENCODE_DB wins (absolute as-is, relative resolved under the data
 * root, ":memory:" returned as-is and later reported as unreadable); otherwise opencode.db.
 */
export function opencodeDatabasePath(options: OpenCodePathOptions = {}): string {
  const env = options.env ?? process.env;
  const override = env.OPENCODE_DB;
  if (override) return override === ':memory:' ? override : isAbsolute(override) ? override : join(opencodeDataRoot(options), override);
  return join(opencodeDataRoot(options), 'opencode.db');
}

// ---------------------------------------------------------------------------
// Read-only opening. Without sidecars, the database file is opened read-only and read directly. With a live sidecar, a consistent point-in-time
// snapshot is taken with SQLite's online backup API into a private temporary
// snapshot directory (never next to the source) and the snapshot is opened
// read-only instead: the main database and WAL are never checkpointed, written or deleted,
// though SQLite may create or update transient reader marks in the source -shm file,
// and a snapshot that cannot be taken or opened fails honestly rather than
// reporting stale data as fresh. The backup includes committed WAL content as
// of the backup transaction, so WAL data is visible and consistent; opening
// the source as immutable would hide that WAL, so the source is opened
// read-only (not immutable) only for the backup, and the standalone snapshot
// is opened immutable read-only. Source changes after the backup are expected
// for a live database and do not invalidate the snapshot.
// ---------------------------------------------------------------------------

const SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

interface OpenHandle {
  db: Db;
  bytes: number;
  close: () => void;
  verify: () => void;
}

const SNAPSHOT_TIMEOUT_MS = 5 * 60 * 1000;

interface FileStamp {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

const stampOf = (path: string): FileStamp => {
  const stat = statSync(path);
  return { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
};

const stampChanged = (before: FileStamp, after: FileStamp): boolean =>
  before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs;

const cleanupDir = (dir: string | undefined): void => {
  if (dir) {
    liveSnapshots.delete(dir);
    rmSync(dir, { recursive: true, force: true });
  }
};

// Snapshots are full database copies in the temp directory, so a killed process must not leave one
// behind. Each snapshot directory is registered while it is live; a normal exit, SIGINT or SIGTERM
// removes the registered ones (best effort: SIGKILL and power loss cannot be handled), and each new
// snapshot first sweeps prefixed directories left behind by earlier processes that are over an hour old.
export const SNAPSHOT_DIR_PREFIX = 'cairn-opencode-snap-';
const ORPHAN_SNAPSHOT_MAX_AGE_MS = 60 * 60 * 1000;
const liveSnapshots = new Set<string>();
let snapshotCleanupRegistered = false;

function removeLiveSnapshots(): void {
  for (const dir of [...liveSnapshots]) {
    try { cleanupDir(dir); } catch { /* best effort during exit */ }
  }
}

function registerSnapshotCleanup(): void {
  if (snapshotCleanupRegistered) return;
  snapshotCleanupRegistered = true;
  process.on('exit', removeLiveSnapshots);
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    process.once(signal, () => {
      removeLiveSnapshots();
      process.exit(code);
    });
  }
}

function sweepOrphanSnapshots(now: number = Date.now()): void {
  let names: string[];
  try { names = readdirSync(tmpdir()); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(SNAPSHOT_DIR_PREFIX)) continue;
    const dir = join(tmpdir(), name);
    if (liveSnapshots.has(dir)) continue;
    try {
      if (now - statSync(dir).mtimeMs > ORPHAN_SNAPSHOT_MAX_AGE_MS) rmSync(dir, { recursive: true, force: true });
    } catch { /* another process may be removing it */ }
  }
}

// better-sqlite3 reads SQLITE_USE_URI once, when its addon first loads, and only then enables
// file: URIs. The immutable open below needs them, so this module asks for them before the first
// load. If an earlier load in this process already fixed the setting, the open fails and the
// reader falls back to the backed-up snapshot, which needs no URI support.
async function loadSqlite(): Promise<typeof Database> {
  process.env.SQLITE_USE_URI ??= '1';
  return (await import('better-sqlite3')).default;
}

async function openReadOnly(databasePath: string): Promise<OpenHandle> {
  if (databasePath === ':memory:') throw new DataError('OpenCode database path is ":memory:"; there is no local file to read.');
  if (!existsSync(databasePath)) {
    throw new DataError(
      `No OpenCode database found at ${databasePath}. Either OpenCode has not run here, its database lives somewhere else (XDG_DATA_HOME / OPENCODE_DB), or it uses a release-channel database (opencode-<channel>.db) that this reader does not discover.`,
    );
  }
  if (SIDECAR_SUFFIXES.some((suffix) => existsSync(`${databasePath}${suffix}`))) return openSnapshotReadOnly(databasePath);
  let DatabaseCtor: typeof Database;
  let db: Db;
  let initial: FileStamp;
  try {
    DatabaseCtor = await loadSqlite();
    initial = stampOf(databasePath);
    const uri = `${pathToFileURL(resolve(databasePath)).href}?mode=ro&immutable=1`;
    db = new DatabaseCtor(uri, { readonly: true, fileMustExist: true });
  } catch {
    // Immutable reads are unavailable here (URI support not enabled in this process). A plain
    // read-only open would create -wal/-shm sidecars next to the live file, so use the snapshot.
    return openSnapshotReadOnly(databasePath);
  }
  if (SIDECAR_SUFFIXES.some((suffix) => existsSync(`${databasePath}${suffix}`))) {
    db.close();
    // A live sidecar appeared after we checked; fall back to a backed-up snapshot rather than
    // failing or reading a torn immutable file.
    return openSnapshotReadOnly(databasePath);
  }
  return {
    db,
    bytes: initial.size,
    close: () => db.close(),
    verify: () => {
      const current = stampOf(databasePath);
      if (stampChanged(initial, current) || SIDECAR_SUFFIXES.some((suffix) => existsSync(`${databasePath}${suffix}`))) {
        throw new DataError(`OpenCode database at ${databasePath} changed while it was being read; a fresh consistent read is unavailable and its sessions are excluded as unknown.`);
      }
    },
  };
}

async function openSnapshotReadOnly(databasePath: string): Promise<OpenHandle> {
  let snapshotDir: string | undefined;
  let source: Db | undefined;
  let phase = 'prepare the private snapshot';
  try {
    sweepOrphanSnapshots();
    snapshotDir = mkdtempSync(join(tmpdir(), SNAPSHOT_DIR_PREFIX));
    liveSnapshots.add(snapshotDir);
    registerSnapshotCleanup();
    const snapshotPath = join(snapshotDir, 'opencode.db');
    const DatabaseCtor = (await import('better-sqlite3')).default;
    // SQLite's online backup API takes a consistent point-in-time snapshot
    // of a live WAL/journal-mode database, including committed WAL content,
    // without checkpointing or changing the main database or WAL. SQLite may
    // create or update transient reader marks in the source -shm file. The
    // source is opened read-only (not immutable, which would hide the WAL)
    // only as the backup source; the standalone backup is then opened
    // read-only and is immune to later source writes.
    phase = 'open the live database read-only';
    source = new DatabaseCtor(databasePath, { readonly: true, fileMustExist: true });
    source.pragma('busy_timeout = 5000');
    const deadline = performance.now() + SNAPSHOT_TIMEOUT_MS;
    phase = 'create the consistent SQLite backup';
    await source.backup(snapshotPath, {
      progress: (): number => {
        if (performance.now() >= deadline) {
          throw new DataError(`OpenCode database at ${databasePath} could not be snapshotted within ${SNAPSHOT_TIMEOUT_MS / 1000} seconds; its sessions are excluded as unknown.`);
        }
        return 100;
      },
    });
    source.close();
    source = undefined;
    phase = 'open the private snapshot read-only';
    const db = new DatabaseCtor(snapshotPath, { readonly: true, fileMustExist: true });
    if (SIDECAR_SUFFIXES.some((suffix) => existsSync(`${snapshotPath}${suffix}`))) {
      db.close();
      throw new DataError(`OpenCode database snapshot for ${databasePath} could not be opened without writing next to it; its sessions are excluded as unknown.`);
    }
    const snapshotStamp = stampOf(snapshotPath);
    return {
      db,
      bytes: snapshotStamp.size,
      close: () => {
        try {
          db.close();
        } finally {
          cleanupDir(snapshotDir);
        }
      },
      verify: () => {
        // The snapshot is private and stable; only a change to the snapshot
        // itself (never an expected change to the live source) invalidates it.
        if (stampChanged(snapshotStamp, stampOf(snapshotPath))) {
          throw new DataError(`OpenCode database snapshot for ${databasePath} changed while it was being read; a fresh consistent read is unavailable and its sessions are excluded as unknown.`);
        }
      },
    };
  } catch (error) {
    try { source?.close(); } catch { /* Preserve the backup error and still remove the private snapshot. */ }
    finally { cleanupDir(snapshotDir); }
    if (error instanceof DataError) throw error;
    throw new DataError(`OpenCode database at ${databasePath} could not ${phase} (${sqliteCode(error)}: ${error instanceof Error ? error.message : String(error)}); its sessions are excluded as unknown.`);
  }
}

// ---------------------------------------------------------------------------
// Schema detection (v1, v2, or both when a migrated database keeps both).
// ---------------------------------------------------------------------------

export type OpenCodeSchema = 'v1' | 'v2' | 'v1+v2';

interface DetectedSchema {
  schema: OpenCodeSchema;
  hasV1: boolean;
  hasV2: boolean;
  hasSessionPart: boolean;
}

const tableColumns = (db: Db, table: string): Set<string> | undefined => {
  const rows = db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as { name: string }[];
  return rows.length ? new Set(rows.map((row) => row.name)) : undefined;
};

function requireColumns(db: Db, table: string, wanted: string[], schemaLabel: string): void {
  const columns = tableColumns(db, table);
  if (!columns) return;
  const missing = wanted.filter((column) => !columns.has(column));
  if (missing.length) {
    throw new DataError(
      `OpenCode database uses an incompatible ${schemaLabel} schema: table "${table}" is missing column(s) ${missing.join(', ')}. Sessions are excluded as unknown rather than guessed.`,
    );
  }
}

function detectSchema(db: Db, databasePath: string): DetectedSchema {
  const hasV1 = tableColumns(db, 'session') !== undefined && tableColumns(db, 'message') !== undefined && tableColumns(db, 'part') !== undefined;
  const hasV2 = tableColumns(db, 'session_v2') !== undefined && tableColumns(db, 'session_message') !== undefined;
  if (hasV1) {
    requireColumns(db, 'session', ['id', 'project_id', 'directory'], 'v1');
    requireColumns(db, 'message', ['id', 'session_id', 'time_created', 'data'], 'v1');
    requireColumns(db, 'part', ['id', 'message_id', 'session_id', 'data'], 'v1');
  }
  if (hasV2) {
    requireColumns(db, 'session_v2', ['id', 'project_id', 'directory'], 'v2');
    requireColumns(db, 'session_message', ['id', 'session_id', 'type', 'data'], 'v2');
    if (tableColumns(db, 'session_part') !== undefined) {
      requireColumns(db, 'session_part', ['message_id', 'session_id', 'data'], 'v2');
    }
  }
  if (!hasV1 && !hasV2) {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((row) => row.name);
    throw new DataError(
      `OpenCode database at ${databasePath} has no recognised session schema (found table(s): ${tables.join(', ') || 'none'}). It may use a newer or older layout this reader does not verify; sessions are excluded as unknown.`,
    );
  }
  return {
    schema: hasV1 && hasV2 ? 'v1+v2' : hasV1 ? 'v1' : 'v2',
    hasV1,
    hasV2,
    hasSessionPart: hasV2 && tableColumns(db, 'session_part') !== undefined,
  };
}

// ---------------------------------------------------------------------------
// Per-session summaries, mirroring ClaudeTranscript's shape for later audit use.
// ---------------------------------------------------------------------------

export interface OpenCodeSessionSummary {
  sessionId: string;
  project: string;
  database: string;
  /** Size of the single SQLite file (all sessions in one database share it). */
  bytes: number;
  schema: OpenCodeSchema;
  startedAt?: string;
  endedAt?: string;
  /** Provider-reported tokens, or null when the host recorded none. Never cost/quota. */
  usage: UsageTotals | null;
  usageByModel: Record<string, UsageTotals>;
  messages: number;
  parts: number;
  malformedRows: number;
  toolCalls: number;
  toolResultChars: number;
  /** True when neither the v1 nor the v2 schema holds any message or part row for this session. */
  yieldedNothing: boolean;
  reads: ReadObservation[];
  searches: SearchObservation[];
  largeOutputs: LargeOutputObservation[];
  largeOutputCount: number;
  largeOutputChars: number;
}

export interface OpenCodeSessionInfo {
  sessionId: string;
  project: string;
  database: string;
  bytes: number;
  schema: OpenCodeSchema;
  startedAt?: string;
  endedAt?: string;
}

interface SessionRow {
  id: string;
  project: string;
  startedAt?: string;
  endedAt?: string;
}

const rowProject = (row: JsonObject): string => asString(row.directory) ?? asString(row.project_id) ?? 'unknown';

function listSessionRows(db: Db, detected: DetectedSchema): SessionRow[] {
  const byId = new Map<string, SessionRow>();
  if (detected.hasV1) {
    const rows = db
      .prepare('SELECT id, project_id, directory, time_created, time_updated FROM session ORDER BY time_created, id')
      .all() as JsonObject[];
    for (const row of rows) {
      const id = asString(row.id);
      if (id) byId.set(id, { id, project: rowProject(row), startedAt: isoTime(row.time_created), endedAt: isoTime(row.time_updated) });
    }
  }
  if (detected.hasV2) {
    const rows = db
      .prepare('SELECT id, project_id, directory, time_created, time_updated FROM session_v2 ORDER BY time_created, id')
      .all() as JsonObject[];
    for (const row of rows) {
      const id = asString(row.id);
      if (!id) continue;
      const existing = byId.get(id);
      if (existing) {
        if (existing.project === 'unknown') existing.project = rowProject(row);
        existing.startedAt ??= isoTime(row.time_created);
        existing.endedAt ??= isoTime(row.time_updated);
      } else {
        byId.set(id, { id, project: rowProject(row), startedAt: isoTime(row.time_created), endedAt: isoTime(row.time_updated) });
      }
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function usageFromTokens(tokens: unknown): UsageTotals | undefined {
  if (!isObject(tokens)) return undefined;
  const cache = isObject(tokens.cache) ? tokens.cache : {};
  const usage = emptyUsage();
  usage.inputTokens = asCount(tokens.input) ?? 0;
  usage.outputTokens = asCount(tokens.output) ?? 0;
  usage.cacheReadTokens = asCount(cache.read) ?? 0;
  usage.cacheCreationTokens = asCount(cache.write) ?? 0;
  const reasoning = asCount(tokens.reasoning);
  if (reasoning !== undefined) usage.reasoningTokens = reasoning;
  return usage;
}

const modelLabel = (provider: string | undefined, model: string | undefined): string =>
  provider && model ? `${provider}/${model}` : (model ?? 'unknown');

// v2 tool content is an array of {type: "text", text} | {type: "file", ...}; only text counts as output.
function v2OutputText(state: JsonObject): string {
  const content = state.content;
  if (Array.isArray(content)) {
    return content
      .filter((item): item is JsonObject => isObject(item) && item.type === 'text' && typeof item.text === 'string')
      .map((item) => item.text as string)
      .join('');
  }
  return asString(state.output) ?? '';
}

interface ToolEvent {
  tool: string;
  input: JsonObject | null;
  status: string;
  outputText: string;
}

// Tool targets and search fields are redacted here, at the reader, and again centrally in the
// audit: a raw path, pattern or output label must never leave this module.
function describeToolTarget(event: ToolEvent): string {
  const input = event.input ?? {};
  const file = asString(input.filePath) ?? asString(input.path);
  if (event.tool === 'read' && file) return redactAndClip(identityKey(file));
  if (event.tool === 'bash' || event.tool === 'shell') {
    const command = asString(input.command);
    // Raw command text is never reported; only the executable name is evidence.
    return command ? safeCommandLabel(command) : event.tool;
  }
  const pattern = asString(input.pattern);
  if (pattern && (event.tool === 'grep' || event.tool === 'glob')) return `pattern ${redactAndClip(pattern)}`;
  return event.tool;
}

// Tools that change a file. A read after one of these is a new version of that file.
const FILE_WRITING_TOOLS = new Set(['edit', 'write', 'patch', 'multiedit']);

class SessionAccumulator {
  messages = 0;
  parts = 0;
  malformedRows = 0;
  toolCalls = 0;
  toolResultChars = 0;
  largeOutputCount = 0;
  largeOutputChars = 0;
  usage: UsageTotals | null = null;
  private startedAt?: string;
  private endedAt?: string;
  private readonly usageByModel = new Map<string, UsageTotals>();
  private readonly reads = new Map<string, ReadObservation & { labels: Set<string>; seen: Set<string>; editEpoch: number; rangedEpoch: number }>();
  private readonly searches = new Map<string, SearchObservation>();
  private readonly largeOutputs: LargeOutputObservation[] = [];

  noteTime(iso: string | undefined): void {
    if (!iso) return;
    this.startedAt ??= iso;
    this.endedAt = iso;
  }

  seedTimes(startedAt: string | undefined, endedAt: string | undefined): void {
    this.noteTime(startedAt);
    if (endedAt && (!this.endedAt || endedAt > this.endedAt)) this.endedAt = endedAt;
  }

  addUsage(model: string, tokens: unknown): void {
    const usage = usageFromTokens(tokens);
    if (!usage) return;
    this.usage ??= emptyUsage();
    addUsage(this.usage, usage);
    const perModel = this.usageByModel.get(model) ?? emptyUsage();
    addUsage(perModel, usage);
    this.usageByModel.set(model, perModel);
  }

  absorbTool(event: ToolEvent, iso: string | undefined): void {
    this.toolCalls++;
    if (event.status !== 'completed') return; // pending/running/error carry no tool result to measure
    const text = event.outputText;
    this.toolResultChars += text.length;
    if (text.length >= LARGE_OUTPUT_CHARS) {
      this.largeOutputCount++;
      this.largeOutputChars += text.length;
      this.largeOutputs.push({ tool: event.tool, target: describeToolTarget(event), chars: text.length, fingerprint: fingerprint(text) });
    }
    const input = event.input ?? {};
    const file = asString(input.filePath) ?? asString(input.path);
    if (file && FILE_WRITING_TOOLS.has(event.tool)) {
      const key = identityKey(file);
      const record = this.reads.get(key);
      if (record) record.editEpoch++;
      else this.touchRead(key, file, iso).editEpoch++;
    }
    if (event.tool === 'read') {
      if (file) this.absorbRead(file, input, text, iso);
    }
    if (event.tool === 'grep' || event.tool === 'glob') {
      const pattern = asString(input.pattern);
      if (pattern) {
        const searchPath = asString(input.path) ?? '';
        const include = asString(input.include);
        const key = `${event.tool}|${pattern}|${identityKey(searchPath)}|${include ?? ''}`;
        const record = this.searches.get(key) ?? {
          tool: event.tool,
          pattern: redactAndClip(pattern),
          searchPath: redactAndClip(searchPath),
          calls: 0,
          ...(include ? { include: redactAndClip(include) } : {}),
        };
        record.calls++;
        this.searches.set(key, record);
      }
    }
  }

  private touchRead(key: string, file: string, iso: string | undefined) {
    const record = this.reads.get(key) ?? { path: redactPath(file), reads: 0, versions: 0, identicalRepeats: 0, rangedReads: 0, readChars: 0, firstTimestamp: iso, lastTimestamp: iso, labels: new Set<string>(), seen: new Set<string>(), editEpoch: 0, rangedEpoch: -1 };
    this.reads.set(key, record);
    return record;
  }

  // Full reads are versions by content hash. Ranged reads (offset/limit) show part of a file, so
  // they never add a version by content: ranged reads of one file count as one version until an
  // edit to that file, which starts a new version. Every read counts toward reads and identical
  // repeats, so repeated loads stay visible either way.
  private absorbRead(file: string, input: JsonObject, text: string, iso: string | undefined): void {
    const hash = fingerprint(text);
    if (!hash) return;
    const ranged = input.offset !== undefined || input.limit !== undefined;
    const key = identityKey(file);
    const record = this.touchRead(key, file, iso);
    if (record.seen.has(hash)) record.identicalRepeats++;
    record.seen.add(hash);
    if (ranged) {
      record.rangedReads = (record.rangedReads ?? 0) + 1;
      if (record.rangedEpoch !== record.editEpoch) { record.versions++; record.rangedEpoch = record.editEpoch; }
    } else if (!record.labels.has(hash)) {
      record.labels.add(hash);
      record.versions++;
    }
    record.reads++;
    record.readChars = (record.readChars ?? 0) + text.length;
    if (iso) record.lastTimestamp = iso;
  }

  summary(base: {
    sessionId: string;
    project: string;
    database: string;
    bytes: number;
    schema: OpenCodeSchema;
  }): OpenCodeSessionSummary {
    const reads = [...this.reads.values()]
      .filter((record) => record.reads > 1)
      .map((record) => ({
        path: record.path,
        reads: record.reads,
        versions: record.versions,
        identicalRepeats: record.identicalRepeats,
        rangedReads: record.rangedReads,
        readChars: record.readChars,
        firstTimestamp: record.firstTimestamp,
        lastTimestamp: record.lastTimestamp,
      }))
      .sort((a, b) => b.identicalRepeats - a.identicalRepeats || b.reads - a.reads);
    const searches = [...this.searches.values()].filter((record) => record.calls > 1).sort((a, b) => b.calls - a.calls);
    const large = [...this.largeOutputs].sort((a, b) => b.chars - a.chars).slice(0, 5);
    return {
      ...base,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      usage: this.usage ? { ...this.usage } : null,
      usageByModel: Object.fromEntries(this.usageByModel),
      messages: this.messages,
      parts: this.parts,
      malformedRows: this.malformedRows,
      toolCalls: this.toolCalls,
      toolResultChars: this.toolResultChars,
      reads,
      searches,
      largeOutputs: large,
      largeOutputCount: this.largeOutputCount,
      largeOutputChars: this.largeOutputChars,
      yieldedNothing: this.messages === 0 && this.parts === 0,
    };
  }
}

// Part rows are read with SQLite's JSON functions, so each row yields only the fields the audit
// uses: the tool output text is materialised for one row at a time, never for a whole session.
// Every JSON function is guarded by json_valid, because SQLite raises on malformed JSON.
const partColumns = (data: string): string => `
  json_valid(${data}) AS valid,
  CASE WHEN json_valid(${data}) THEN json_type(${data}) END AS kind,
  CASE WHEN json_valid(${data}) THEN json_extract(${data}, '$.type') END AS ptype,
  CASE WHEN json_valid(${data}) THEN json_extract(${data}, '$.tool') END AS tool,
  CASE WHEN json_valid(${data}) THEN json_extract(${data}, '$.name') END AS name,
  CASE WHEN json_valid(${data}) THEN json_extract(${data}, '$.state.status') END AS status,
  CASE WHEN json_valid(${data}) AND json_type(${data}, '$.state.input') = 'object' THEN json_extract(${data}, '$.state.input') END AS input,
  CASE WHEN json_valid(${data}) AND json_extract(${data}, '$.state.status') = 'completed' AND json_type(${data}, '$.state.output') = 'text' THEN json_extract(${data}, '$.state.output') END AS output,
  CASE WHEN json_valid(${data}) AND json_extract(${data}, '$.state.status') = 'completed' AND json_type(${data}, '$.state.content') = 'array' THEN json_extract(${data}, '$.state.content') END AS content`;

interface PartRow {
  message_id: string | null;
  time_created?: number | null;
  valid: number | null;
  kind: string | null;
  ptype: unknown;
  tool: unknown;
  name: unknown;
  status: unknown;
  input: string | null;
  output: string | null;
  content: string | null;
}

const parseObjectText = (text: string | null): JsonObject | null => {
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

// v2 tool output is an array of {type: "text", text} | {type: "file", ...}; only text counts as output.
function v2ToolOutput(row: PartRow): string {
  if (row.content !== null) {
    const parsed: unknown = (() => { try { return JSON.parse(row.content); } catch { return undefined; } })();
    if (Array.isArray(parsed)) {
      return parsed
        .filter((item): item is JsonObject => isObject(item) && item.type === 'text' && typeof item.text === 'string')
        .map((item) => item.text as string)
        .join('');
    }
  }
  return row.output ?? '';
}

// Absorbs one part row already known to be a valid JSON object.
function absorbPartRow(acc: SessionAccumulator, row: PartRow, iso: string | undefined, v2: boolean): void {
  acc.parts++;
  if (row.ptype !== 'tool') return;
  acc.absorbTool(
    {
      tool: (v2 ? asString(row.name) ?? asString(row.tool) : asString(row.tool)) ?? 'unknown',
      input: parseObjectText(row.input),
      status: asString(row.status) ?? 'unknown',
      outputText: v2 ? v2ToolOutput(row) : (row.output ?? ''),
    },
    iso,
  );
}

function absorbV1Session(db: Db, sessionId: string, acc: SessionAccumulator): void {
  const messages = db
    .prepare('SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id')
    .all(sessionId) as JsonObject[];
  for (const row of messages) {
    const data = parseJson(row.data);
    if (!data) {
      acc.malformedRows++;
      continue;
    }
    acc.messages++;
    const iso = isoTime(row.time_created);
    acc.noteTime(iso);
    // Message-level tokens only. Step-finish parts also carry tokens, but adding
    // them would double-count: each step's input/cache already includes the full
    // prompt, and upstream v1 overwrites message tokens on each step-finish, so a
    // multi-step message reports only its last step (a known undercount this
    // reader preserves by reporting message tokens verbatim, never by summing
    // steps into an invented total).
    if (data.role === 'assistant') acc.addUsage(modelLabel(asString(data.providerID), asString(data.modelID)), data.tokens);
  }
  const rows = db
    .prepare(`SELECT message_id, time_created, ${partColumns('data')} FROM part WHERE session_id = ? ORDER BY message_id, id`)
    .iterate(sessionId) as IterableIterator<PartRow>;
  for (const row of rows) {
    if (!row.valid || row.kind !== 'object') {
      acc.malformedRows++;
      continue;
    }
    const iso = isoTime(row.time_created);
    acc.noteTime(iso);
    absorbPartRow(acc, row, iso, false);
  }
}

function absorbV2Session(db: Db, sessionId: string, detected: DetectedSchema, acc: SessionAccumulator): void {
  const messages = db
    .prepare('SELECT id, type, seq, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq, time_created, id')
    .all(sessionId) as JsonObject[];
  // Message timestamps by id, plus the inline content of messages that may need the legacy path.
  const isoById = new Map<string, string | undefined>();
  const inline: { messageId: string | undefined; iso: string | undefined; content: unknown[] }[] = [];
  for (const row of messages) {
    const data = parseJson(row.data);
    if (!data) {
      acc.malformedRows++;
      continue;
    }
    acc.messages++;
    const iso = isoTime(row.time_created);
    acc.noteTime(iso);
    const messageId = asString(row.id);
    if (messageId) isoById.set(messageId, iso);
    const type = asString(row.type) ?? asString(data.type);
    if (type === 'assistant') {
      // Assistant messages only: compaction messages carry their own token
      // record for the compaction request, which is not assistant usage.
      const model = isObject(data.model) ? data.model : undefined;
      acc.addUsage(modelLabel(asString(model?.providerID), asString(model?.id) ?? asString(model?.modelID)), data.tokens);
    }
    if (Array.isArray(data.content)) inline.push({ messageId, iso, content: data.content });
  }
  // Part rows are streamed in message order, so the same tool event carries the same timestamp and
  // read order as the message walk. A message with part rows uses them; only a message without any
  // uses its inline content (older rows).
  const withParts = new Set<string>();
  if (detected.hasSessionPart) {
    const rows = db
      .prepare(`SELECT sp.message_id AS message_id, ${partColumns('sp.data')} FROM session_part sp JOIN session_message sm ON sm.id = sp.message_id WHERE sp.session_id = ? ORDER BY sm.seq, sm.time_created, sm.id, sp.ordinal`)
      .iterate(sessionId) as IterableIterator<PartRow>;
    for (const row of rows) {
      const messageId = asString(row.message_id);
      if (!messageId || !isoById.has(messageId)) continue; // parts of unreadable messages are not observed
      withParts.add(messageId);
      if (!row.valid || row.kind !== 'object') {
        acc.malformedRows++;
        continue;
      }
      absorbPartRow(acc, row, isoById.get(messageId), true);
    }
  }
  for (const entry of inline) {
    if (entry.messageId && withParts.has(entry.messageId)) continue;
    for (const item of entry.content) {
      if (!isObject(item)) continue;
      acc.parts++;
      if (item.type !== 'tool') continue;
      const state = isObject(item.state) ? item.state : undefined;
      const input = state && isObject(state.input) ? state.input : null;
      const outputText = state && state.status === 'completed' ? v2OutputText(state) : '';
      acc.absorbTool(
        { tool: asString(item.name) ?? asString(item.tool) ?? 'unknown', input, status: asString(state?.status) ?? 'unknown', outputText },
        entry.iso,
      );
    }
  }
}

// Each session is read with the schema that actually holds its rows, not the one the database
// reports overall: a v1-only session in a migrated database that also has v2 tables is still read.
// Where both schemas hold rows for a session (mid-migration), v2 is canonical.
function sessionHasRows(db: Db, table: 'session_message' | 'message', sessionId: string): boolean {
  return db.prepare(`SELECT 1 FROM ${table} WHERE session_id = ? LIMIT 1`).get(sessionId) !== undefined;
}

function readSessionWithDb(
  db: Db,
  detected: DetectedSchema,
  databasePath: string,
  bytes: number,
  session: SessionRow,
): OpenCodeSessionSummary {
  const acc = new SessionAccumulator();
  acc.seedTimes(session.startedAt, session.endedAt);
  const useV2 = detected.hasV2 && sessionHasRows(db, 'session_message', session.id);
  const useV1 = !useV2 && detected.hasV1 && sessionHasRows(db, 'message', session.id);
  if (useV2) absorbV2Session(db, session.id, detected, acc);
  else if (useV1) absorbV1Session(db, session.id, acc);
  const schema: OpenCodeSchema = useV2 ? 'v2' : useV1 ? 'v1' : detected.schema;
  // The project is a directory path: redacted like every other text field the report carries.
  return acc.summary({ sessionId: session.id, project: redactPath(session.project), database: databasePath, bytes, schema });
}

// ---------------------------------------------------------------------------
// Public APIs for later audit integration. All are read-only and consent is the
// caller's responsibility (the future CLI must gate them behind --consent, as
// the Claude audit does); none of them writes to the database or its directory.
// ---------------------------------------------------------------------------

export async function listOpenCodeSessions(databasePath: string): Promise<OpenCodeSessionInfo[]> {
  const { db, bytes, close, verify } = await openReadOnly(databasePath);
  try {
    const detected = detectSchema(db, databasePath);
    const sessions = listSessionRows(db, detected).map((session) => ({
      sessionId: session.id,
      project: session.project,
      database: databasePath,
      bytes,
      schema: detected.schema,
      ...(session.startedAt ? { startedAt: session.startedAt } : {}),
      ...(session.endedAt ? { endedAt: session.endedAt } : {}),
    }));
    verify();
    return sessions;
  } catch (error) {
    if (error instanceof DataError) throw error;
    throw new DataError(`OpenCode database at ${databasePath} could not be read (${sqliteCode(error)}); its sessions are excluded as unknown.`);
  } finally {
    close();
  }
}

export async function readOpenCodeSession(databasePath: string, sessionId: string): Promise<OpenCodeSessionSummary> {
  const { db, bytes, close, verify } = await openReadOnly(databasePath);
  try {
    const detected = detectSchema(db, databasePath);
    const session = listSessionRows(db, detected).find((row) => row.id === sessionId);
    if (!session) throw new DataError(`No OpenCode session "${sessionId}" found in ${databasePath}.`);
    const summary = readSessionWithDb(db, detected, databasePath, bytes, session);
    verify();
    return summary;
  } catch (error) {
    if (error instanceof DataError) throw error;
    throw new DataError(`OpenCode session "${sessionId}" in ${databasePath} could not be read (${sqliteCode(error)}); it is excluded as unknown.`);
  } finally {
    close();
  }
}

export interface OpenCodeDatabaseSummary {
  database: string;
  bytes: number;
  schema: OpenCodeSchema;
  sessions: OpenCodeSessionSummary[];
  bounds: {
    projectsListed: number;
    projectsScanned: number;
    sessionsListed: number;
    sessionsScanned: number;
    sessionsSkipped: number;
    messages: number;
    parts: number;
    malformedRows: number;
  };
  skipped: { session: string; reason: string }[];
  limitations: string[];
}

export const OPENCODE_LIMITATIONS: string[] = [
  'Read-only with a backed-up snapshot: without sidecars, the database is opened read-only. With a live journal/WAL sidecar, a consistent point-in-time snapshot (including committed WAL content) is taken with SQLite\'s online backup API into a private temporary directory and opened read-only instead. The main database and WAL are never changed, checkpointed or deleted; SQLite may create or update transient reader marks in the source -shm file. Source changes after the backup do not invalidate the snapshot. The backup needs temporary space up to the database size and stops after five minutes; if it cannot finish, the audit fails rather than reporting stale data as fresh.',
  'OpenCode storage is not a documented stable API; a host version change can change table or JSON shapes, and unknown shapes degrade to fewer observations instead of a false report.',
  'Only opencode.db (or an explicit OPENCODE_DB override) is read. Release-channel databases (opencode-<channel>.db) and the frozen pre-SQLite flat-file layout are not read.',
  'Token counts are provider-reported per assistant message, summed verbatim. They say nothing measured about subscription quota or cost, and this reader never converts them into either; it does not even select cost columns. In v1, upstream overwrites a multi-step message\'s tokens on each step-finish, so output/reasoning for multi-step messages can be undercounted; v2 compaction-message tokens are excluded from assistant usage.',
  'Reports contain file paths, search patterns, tool names, sizes and truncated output fingerprints - never file, output or raw command content. Redaction of incidental secrets in those text fields is best-effort and not a guarantee.',
  'Reads and searches are counted within one session only, so cross-session reuse is never claimed.',
];

export async function readOpenCodeDatabase(databasePath: string, options: { project?: string; sessionId?: string; maxSessions?: number } = {}): Promise<OpenCodeDatabaseSummary> {
  const { db, bytes, close, verify } = await openReadOnly(databasePath);
  try {
    const detected = detectSchema(db, databasePath);
    const allListed = listSessionRows(db, detected);
    let projects = [...new Set(allListed.map((session) => session.project))];
    if (options.project) projects = selectProjects(projects.map((project) => ({ project })), options.project, 'OpenCode', true).map((entry) => entry.project);
    const selectedProjects = new Set(projects);
    const projectSessions = allListed.filter((session) => selectedProjects.has(session.project));
    const listed = options.sessionId === undefined
      ? projectSessions
      : projectSessions.filter((session) => session.id === options.sessionId);
    if (options.sessionId !== undefined && !listed.length) {
      throw new DataError(`No OpenCode session with ID "${options.sessionId}" was found in the selected project(s).`);
    }
    if (options.sessionId !== undefined && listed.length > 1) {
      throw new DataError(`Session ID "${options.sessionId}" matches multiple OpenCode sessions; narrow the audit with --project.`);
    }
    const ordered = [...listed].sort((a, b) => (b.endedAt ?? b.startedAt ?? '').localeCompare(a.endedAt ?? a.startedAt ?? '') || a.id.localeCompare(b.id));
    const maxSessions = options.maxSessions ?? Number.POSITIVE_INFINITY;
    const selected = ordered.slice(0, maxSessions);
    const sessions: OpenCodeSessionSummary[] = [];
    const skipped: { session: string; reason: string }[] = [];
    let messages = 0;
    let parts = 0;
    let malformedRows = 0;
    for (const session of selected) {
      try {
        const summary = readSessionWithDb(db, detected, databasePath, bytes, session);
        sessions.push(summary);
        messages += summary.messages;
        parts += summary.parts;
        malformedRows += summary.malformedRows;
      } catch (error) {
        // A failed session read is unknown data, never a zero contribution.
        skipped.push({ session: session.id, reason: error instanceof Error ? `${sqliteCode(error)}: ${error.message}` : String(error) });
      }
    }
    const limitations = [...OPENCODE_LIMITATIONS];
    if (listed.length > selected.length) limitations.push(`${listed.length - selected.length} matching session(s) beyond the ${maxSessions}-session cap were not read.`);
    if (skipped.length) limitations.push(`${skipped.length} session(s) could not be read and are excluded as unknown: ${skipped.map((entry) => `${entry.session} (${entry.reason})`).join('; ')}`);
    if (malformedRows) limitations.push(`${malformedRows} message/part row(s) were unparseable and excluded from observations.`);
    const empty = sessions.filter((session) => session.yieldedNothing);
    if (empty.length) limitations.push(`${empty.length} session(s) had no message or part rows in the v1 or v2 schema, so their usage and tool observations are unknown, not zero: ${empty.map((session) => session.sessionId).join(', ')}`);
    verify();
    return {
      database: databasePath,
      bytes,
      schema: detected.schema,
      sessions,
      bounds: { projectsListed: new Set(allListed.map((session) => session.project)).size, projectsScanned: new Set(selected.map((session) => session.project)).size, sessionsListed: listed.length, sessionsScanned: sessions.length, sessionsSkipped: skipped.length + listed.length - selected.length, messages, parts, malformedRows },
      skipped,
      limitations,
    };
  } catch (error) {
    if (error instanceof DataError) throw error;
    throw new DataError(`OpenCode database at ${databasePath} could not be read (${sqliteCode(error)}); its sessions are excluded as unknown.`);
  } finally {
    close();
  }
}

/** Per-session reader mirroring ClaudeTranscript, for audits that process one session at a time. */
export class OpenCodeTranscript {
  constructor(
    readonly database: string,
    readonly sessionId: string,
    readonly project: string,
    readonly bytes: number,
    readonly schema: OpenCodeSchema = 'v1',
  ) {}

  async read(): Promise<OpenCodeSessionSummary> {
    const summary = await readOpenCodeSession(this.database, this.sessionId);
    return { ...summary, project: this.project || summary.project, bytes: this.bytes || summary.bytes, schema: summary.schema };
  }
}
