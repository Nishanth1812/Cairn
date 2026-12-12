import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { estimateTokens } from '../core/estimate/tokenEstimator.js';
import { formatContext } from '../cli/format.js';
import { searchChunks } from '../context/search.js';
import { rankCandidates } from '../context/ranker.js';
import { packContext } from '../context/packer.js';
import { walkRepository } from '../indexer/walker.js';
import { queryTerms } from '../context/query.js';
import type Database from 'better-sqlite3';

export type RetrievalQuery = { query: string; expectedTop3: string[]; split?: 'tuning' | 'heldout'; repo?: string };

const BASELINE_STOPWORDS = new Set(['the', 'and', 'for', 'are', 'where', 'how', 'what', 'when', 'which', 'with', 'from', 'that', 'this', 'into', 'does']);

function baseline(files: Awaited<ReturnType<typeof walkRepository>>, query: string): Array<{ path: string; text: string }> {
  const terms = [...new Set(queryTerms(query).map((term) => term.toLowerCase()))].filter((term) => term.length > 2 && !BASELINE_STOPWORDS.has(term));
  if (!terms.length) return [];
  const allMatch: Array<{ path: string; text: string }> = [];
  const partial: Array<{ path: string; text: string; hits: number }> = [];
  for (const file of files) {
    const lower = file.content.toLowerCase();
    let hits = 0;
    for (const term of terms) if (lower.includes(term)) hits++;
    if (hits === terms.length) allMatch.push({ path: file.path, text: file.content });
    else if (hits > 0) partial.push({ path: file.path, text: file.content, hits });
  }
  if (allMatch.length) return allMatch.slice(0, 5);
  return partial.sort((a, b) => b.hits - a.hits).slice(0, 5).map(({ path, text }) => ({ path, text }));
}

export async function runRetrievalBenchmark(db: Database.Database, repoId: string, root: string, queries: RetrievalQuery[], outputDir: string, indexMs?: number, queryFixture = 'tests/cairn/golden/queries.json') {
  const corpus = (await walkRepository(root)).filter((file) => file.path !== queryFixture);
  const rows: Array<{ query: string; split: 'tuning' | 'heldout'; expectedTop3: string[]; baselineTokens: number; weftTokens: number; ratio: number | null; hitAt1: boolean; hitAt3: boolean; hitAt5: boolean; baselineFiles: string[]; weftFiles: string[] }> = [];
  for (const entry of queries) {
    const hits = baseline(corpus, entry.query);
    const baselineTokens = hits.reduce((sum, hit) => sum + estimateTokens(hit.text), 0);
    const ranked = rankCandidates(searchChunks(db, repoId, entry.query, 100).filter((item) => item.path !== queryFixture), entry.query);
    const rankedPaths = [...new Set(ranked.map((item) => item.path))];
    const topPaths = new Set(rankedPaths.slice(0, 2));
    const compact = packContext(ranked.filter((item) => topPaths.has(item.path)), 1000, entry.query);
    const output = formatContext(compact.items, entry.query);
    const expected = new Set(entry.expectedTop3);
    const hit = (count: number) => rankedPaths.slice(0, count).some((path) => expected.has(path));
    rows.push({ query: entry.query, split: entry.split ?? 'tuning', expectedTop3: entry.expectedTop3, baselineTokens, weftTokens: estimateTokens(output), ratio: compact.items.length ? baselineTokens / estimateTokens(output) : null,
      hitAt1: hit(1), hitAt3: hit(3), hitAt5: hit(5), baselineFiles: hits.map((item) => item.path), weftFiles: rankedPaths.slice(0, 5) });
  }
  const stats = (items: typeof rows) => {
    const values = items.map((row) => row.weftTokens).sort((a, b) => a - b);
    return { mean: values.reduce((sum, value) => sum + value, 0) / (values.length || 1), max: values.at(-1) ?? 0 };
  };
  const evaluate = (split: 'tuning' | 'heldout') => {
    const items = rows.filter((row) => row.split === split);
    return { queryCount: items.length, hitAt1: items.filter((row) => row.hitAt1).length / (items.length || 1), hitAt3: items.filter((row) => row.hitAt3).length / (items.length || 1), hitAt5: items.filter((row) => row.hitAt5).length / (items.length || 1), tokens: stats(items) };
  };
  const ratios = rows.map((row) => row.ratio).filter((value): value is number => value !== null).sort((a, b) => a - b);
  const middle = Math.floor(ratios.length / 2);
  const dbBytes = db.name === ':memory:' ? null : await stat(db.name).then((value) => value.size).catch(() => null);
  const report = { scope: 'Retrieval cost only; hit rates use distinct ranked files and token counts measure packed context.', repo: resolve(root), queryCount: rows.length, corpusFiles: corpus.length, indexMs: indexMs ?? null, dbBytes, tuning: evaluate('tuning'), heldout: evaluate('heldout'), rows, ratio: { mean: ratios.reduce((sum, value) => sum + value, 0) / (ratios.length || 1), median: ratios.length % 2 ? ratios[middle] ?? 0 : ((ratios[middle - 1] ?? 0) + (ratios[middle] ?? 0)) / 2 }, createdAt: new Date().toISOString() };
  await mkdir(outputDir, { recursive: true });
  const path = join(outputDir, `retrieval-${Date.now()}.json`);
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return { ...report, reportPath: path };
}
