import { spawn } from 'node:child_process';
import { getWorkingTreeStatus, userEnvironment } from '../core/gitstate/gitRunner.js';
import { redactSafe } from '../core/security/redactor.js';

export interface VerificationRecord {
  command: string;
  exitCode: number;
  durationMs: number;
  outputTail: string;
  ranAt: string;
  /** Union of the files dirty before the run and dirty after it. */
  changedFiles: string[];
  /** Files that were clean before the run and dirty after it: what the command itself changed. Absent on older records. */
  changedDuringRun?: string[];
}

export interface ShellInvocation { file: string; args: string[]; windowsVerbatimArguments: boolean }

/**
 * How the command is handed to the shell. On Windows, cmd.exe `/s /c` strips the outer quotes and runs the rest
 * as written, so the command must reach cmd unescaped. Node's default argument quoting would turn inner quotes into
 * `\"`, which cmd does not understand, so `node -e "..."` would break. Verbatim arguments avoid that.
 */
export function shellInvocation(command: string, platform: NodeJS.Platform = process.platform, comspec = process.env.ComSpec): ShellInvocation {
  if (platform === 'win32') return { file: comspec || 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`], windowsVerbatimArguments: true };
  return { file: '/bin/sh', args: ['-c', command], windowsVerbatimArguments: false };
}

/**
 * One word is already a shell command (the caller quoted it). Several words are argv entries that must reach the program unchanged,
 * so a word with anything the shell would act on is quoted.
 */
export function shellCommand(words: string[], platform: NodeJS.Platform = process.platform): string {
  if (words.length <= 1) return words[0] ?? '';
  if (platform !== 'win32') return words.map((word) => /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`).join(' ');
  // cmd.exe reads `&`, `|`, `%` and others even inside quotes once a `"` is escaped for the program, so then every special character gets a caret.
  const carets = (text: string) => text.replace(/[\s"&|<>()^%!]/g, '^$&');
  return words.map((word, index) => {
    if (word && !/[\s"&|<>()^%!;*?`$'{}[\]]/.test(word)) return word;
    if (index === 0) return `"${word}"`; // the program itself: cmd.exe looks it up without the quotes, and a path cannot hold one
    const quoted = `"${word.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
    return /["&|<>()^%!]/.test(word) ? carets(quoted) : quoted;
  }).join(' ');
}

async function changedSnapshot(repoRoot: string): Promise<string[]> {
  const status = await getWorkingTreeStatus(repoRoot).catch(() => ({ staged: [], unstaged: [], untracked: [] }));
  return [...new Set([...status.staged, ...status.unstaged, ...status.untracked])].sort();
}

function runShell(repoRoot: string, command: string, timeoutMs: number): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolve) => {
    const invocation = shellInvocation(command);
    const child = spawn(invocation.file, invocation.args, {
      cwd: repoRoot,
      env: userEnvironment(),
      detached: process.platform !== 'win32',
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '', settled = false, timedOut = false;
    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, output });
    };
    const killTree = () => {
      if (process.platform === 'win32' && child.pid) spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).unref();
      else if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
    };
    const timer = setTimeout(() => { timedOut = true; killTree(); }, timeoutMs);
    const append = (chunk: Buffer) => { output += chunk.toString(); if (Buffer.byteLength(output) > 8192) output = Buffer.from(output).subarray(-8192).toString('utf8'); };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.once('error', (error) => { output += `\n${error.message}`; finish(127); });
    child.once('close', (code) => {
      if (timedOut) output += `\nStopped after ${timeoutMs / 1000} s; allow more with --timeout <seconds>.`;
      finish(timedOut ? 124 : code ?? 1);
    });
  });
}

export async function runVerification(repoRoot: string, command: string, options: { timeoutMs?: number; displayCommand?: string } = {}): Promise<VerificationRecord> {
  const started = Date.now(), ranAt = new Date().toISOString(), timeoutMs = options.timeoutMs ?? 120_000;
  // Snapshot before and after: a formatter or codegen step writes files only while the command runs.
  const before = await changedSnapshot(repoRoot);
  const { exitCode, output } = await runShell(repoRoot, command, timeoutMs);
  const after = await changedSnapshot(repoRoot);
  const beforeSet = new Set(before);
  return {
    command: options.displayCommand ?? command,
    exitCode,
    durationMs: Date.now() - started,
    outputTail: redactSafe(Buffer.from(output).subarray(-4096).toString('utf8')),
    ranAt,
    changedFiles: [...new Set([...before, ...after])].sort(),
    changedDuringRun: after.filter((file) => !beforeSet.has(file)),
  };
}
