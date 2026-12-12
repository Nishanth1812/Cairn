import { estimateTokens } from '../core/estimate/tokenEstimator.js';
import type { BoundedContextPackage, RankedChunk, SelectedChunk } from './types.js';
import { queryTerms } from './query.js';

// Below this many spare tokens a clipped window says too little to be worth showing.
const MIN_WINDOW_TOKENS = 150;
// A result scoring under this share of the best matches at most a stray word of the query; packing it only spends budget.
// Lexical scores are min-max normalized per query, so the weakest chunk is always near zero: the floor must stay low.
const RELEVANCE_FLOOR = 0.15;
// A file answers a question in a few places; more windows from one file crowd out the other files that matter.
const MAX_WINDOWS_PER_FILE = 2;
// The `path:lines  symbol` line the formatter prints above each window is paid for by the budget too.
const HEADER_TOKENS = 12;

/** Tokens one window costs: its text plus the header line that shows where it is. */
const costOf = (chunk: { path: string; safeText: string }) => estimateTokens(chunk.safeText) + estimateTokens(chunk.path) + HEADER_TOKENS;

/** The lines of a chunk around its first query match that fit `maxTokens` (header excluded), with the line range they cover. */
function clipToBudget(chunk: RankedChunk, query: string, maxTokens: number): RankedChunk {
  const lines = chunk.safeText.split(/\r?\n/);
  const terms = queryTerms(query).map(term => term.toLowerCase());
  const anchor = Math.max(0, lines.findIndex(line => terms.some(term => line.toLowerCase().includes(term))));
  const anchorLine = lines[anchor] ?? '';
  if (estimateTokens(anchorLine) > maxTokens) {
    // A single line bigger than the budget: keep the window around the match. 3 characters per token is the conservative
    // rate, so the window fits whatever the text is; a shrink loop covers surrogate-pair edges.
    let maxChars = Math.max(0, Math.floor(maxTokens * 3));
    const match = terms.map(term => anchorLine.toLowerCase().indexOf(term)).find(index => index >= 0) ?? 0;
    const window = (size: number) => {
      let from = Math.max(0, Math.min(match - Math.floor(size / 2), anchorLine.length - size));
      let to = from + size;
      if (from > 0 && /[\uDC00-\uDFFF]/.test(anchorLine[from]!)) from++;
      if (to < anchorLine.length && /[\uD800-\uDBFF]/.test(anchorLine[to - 1]!)) to--;
      return { from, to };
    };
    let { from, to } = window(maxChars);
    while (maxChars > 0 && estimateTokens(anchorLine.slice(from, to)) > maxTokens) { maxChars--; ({ from, to } = window(maxChars)); }
    return { ...chunk, safeText: anchorLine.slice(from, to), startLine: chunk.startLine + anchor, endLine: chunk.startLine + anchor };
  }
  let start = anchor, end = anchor + 1;
  // Grow one line at a time, after the match first (a signature is followed by its body), until the budget is spent.
  for (let grew = true; grew;) {
    grew = false;
    for (const next of [end < lines.length ? end : -1, start > 0 ? start - 1 : -1]) {
      if (next < 0) continue;
      const candidate = lines.slice(next === end ? start : next, next === end ? next + 1 : end).join('\n');
      if (estimateTokens(candidate) > maxTokens) continue;
      grew = true;
      if (next === end) end++; else start--;
    }
  }
  return { ...chunk, safeText: lines.slice(start, end).join('\n'), startLine: chunk.startLine + start, endLine: chunk.startLine + end - 1 };
}

export function packContext(candidates: RankedChunk[], maxTokens: number, query = ''): BoundedContextPackage {
  const sorted = [...candidates].sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.startLine - b.startLine);
  const floor = (sorted[0]?.score ?? 0) * RELEVANCE_FLOOR;
  const selected: RankedChunk[] = [];
  for (const candidate of sorted) {
    if (selected.some(item => item.path === candidate.path && item.startLine <= candidate.endLine && candidate.startLine <= item.endLine)) continue;
    selected.push(candidate);
  }
  let estimatedTokens = 0;
  let omittedCount = 0;
  let clippedCount = 0;
  const windowsPerFile = new Map<string, number>();
  const items: SelectedChunk[] = [];
  for (const candidate of selected) {
    const isFirst = items.length === 0;
    if (!isFirst && (candidate.score < floor || (windowsPerFile.get(candidate.path) ?? 0) >= MAX_WINDOWS_PER_FILE)) { omittedCount++; continue; }
    const cost = costOf(candidate);
    if (estimatedTokens + cost <= maxTokens) {
      items.push({ ...candidate, estimatedTokens: cost });
      estimatedTokens += cost;
      windowsPerFile.set(candidate.path, (windowsPerFile.get(candidate.path) ?? 0) + 1);
      continue;
    }
    const room = maxTokens - estimatedTokens;
    // A chunk bigger than the room left (one long function) is shown as a window around its match rather than dropped.
    // The first item is always clipped to fit, however small the budget, so the answer is never empty without a reason.
    if (room >= MIN_WINDOW_TOKENS || (isFirst && room > HEADER_TOKENS)) {
      const clipped = clipToBudget(candidate, query, room - HEADER_TOKENS - estimateTokens(candidate.path));
      const clippedCost = costOf(clipped);
      if (estimatedTokens + clippedCost <= maxTokens) {
        items.push({ ...clipped, estimatedTokens: clippedCost });
        estimatedTokens += clippedCost;
        clippedCount++;
        windowsPerFile.set(candidate.path, (windowsPerFile.get(candidate.path) ?? 0) + 1);
        continue;
      }
    }
    omittedCount++;
  }
  return { query, estimatedTokens, budget: maxTokens, isTruncated: omittedCount + clippedCount > 0, items, omittedCount };
}
