// Opt-in (`audit --with-cairn-telemetry`): counts the `cairn context` lookups Cairn Context recorded for each audited
// Claude Code session. The state database is opened read-only (see readOnlySqlite.ts) and never written.
import { existsSync } from 'node:fs';
import { platform } from 'node:os';
import { join } from 'node:path';
import { getUserPaths } from '../config/paths.js';
import { openReadOnlySqlite } from './readOnlySqlite.js';

export interface AuditedSessionCounts { sessionId: string; project: string; nativeSearchCalls: number; largeOutputCount: number }
export interface CairnSessionTelemetry extends AuditedSessionCounts { cairnLookups: number }
export interface CairnTelemetry { database: string; available: boolean; message?: string; sessions: CairnSessionTelemetry[] }

export async function cairnTelemetry(sessions: AuditedSessionCounts[], home?: string): Promise<CairnTelemetry> {
  // An explicit --home audits another tree: only the database under it, never one this user's environment points at.
  const database = join(getUserPaths(platform(), home === undefined ? process.env : { HOME: home }).state, 'weft.db');
  if (!existsSync(database)) {
    return { database, available: false, message: `No Cairn Context database at ${database}; no lookups are recorded for these sessions.`, sessions: [] };
  }
  const handle = await openReadOnlySqlite(database, 'Cairn Context', 'Run `cairn context init` to create it.');
  try {
    // Lookups are stored with the key "<session id>-<agent id>", so match the id followed by its separator.
    const lookups = handle.db.prepare("SELECT COUNT(*) AS n FROM tool_calls WHERE tool IN ('search', 'context') AND substr(session, 1, length(?) + 1) = ? || '-'");
    const counted = sessions.map((session) => ({ ...session, cairnLookups: (lookups.get(session.sessionId, session.sessionId) as { n: number }).n }));
    handle.verify();
    return { database, available: true, sessions: counted };
  } finally {
    handle.close();
  }
}
