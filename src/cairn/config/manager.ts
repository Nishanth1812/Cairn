import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getUserPaths } from './paths.js';

export interface WeftConfig { version: 1; repositories: string[]; autoOnboard: boolean; maxTrackedFiles: number; retentionDays: number }
const DEFAULT_CONFIG: WeftConfig = { version: 1, repositories: [], autoOnboard: true, maxTrackedFiles: 20_000, retentionDays: 90 };
const configPath = () => join(getUserPaths().config, 'config.json');

/** The user's config file exists but is not valid JSON. Saving over it would destroy their settings, so saves refuse. */
export class ConfigParseError extends Error {
  constructor(readonly path: string, readonly backup: string | undefined, cause: unknown) {
    super(`${path} is not valid JSON${backup ? ` (a copy was kept at ${backup})` : ''}. Fix or remove it, then retry.`, { cause });
  }
}

function validateConfig(value: unknown): WeftConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...DEFAULT_CONFIG };
  const data = value as Record<string, unknown>;
  return { version: 1, repositories: Array.isArray(data.repositories) ? data.repositories.filter((v): v is string => typeof v === 'string') : [], autoOnboard: typeof data.autoOnboard === 'boolean' ? data.autoOnboard : true, maxTrackedFiles: Number.isSafeInteger(data.maxTrackedFiles) && Number(data.maxTrackedFiles) > 0 ? Number(data.maxTrackedFiles) : 20_000, retentionDays: Number.isSafeInteger(data.retentionDays) && Number(data.retentionDays) >= 1 && Number(data.retentionDays) <= 3650 ? Number(data.retentionDays) : 90 };
}

// PowerShell 5 writes a UTF-8 byte-order mark, which JSON.parse rejects.
const parseConfigText = (text: string): unknown => JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;

export async function loadConfig(path = configPath()): Promise<WeftConfig> {
  let text: string;
  try { text = await readFile(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_CONFIG }; throw error; }
  try { return validateConfig(parseConfigText(text)); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // Defaults keep the CLI working; saveConfig refuses to replace the broken file.
    process.stderr.write(`cairn: ${path} is not valid JSON; using defaults until it is fixed (saving is blocked to protect it)\n`);
    return { ...DEFAULT_CONFIG };
  }
}

export async function saveConfig(config: WeftConfig, path = configPath()): Promise<void> {
  await refuseToReplaceCorruptConfig(path);
  const valid = validateConfig(config);
  await mkdir(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  try { await writeFile(temporary, `${JSON.stringify(valid, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' }); await rename(temporary, path); }
  finally { await rm(temporary, { force: true }); }
}

/** An unparseable existing file is copied to `<file>.bad` (kept if one is already there) and the save is refused. */
async function refuseToReplaceCorruptConfig(path: string): Promise<void> {
  if (!existsSync(path)) return;
  const text = await readFile(path, 'utf8').catch(() => undefined);
  if (text === undefined) return;
  try { parseConfigText(text); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const backup = `${path}.bad`;
    if (!existsSync(backup)) await copyFile(path, backup);
    throw new ConfigParseError(path, backup, error);
  }
}
