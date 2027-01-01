#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { formatContext } from './format.js';
import { redactDeep, redactSafe } from '../core/security/redactor.js';
import { getUserPaths } from '../config/paths.js';
import { isStorageError, storageFailure } from '../storage/storageErrors.js';
import { performance } from 'node:perf_hooks';

export interface CliIo { stdout: (text: string) => void; stderr: (text: string) => void }
export interface CliResult { code: number; data?: unknown; warnings?: string[]; errors?: string[]; status?: string }

// The version comes from the package.json that ships with this code: dist/ (the bundle) or the source tree, one level below it.
// Read at runtime so `--version` cannot drift from the published package.
export function packageVersion(start = dirname(fileURLToPath(import.meta.url))): string {
  for (let dir = start; ; dir = dirname(dir)) {
    const file = join(dir, 'package.json');
    if (existsSync(file)) {
      try {
        const data = JSON.parse(readFileSync(file, 'utf8')) as { name?: unknown; version?: unknown };
        if (data.name === '@nishanth1812/cairn' && typeof data.version === 'string') return data.version;
      } catch { /* keep walking: a damaged or foreign package.json is not this package */ }
    }
    if (dirname(dir) === dir) return 'unknown';
  }
}

const HELP = `cairn context — local-first code index and task memory for AI coding agents

Usage: cairn context "<question>" [options]
       cairn context <command> [options]

Commands: init, setup, auto, doctor, onboard, instructions, repos, index, search, task,
          checkpoint, intent, health, portfolio, verify, feedback, stats, bench, hooks,
          clean, migrate devpulse

Search: cairn context search "<words>" [repo] ranks code by relevance.
  --exact lists every case-insensitive literal match (file:line); --regex does the same for a pattern; --path <part> narrows either; --kind function|class|interface|type|method|variable lists definitions (use * for all);
  --refs <symbol> lists import, re-export, call, and module-level usage sites;
  Queries like "class definitions in backend" also return matching symbols;
  --limit N caps the list. Run from a folder of repos to search all of them.
  Words after -- are searched as text, even when they start with a dash: search --exact -- --primary-color

Index: cairn context index [repo] updates the index, patching a small change in place. --force rebuilds it from scratch.

Verify: cairn context verify [--timeout <seconds>] -- <command> runs a check and records its result (default limit 120 s).

Global flags: --json --quiet --verbose --help --version`;

const COMMAND_HELP: Record<string, string> = {
  doctor: `cairn doctor — verify Cairn installation, database integrity, and harness setup

Usage: cairn doctor [--json] [--repair --yes]

Options:
  --repair --yes   Move a damaged SQLite database aside (.corrupt-*) and create a fresh one
  --json           Emit machine-readable JSON output`,
  setup: `cairn context setup — install or remove global managed instructions and optional hooks

Usage: cairn context setup [options]

Options:
  --harness <list>  Comma-separated: claude-code,codex,opencode,t3 (default: claude-code,codex,opencode)
  --hooks           Install Claude Code lifecycle hooks (SessionStart, UserPromptSubmit, Stop, PreCompact)
  --tool-hints      Also install the advisory PreToolUse hint (implies --hooks)
  --uninstall       Remove managed instruction blocks and Cairn hooks (keeps state database; turns autoOnboard off)
  --dry-run         Show what would change without writing files`,
  clean: `cairn context clean — remove stale index generations and old telemetry

Usage: cairn context clean [--scope indexes|all] [--dry-run] [--yes] [--force]

Options:
  --scope <scope>   indexes (default) or all (also prunes expired telemetry and state files)
  --dry-run         Report how many rows would be removed without deleting
  --yes             Confirm deletion (required without --dry-run)
  --force           Force a full SQLite VACUUM even when freelist space is small`,
  search: `cairn context search — search indexed code by relevance, exact text, regex, kind, or references

Usage: cairn context search "<query>" [repo] [options]

Options:
  --exact           List every case-insensitive literal match (file:line)
  --regex           List every regex match (file:line); 5 s timeout guard
  --path <part>     Narrow --exact or --regex results to matching paths
  --kind <kind>     List definitions (function|class|interface|type|method|variable; use "*" for all)
  --refs <symbol>   List import, re-export, call, and module-level usage sites (case-insensitive)
  --repo <name>     Target a specific registered repository
  --limit <n>       Cap number of results
  --budget <n>      Cap returned tokens`,
  verify: `cairn context verify — run a verification command and attach its redacted output to the active task

Usage: cairn context verify [--suggest] [--task <id>] [--timeout <seconds>] -- <command>

Options:
  --suggest          Suggest test/lint commands for the current working tree changes
  --task <id>        Attach result to a specific task (defaults to latest active task)
  --timeout <sec>    Kill command after <sec> seconds (default: 120)`,
  task: `cairn context task — track task checkpoints across sessions

Usage: cairn context task start <title> [--repo <name>]
       cairn context task checkpoint <id>
       cairn context task resume <id>`,
  repos: `cairn context repos — manage registered repositories

Usage: cairn context repos register [path] [--name <name>]
       cairn context repos unregister <repo>
       cairn context repos list
       cairn context repos status [repo]
       cairn context repos fuzzy <query>`,
  onboard: `cairn context onboard — register, index, and write repository instruction files

Usage: cairn context onboard [path] [--harness claude-code,codex,opencode,t3]`,
  instructions: `cairn context instructions — sync or check repo CLAUDE.md and AGENTS.md managed blocks

Usage: cairn context instructions sync [--dry-run]
       cairn context instructions check`,
  hooks: `cairn context hooks — install or uninstall Claude Code hooks directly

Usage: cairn context hooks install [--global] [--tool-hints] [--portable] [--dry-run]
       cairn context hooks uninstall [--global] [--dry-run]`,
};

const SETUP_DOCTOR_GROUPS = new Set(['init', 'setup', 'auto', 'doctor', 'hooks', 'onboard', 'instructions']);

const COMMANDS = new Set(['init', 'setup', 'auto', 'doctor', 'hook', 'hooks', 'onboard', 'instructions', 'repos', 'index', 'search', 'context', 'task', 'checkpoint', 'intent', 'health', 'portfolio', 'verify', 'feedback', 'stats', 'bench', 'clean', 'migrate', 'help']);

function parseGlobal(args: string[]): { args: string[]; json: boolean; quiet: boolean; verbose: boolean } {
  const result = { args: [] as string[], json: false, quiet: false, verbose: false };
  for (const [index, arg] of args.entries()) {
    if (arg === '--') { result.args.push(...args.slice(index)); break; } // the rest is a command or query text, not options
    if (arg === '--json') result.json = true;
    else if (arg === '--quiet') result.quiet = true;
    else if (arg === '--verbose') result.verbose = true;
    else result.args.push(arg);
  }
  return result;
}

function commandName(args: string[]): string {
  if (args.includes('--version')) return 'version';
  if (args.includes('--help') || args.length === 0 || args[0] === 'help') return 'help';
  const group = args.find((arg) => !arg.startsWith('--')) ?? 'help';
  const subcommands = new Set(['instructions', 'repos', 'task', 'intent', 'migrate', 'bench']);
  if (subcommands.has(group)) return `${group} ${args.slice(args.indexOf(group) + 1).find((arg) => !arg.startsWith('--')) ?? ''}`.trim();
  return group;
}

export async function runCli(argv = process.argv.slice(2), io: CliIo = { stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text) }): Promise<number> {
  if (process.env.CAIRN_TIMING === '1') {
    const boot = Number(process.env.CAIRN_TIMING_BOOT);
    if (Number.isFinite(boot)) {
      io.stderr(`CAIRN_TIMING node_startup=${boot.toFixed(1)}ms\n`);
    }
  }
  // A leading `--` only says that the next word is a query, not a command name; options may still follow it.
  const first = argv.findIndex((arg) => !['--json', '--quiet', '--verbose'].includes(arg));
  const parsed = parseGlobal(argv[first] === '--' ? [...argv.slice(0, first), 'context', ...argv.slice(first + 1)] : argv);
  const args = parsed.args[0] && !parsed.args[0].startsWith('-') && !COMMANDS.has(parsed.args[0]) ? ['context', ...parsed.args] : parsed.args;
  const separator = args.indexOf('--'), options = separator < 0 ? args : args.slice(0, separator);
  const command = commandName(options);
  let result: CliResult;
  if (options.includes('--version')) result = { code: 0, data: { version: packageVersion() } };
  else if (options.includes('--help') || options.includes('-h') || args.length === 0 || args[0] === 'help') {
    const topic = args[0] === 'help' ? args[1] : args.find((arg) => !arg.startsWith('-'));
    result = { code: 0, data: (topic && COMMAND_HELP[topic]) || HELP };
  }
  else if (args[0] === 'hook') result = await (await import('./hookCommand.js')).runHookCommand(args[1]);
  else {
    try {
      const group = args[0];
      const isContextVerify = group === 'context' && args[1] === 'verify' && (args.includes('--') || args.includes('--suggest'));
      const run = (group === 'search' || group === 'context') && !isContextVerify
        ? (await import('./commands/lookup.js')).runLookupCommand
        : group && SETUP_DOCTOR_GROUPS.has(group)
          ? (await import('./commands/doctor.js')).runSetupDoctorCommand
          : (await import('./commands/manage.js')).runManageCommand;
      const boot = Number(process.env.CAIRN_TIMING_BOOT);
      if (process.env.CAIRN_TIMING === '1' && Number.isFinite(boot)) io.stderr(`CAIRN_TIMING module_load=${Math.max(0, performance.now() - boot).toFixed(1)}ms\n`);
      result = await run(isContextVerify ? ['verify', ...args.slice(2)] : args, !parsed.json);
    }
    catch (error) {
      const reportedError = isStorageError(error) ? storageFailure(getUserPaths().state, error, 64 * 1024 * 1024) : error;
      const message = redactSafe(parsed.verbose && reportedError instanceof Error && !isStorageError(reportedError) ? reportedError.stack ?? reportedError.message : reportedError instanceof Error ? reportedError.message : String(reportedError));
      const explicitCode = Number((reportedError as { exitCode?: number }).exitCode);
      const code = explicitCode || (/integrity violation|database disk image is malformed|schema version .* is newer|unknown migration version/i.test(message) ? 6 : 1);
      result = { code, status: code === 2 ? 'invalid_arguments' : code === 3 ? 'missing_resource' : code === 5 ? 'cancelled' : code === 6 ? 'integrity_violation' : 'error', errors: [message] };
    }
  }
  if (parsed.json) {
    const status = result.status ?? (result.code === 0 ? 'success' : result.code === 4 ? 'partial' : result.code === 5 ? 'cancelled' : result.code === 6 ? 'integrity_violation' : result.code === 3 ? 'missing_resource' : result.code === 2 ? 'invalid_arguments' : 'error');
    io.stdout(`${JSON.stringify(redactDeep({ schema_version: 1, command, ok: result.code === 0, status, data: result.data ?? null, warnings: result.warnings ?? [], errors: result.errors ?? [] }))}\n`);
  } else {
    if (!parsed.quiet) {
      if (typeof result.data === 'string') io.stdout(`${redactSafe(result.data)}\n`);
      else if (command === 'context' && result.data && typeof result.data === 'object' && 'items' in result.data) {
        const context = result.data as { items: Parameters<typeof formatContext>[0]; query?: string };
        io.stdout(`${redactSafe(formatContext(context.items, context.query) || 'No matches.')}\n`);
      }
      else if (result.data !== undefined) io.stdout(`${redactSafe(JSON.stringify(result.data, null, 2))}\n`);
      for (const warning of result.warnings ?? []) io.stderr(`Warning: ${redactSafe(warning)}\n`);
    }
    for (const error of result.errors ?? []) io.stderr(`Error: ${redactSafe(error)}\n`);
  }
  return result.code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  // A reader that closes early (`cairn context search x | head`) is not an error.
  process.stdout.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE') throw error; process.exit(process.exitCode ?? 0); });
  runCli().then((code) => { process.exitCode = code; }).catch((error: unknown) => { process.stderr.write(`${redactSafe(error instanceof Error ? error.message : String(error))}\n`); process.exitCode = 1; });
}
