import type Database from 'better-sqlite3';
import { posix as path } from 'node:path';
import type { SearchResult } from './types.js';
import { referenceSites, type ReferenceSite } from '../core/referenceSites.js';
import { CODE_LANGUAGES } from '../indexer/symbols.js';
import { ftsRepoToken } from '../storage/migrator.js';
import { queryTerms } from './query.js';

export interface ReferenceHit { path: string; line: number; name: string; kind: string; referenceKind: 'call' | 'import' | 're-export' | 'module-level'; groupName: string }

const LANGUAGES = CODE_LANGUAGES.map((language) => `'${language}'`).join(', ');

export function searchChunks(db: Database.Database, repoId: string, query: string, limit = 20): SearchResult[] {
  const terms = queryTerms(query);
  if (!terms.length || !Number.isFinite(limit) || limit < 1) return [];
  const termsMatch = terms.map(term => `"${term.replaceAll('"', '""')}"`).join(' OR ');
  const match = `repo_scope:${ftsRepoToken(repoId)} AND (${termsMatch})`;
  const state = db.prepare('SELECT active_generation FROM repo_index_state WHERE repo_id = ?').get(repoId) as { active_generation: number | null } | undefined;
  if (state?.active_generation == null) return [];
  // Symbols are looked up only for the rows that survive the LIMIT; doing it per match cost 4-5x the search itself.
  const rows = db.prepare(`
    WITH top AS MATERIALIZED (
      SELECT f.id AS fileId, f.path, c.start_line AS startLine, c.end_line AS endLine, c.safe_text AS safeText, bm25(chunk_fts, 0.0, 6.0, 4.0, 1.0) AS rank
      FROM chunk_fts
      JOIN chunks c ON c.id = chunk_fts.rowid
      JOIN files f ON f.id = c.file_id
      WHERE chunk_fts MATCH ? AND f.repo_id = ? AND f.generation_id = ?
      ORDER BY rank ASC, f.path ASC, c.start_line ASC
      LIMIT ?
    )
    SELECT path, startLine, endLine, safeText, rank,
      COALESCE((SELECT MAX((SELECT COUNT(*) FROM edges e WHERE e.target_symbol_id = s.id)) FROM symbols s WHERE s.file_id = top.fileId AND s.start_line BETWEEN top.startLine AND top.endLine), 0) AS referenceCount,
      COALESCE((SELECT group_concat(name, char(31)) FROM symbols s WHERE s.file_id = top.fileId AND s.start_line <= top.endLine AND s.end_line >= top.startLine), '') AS symbolNames
    FROM top
    ORDER BY rank ASC, path ASC, startLine ASC
  `).all(match, repoId, state.active_generation, Math.floor(limit)) as Array<{
    path: string; startLine: number; endLine: number; safeText: string; rank: number; referenceCount: number; symbolNames: string;
  }>;
  const ranked = rows.map(({ rank, symbolNames, ...row }) => ({ ...row, rank, symbols: symbolNames ? symbolNames.split(String.fromCharCode(31)) : [] }));
  // Exact symbol names are looked up directly: a definition must be a candidate even when plain text matching ranks it below the limit.
  // Matched case-insensitively (the ranker lowercases words too), and a lookup typed with the declared case lists first.
  const names = [...new Set(terms)].slice(0, 12);
  const placeholders = names.map(() => '?').join(',');
  const defined = db.prepare(`
    SELECT f.path AS path, c.start_line AS startLine, c.end_line AS endLine, c.safe_text AS safeText, s.name AS name
    FROM symbols s JOIN files f ON f.id = s.file_id JOIN chunks c ON c.file_id = f.id AND s.start_line BETWEEN c.start_line AND c.end_line
    WHERE f.repo_id = ? AND f.generation_id = ? AND s.name COLLATE NOCASE IN (${placeholders})
    ORDER BY CASE WHEN s.name IN (${placeholders}) THEN 0 ELSE 1 END,
      CASE s.kind WHEN 'function' THEN 0 WHEN 'class' THEN 1 WHEN 'interface' THEN 2 WHEN 'type' THEN 3 WHEN 'method' THEN 4 ELSE 5 END,
      f.path, s.start_line
    LIMIT 20
  `).all(repoId, state.active_generation, ...names, ...names) as Array<{ path: string; startLine: number; endLine: number; safeText: string; name: string }>;
  const byKey = new Map(ranked.map((row) => [`${row.path}:${row.startLine}`, row as typeof row & { defines?: string[] }]));
  for (const hit of defined) {
    const key = `${hit.path}:${hit.startLine}`;
    const row = byKey.get(key) ?? { path: hit.path, startLine: hit.startLine, endLine: hit.endLine, safeText: hit.safeText, rank: 0, symbols: [hit.name] } as (typeof ranked)[number] & { defines?: string[] };
    (row.defines ??= []).push(hit.name);
    if (!byKey.has(key)) { byKey.set(key, row); ranked.push(row); }
  }
  const all = ranked.slice(0, Math.floor(limit) + defined.length);
  const bestRank = Math.min(...all.map(row => row.rank));
  const worstRank = Math.max(...all.map(row => row.rank));
  return all.map(({ rank, ...row }) => ({
    ...row,
    normalizedBM25: worstRank === bestRank ? 1 : (worstRank - rank) / (worstRank - bestRank),
  }));
}

export function searchReferences(db: Database.Database, repoId: string, name: string): ReferenceHit[] {
  return db.transaction(() => scanReferences(db, repoId, name)).deferred();
};

function scanReferences(db: Database.Database, repoId: string, name: string): ReferenceHit[] {
  const state = db.prepare('SELECT active_generation FROM repo_index_state WHERE repo_id = ?').get(repoId) as { active_generation: number | null } | undefined;
  if (state?.active_generation == null) return [];
  const targets = db.prepare('SELECT DISTINCT f.path, s.name FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.name COLLATE NOCASE = ? AND f.repo_id = ? AND f.generation_id = ?')
    .all(name, repoId, state.active_generation) as Array<{ path: string; name: string }>;
  if (!targets.length) return [];
  if (db.prepare('SELECT 1 FROM reference_index_generations WHERE generation_id = ?').get(state.active_generation)) return searchIndexedReferences(db, repoId, state.active_generation, name, targets);
  // A generation from an older version has no stored sites until its rebuild finishes: read them from the files that can hold one.
  const files = db.prepare(`
    SELECT f.id, f.path, f.language FROM files f
    WHERE f.repo_id = ? AND f.generation_id = ? AND f.language IN (${LANGUAGES})
      AND EXISTS (SELECT 1 FROM chunks c WHERE c.file_id = f.id AND (instr(lower(c.safe_text), lower(?)) > 0 OR (instr(c.safe_text, 'export') > 0 AND instr(c.safe_text, '*') > 0)))
  `).all(repoId, state.active_generation, name) as Array<{ id: number; path: string; language: string }>;
  const getSymbols = db.prepare('SELECT name, kind, start_line AS startLine, end_line AS endLine FROM symbols WHERE file_id = ? ORDER BY start_line, id');
  const getChunks = db.prepare('SELECT start_line AS startLine, safe_text AS safeText FROM chunks WHERE file_id = ? ORDER BY start_line');
  const declaredNames = new Set(targets.map((target) => target.name));
  const sites = files.flatMap((file) => referenceSites(getChunks.all(file.id) as Array<{ startLine: number; safeText: string }>, getSymbols.all(file.id) as Array<{ name: string; kind: string; startLine: number; endLine: number }>, file.language, declaredNames).map((site) => ({ ...site, path: file.path })));
  return referenceHits(sites, targets);
}

function searchIndexedReferences(db: Database.Database, repoId: string, generationId: number, name: string, targets: Array<{ path: string }>): ReferenceHit[] {
  const sites = db.prepare(`SELECT f.path, r.identifier, r.line, r.group_name AS groupName, r.symbol_kind AS symbolKind, r.reference_kind AS referenceKind, r.specifier FROM reference_sites r JOIN files f ON f.id = r.file_id WHERE (r.identifier COLLATE NOCASE = ? OR (r.identifier = '' AND r.specifier IS NOT NULL)) AND f.repo_id = ? AND f.generation_id = ? AND f.language IN (${LANGUAGES})`)
    .all(name, repoId, generationId) as Array<ReferenceSite & { path: string }>;
  return referenceHits(sites, targets);
}

/** Named sites, plus each `export * from` whose relative JS/TS module is one of the files that declare the name. */
function referenceHits(sites: Array<ReferenceSite & { path: string }>, targets: Array<{ path: string }>): ReferenceHit[] {
  // shortcut: identifier spelling stands in for compiler symbol identity; same-name declarations can add false positives until language parsers are available.
  const targetModules = new Set(targets.map(({ path: file }) => stripSourceExtension(file)));
  const hits = new Map<string, ReferenceHit>();
  for (const { path: file, identifier, line, groupName, symbolKind, referenceKind, specifier } of sites) {
    if (!identifier && !targetModules.has(resolveModule(file, specifier!))) continue;
    hits.set(`${file}:${line}:${referenceKind}`, { path: file, line, name: groupName, kind: symbolKind, referenceKind, groupName });
  }
  return [...hits.values()].sort((a, b) => a.path.localeCompare(b.path) || (a.groupName === b.groupName ? a.line - b.line : a.groupName === 'module level' ? -1 : b.groupName === 'module level' ? 1 : a.groupName.localeCompare(b.groupName)));
}
function stripSourceExtension(value: string): string { return value.replace(/\.(?:[cm]?[jt]sx?)$/i, ''); }
function resolveModule(file: string, specifier: string): string { return stripSourceExtension(path.normalize(path.join(path.dirname(file), specifier))); }

export function countSearchFiles(db: Database.Database, repoId: string, query: string): number {
  const terms = queryTerms(query);
  if (!terms.length) return 0;
  const termsMatch = terms.map(term => `"${term.replaceAll('"', '""')}"`).join(' OR ');
  const match = `repo_scope:${ftsRepoToken(repoId)} AND (${termsMatch})`;
  const state = db.prepare('SELECT active_generation FROM repo_index_state WHERE repo_id = ?').get(repoId) as { active_generation: number | null } | undefined;
  if (state?.active_generation == null) return 0;
  return (db.prepare('SELECT COUNT(DISTINCT f.path) AS count FROM chunk_fts JOIN chunks c ON c.id = chunk_fts.rowid JOIN files f ON f.id = c.file_id WHERE chunk_fts MATCH ? AND f.repo_id = ? AND f.generation_id = ?').get(match, repoId, state.active_generation) as { count: number }).count;
}
