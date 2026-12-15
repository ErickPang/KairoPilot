import { spawn, type ChildProcess } from 'child_process';
import { z } from 'zod';
import { ToolDefinition } from '../llm/types';
import { ShellExecutionPolicy } from '../security/permissions';
import { toolError, toolOk } from './result';
import { terminateProcessTree } from './processTree';
import { startProcessJob } from './processJobs';
import type { BackgroundJobSnapshot } from '../../../shared/contracts';
import { isolateProcess } from '../security/processIsolation';
const EXECUTION_MAX_BUFFER_BYTES = 1024 * 1024;
const SHELL_CONTROL_PATTERN = /[|&;<>()$`\n\r]/;
const INTERACTIVE_COMMANDS = new Set(['vim', 'vi', 'nano', 'top', 'less', 'more', 'man']);
const INTERACTIVE_ARGS = new Set(['-i', '--interactive', '--watch']);

export interface NormalizedExecuteCommandInput {
  command: string;
  args: string[];
}

export interface ExecuteCommandToolOptions {
  cwd: string;
  policy?: Partial<ShellExecutionPolicy>;
  owner?: () => { sessionId: string; runId: string } | null;
  onJobComplete?: (snapshot: BackgroundJobSnapshot) => void;
}

function tokenizeCommandLine(commandLine: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let activeQuote: '"' | "'" | null = null;

  for (let index = 0; index < commandLine.length; index += 1) {
    const char = commandLine[index];

    if (activeQuote) {
      if (char === activeQuote) {
        activeQuote = null;
        continue;
      }
      current += char;
      continue;
    }

    if (char === '"' || char === "'") {
      activeQuote = char;
      continue;
    }

    if (/\s/.test(char)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }

    current += char;
  }

  if (activeQuote) {
    throw new Error('Unclosed quote in command input.');
  }

  if (current.length > 0) {
    tokens.push(current);
  }

  return tokens;
}

function validateCommandBinary(command: string): string {
  const normalizedCommand = command.trim();
  if (!normalizedCommand) {
    throw new Error('Command is required.');
  }
  if (SHELL_CONTROL_PATTERN.test(normalizedCommand)) {
    throw new Error('Shell control characters are not allowed in command.');
  }
  if (/\s/.test(normalizedCommand)) {
    throw new Error('Command must be a binary name only. Put arguments in args[].');
  }
  return normalizedCommand;
}

function normalizeCommandArgs(rawArgs: unknown): string[] {
  if (rawArgs === undefined) {
    return [];
  }
  if (!Array.isArray(rawArgs)) {
    throw new Error('args must be an array of strings.');
  }
  return rawArgs.map((value) => {
    if (typeof value !== 'string') {
      throw new Error('args must contain only strings.');
    }
    if (value.includes('\u0000')) {
      throw new Error('args must not contain null bytes.');
    }
    return value;
  });
}

export function normalizeExecuteCommandInput(args: Record<string, unknown>): NormalizedExecuteCommandInput {
  const rawCommand = typeof args.command === 'string' ? args.command.trim() : '';
  const normalizedArgs = normalizeCommandArgs(args.args);

  if (normalizedArgs.length > 0) {
    return {
      command: validateCommandBinary(rawCommand),
      args: normalizedArgs
    };
  }

  if (!rawCommand) {
    throw new Error('Command is required.');
  }

  if (SHELL_CONTROL_PATTERN.test(rawCommand)) {
    throw new Error('Shell control characters are not allowed. Use structured args instead.');
  }

  const tokens = tokenizeCommandLine(rawCommand);
  if (tokens.length === 0) {
    throw new Error('Command is required.');
  }

  return {
    command: validateCommandBinary(tokens[0]),
    args: tokens.slice(1)
  };
}

export function isInteractiveShellCommand(command: string, args: string[]) {
  if (INTERACTIVE_COMMANDS.has(command.trim())) {
    return true;
  }

  return args.some((arg) => INTERACTIVE_ARGS.has(arg.trim()));
}

function getShellPolicy(options: ExecuteCommandToolOptions) {
  return {
    enabled: options.policy?.enabled ?? true,
    requiresApproval: options.policy?.requiresApproval ?? true,
    timeoutMs: options.policy?.timeoutMs ?? 60_000,
    maxBufferBytes: options.policy?.maxBufferBytes ?? EXECUTION_MAX_BUFFER_BYTES,
    allowInteractive: options.policy?.allowInteractive ?? false
  } satisfies ShellExecutionPolicy;
}

export async function runCommandProcess(command: string, args: string[], options: {
  cwd: string; timeoutMs: number; maxBufferBytes: number; limitPerStream?: boolean;
  onOutput?: (stream: 'stdout' | 'stderr', text: string) => void;
  retainTail?: boolean;
  processIsolation?: 'off' | 'workspace_write';
  onProcess?: (child: ChildProcess) => void;
}, signal?: AbortSignal) {
  signal?.throwIfAborted();
  let stdout = '';
  let stderr = '';
  let stdoutBytes = 0;
  let stderrBytes = 0;

  const isolated = isolateProcess(command, args, options.cwd, options.processIsolation === 'workspace_write');
  let child: ReturnType<typeof spawn>;
  try { child = spawn(isolated.command, isolated.args, {
    cwd: options.cwd,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: isolated.env
  }); } catch (error) { isolated.dispose(); throw error; }
  options.onProcess?.(child);
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');

  return new Promise<{ stdout: string; stderr: string; exitCode: number; error?: string; terminationFailed?: boolean }>((resolve) => {
    let settled = false;
    let stopReason: string | undefined;
    const finish = (exitCode: number, error = stopReason, terminationFailed = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', onAbort);
      child.stdout?.destroy();
      child.stderr?.destroy();
      try { isolated.dispose(); } catch { error = `${error || ''} Private process temporary directory cleanup failed.`.trim(); }
      resolve({ stdout: stdout.trim(), stderr: stderr.trim(), exitCode, error, terminationFailed });
    };
    const stop = (reason: string) => {
      if (settled || stopReason) return;
      stopReason = reason;
      clearTimeout(timeoutId);
      void terminateProcessTree(child).then(
        () => finish(child.exitCode ?? 1),
        () => finish(1, `${reason} Unable to terminate the command process tree.`, true)
      );
    };
    const onAbort = () => stop('Command cancelled by user.');
    const timeoutId = setTimeout(() => stop(`Command timed out after ${options.timeoutMs} ms.`), options.timeoutMs);

    child.stdout?.on('data', (chunk: string) => {
      if (stopReason || settled) return;
      stdoutBytes += Buffer.byteLength(chunk);
      if (!options.retainTail && stdoutBytes + (options.limitPerStream ? 0 : stderrBytes) > options.maxBufferBytes) {
        stop(`Command output exceeded max buffer size of ${options.maxBufferBytes} bytes.`);
        return;
      }
      stdout += chunk;
      if (options.retainTail) stdout = stdout.slice(-Math.max(1, Math.floor(options.maxBufferBytes / 4)));
      options.onOutput?.('stdout', chunk);
    });

    child.stderr?.on('data', (chunk: string) => {
      if (stopReason || settled) return;
      stderrBytes += Buffer.byteLength(chunk);
      if (!options.retainTail && stderrBytes + (options.limitPerStream ? 0 : stdoutBytes) > options.maxBufferBytes) {
        stop(`Command output exceeded max buffer size of ${options.maxBufferBytes} bytes.`);
        return;
      }
      stderr += chunk;
      if (options.retainTail) stderr = stderr.slice(-Math.max(1, Math.floor(options.maxBufferBytes / 4)));
      options.onOutput?.('stderr', chunk);
    });

    child.on('error', (err) => { if (!stopReason) finish(1, err.message); });

    child.on('close', (exitCode) => {
      if (!stopReason) finish(exitCode ?? 1);
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

export const createExecuteCommandTool = (options: string | ExecuteCommandToolOptions): ToolDefinition => ({
  name: 'execute_command',
  metadata: { source: 'builtin' },
  description: `Execute a non-interactive command in the current workspace (${typeof options === 'string' ? options : options.cwd}). Provide the binary in command and each argument separately in args. Do not use shell operators like &&, |, >, <, ; or command substitution.`,
  parameters: z.object({
    background: z.boolean().optional().describe('Run in the background. Use job_output/job_list/job_kill to observe and stop it. A running job is not a successful command result.'),
    command: z.string().describe('The executable or binary name only, for example "npm", "git", "node", or "python3".'),
    args: z.array(z.string()).default([]).describe('Arguments passed to the executable as a string array, for example ["run", "build"].'),
    verification: z.boolean().optional().describe('Set true only when this command intentionally verifies a task requirement. Records the actual exit status as separate verification evidence.')
  }),
  execute: async (args: Record<string, unknown>, signal?: AbortSignal) => {
    try {
      const resolvedOptions = typeof options === 'string' ? { cwd: options } : options;
      const shellPolicy = getShellPolicy(resolvedOptions);
      const normalized = normalizeExecuteCommandInput(args);
      if (!shellPolicy.enabled) {
        throw new Error('Shell execution is disabled by the current execution profile.');
      }
      if (!shellPolicy.allowInteractive && isInteractiveShellCommand(normalized.command, normalized.args)) {
        throw new Error('Interactive shell commands are not allowed.');
      }
      if (signal?.aborted) return toolError('Command cancelled by user.');

      if (args.background === true) {
        const owner = resolvedOptions.owner?.();
        if (!owner) return toolError('Background execution requires an owned task run.');
        const job = startProcessJob(owner.sessionId, owner.runId, normalized.command, (jobSignal, onOutput, registerStop) => runCommandProcess(normalized.command, normalized.args, {
          cwd: resolvedOptions.cwd, timeoutMs: resolvedOptions.policy?.backgroundTimeoutMs ?? 600000,
          maxBufferBytes: shellPolicy.maxBufferBytes, onOutput, retainTail: true, processIsolation: resolvedOptions.policy?.processIsolation, onProcess: child => registerStop(() => terminateProcessTree(child))
        }, jobSignal), resolvedOptions.onJobComplete);
        return toolOk({ job, message: 'Started in background. Inspect its final exit status with job_output; this is not verification success.' });
      }

      const output = await runCommandProcess(normalized.command, normalized.args, {
        cwd: resolvedOptions.cwd, timeoutMs: shellPolicy.timeoutMs, maxBufferBytes: shellPolicy.maxBufferBytes, processIsolation: resolvedOptions.policy?.processIsolation
      }, signal);

      if (output.error) {
        return toolError(output.error, {
          stdout: output.stdout,
          stderr: output.stderr,
          exitCode: output.exitCode,
        });
      }

      if (output.exitCode !== 0) {
        return toolError(`Command exited with code ${output.exitCode}`, {
          stdout: output.stdout,
          stderr: output.stderr || `Exit code: ${output.exitCode}`,
          exitCode: output.exitCode,
        });
      }

      return toolOk({
        stdout: output.stdout,
        stderr: output.stderr,
        exitCode: 0,
      });
    } catch (error) {
      const err = error as { message: string };
      if (signal?.aborted) {
        return toolError('Command cancelled by user.');
      }
      return toolError(err.message || 'Unknown shell error', {
        stdout: '',
        stderr: err.message,
        exitCode: 1,
      });
    }
  },
});
