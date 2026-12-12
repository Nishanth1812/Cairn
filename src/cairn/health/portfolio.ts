import { existsSync } from 'node:fs';
import type { RepoEntry } from '../core/registry/repoRegistry.js';
import { checkRepoHealth, type HealthReport } from './healthChecker.js';

// Git runs in every repo at once; a handful at a time keeps a portfolio of dozens of repos from starving the machine.
export const PORTFOLIO_CONCURRENCY = 4;

export interface PortfolioEntry {
  repo: RepoEntry;
  /** `missing`: the registered folder no longer exists (moved or deleted). `error`: the folder exists but its health could not be read. */
  status: 'ok' | 'missing' | 'error';
  health?: HealthReport;
  error?: string;
}

export interface PortfolioSummary {
  repositories: PortfolioEntry[];
  totals: { repositories: number; checked: number; missing: number; failed: number; unmergedBranches: number; staleBranches: number; todoCount: number; dirtyFilesCount: number };
}

async function inspect(repo: RepoEntry): Promise<PortfolioEntry> {
  if (!existsSync(repo.rootPath)) return { repo, status: 'missing' };
  try { return { repo, status: 'ok', health: await checkRepoHealth(repo.rootPath) }; }
  catch (error) { return { repo, status: 'error', error: error instanceof Error ? error.message : String(error) }; }
}

export async function generatePortfolioSummary(repos: RepoEntry[]): Promise<PortfolioSummary> {
  const results: PortfolioEntry[] = new Array(repos.length);
  let next = 0;
  // A fixed pool of workers pulls the next repo; a failure in one repo is recorded on that repo and never stops the others.
  const worker = async () => {
    while (next < repos.length) {
      const index = next++;
      results[index] = await inspect(repos[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PORTFOLIO_CONCURRENCY, repos.length) }, worker));
  const totals = { repositories: results.length, checked: 0, missing: 0, failed: 0, unmergedBranches: 0, staleBranches: 0, todoCount: 0, dirtyFilesCount: 0 };
  for (const entry of results) {
    if (entry.status === 'missing') { totals.missing++; continue; }
    if (entry.status === 'error' || !entry.health) { totals.failed++; continue; }
    totals.checked++;
    totals.unmergedBranches += entry.health.unmergedBranches.length;
    totals.staleBranches += entry.health.staleBranches.length;
    totals.todoCount += entry.health.todoCount;
    totals.dirtyFilesCount += entry.health.dirtyFilesCount;
  }
  return { repositories: results, totals };
}
