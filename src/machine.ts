import { spawn } from 'node:child_process';
import { access, constants, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, join } from 'node:path';

export interface Machine {
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  execPath: string;
  now(): number;
}

export const realMachine: Machine = {
  env: process.env,
  platform: process.platform,
  execPath: process.execPath,
  now: () => Date.now(),
};

// Whether a process of that id runs on this machine, whoever owns it.
export function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function homeOf(machine: Machine): string {
  return machine.env.HOME || machine.env.USERPROFILE || homedir();
}

async function executable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function which(machine: Machine, name: string): Promise<string | null> {
  const extensions = machine.platform === 'win32' ? (machine.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const directory of (machine.env.PATH ?? '').split(delimiter)) {
    if (directory === '') continue;
    for (const extension of extensions) {
      const candidate = join(directory, `${name}${extension.toLowerCase()}`);
      if (await executable(candidate)) return candidate;
    }
  }
  return null;
}

export async function firstExecutable(paths: readonly string[]): Promise<string | null> {
  for (const path of paths) if (await executable(path)) return path;
  return null;
}

export interface Command {
  command: string;
  args: string[];
}

const nodeScript = /\.(c|m)?js$/i;
const windowsLauncher = /\.(cmd|bat)$/i;
const launchedPath = /"(?:\w+=)?%(?:~dp0|dp0%)\\?([^"%]+)"/g;
const nodeItself = /^node(\.exe)?$/i;
const nodeShebang = /^#!.*\bnode\b/;

// The script a Windows launcher runs, as it names it relative to its own
// directory: the last such path past the node.exe it may also name, in each
// form npm and Frontier write them. Null when it names none.
export function shimTarget(text: string): string | null {
  const named = [...text.matchAll(launchedPath)].map((match) => match[1] ?? '').filter((path) => path !== '' && !nodeItself.test(basename(path.replaceAll('\\', '/'))));
  return named.at(-1) ?? null;
}

async function startsWithNodeShebang(path: string): Promise<boolean> {
  const text = await readFile(path, 'utf8').catch(() => '');
  return nodeShebang.test(text.split('\n', 1)[0] ?? '');
}

// How to run the file at path, or null when it cannot be run without a shell.
// Windows starts only a program directly; a .cmd or .bat runs only under
// cmd.exe, which Node refuses to start unasked, so a launcher is answered as
// what it launches, and a script without an extension, which Windows cannot
// start at all, runs with node when its shebang names node.
export async function nodeAware(machine: Machine, path: string): Promise<Command | null> {
  const real = await realpath(path).catch(() => path);
  if (machine.platform === 'win32' && windowsLauncher.test(real)) {
    const target = shimTarget(await readFile(real, 'utf8').catch(() => ''));
    if (target === null) return null;
    const launched = join(dirname(real), ...target.split(/[\\/]/));
    if (windowsLauncher.test(launched) || !(await exists(launched))) return null;
    return nodeAware(machine, launched);
  }
  if (nodeScript.test(real)) return { command: machine.execPath, args: [real] };
  if (machine.platform === 'win32' && extname(real) === '') return (await startsWithNodeShebang(real)) ? { command: machine.execPath, args: [real] } : null;
  return { command: real, args: [] };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
  error: string | null;
}

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  // Killed when it runs longer, and answered with an error saying so.
  timeoutMilliseconds: number;
}

export function run(machine: Machine, command: Command, args: readonly string[], options: RunOptions): Promise<Ran> {
  return new Promise((done) => {
    const path = [dirname(machine.execPath), machine.env.PATH ?? ''].filter(Boolean).join(delimiter);
    // Node throws, rather than emitting 'error', for a spawn it refuses
    // outright, a .cmd or .bat on Windows among them.
    const child = (() => {
      try {
        return spawn(command.command, [...command.args, ...args], {
          cwd: options.cwd ?? homeOf(machine),
          env: { ...machine.env, PATH: path, ...options.env },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (thrown) {
        return thrown instanceof Error ? thrown : new Error(String(thrown));
      }
    })();
    if (child instanceof Error) {
      done({ code: null, stdout: '', stderr: '', error: child.message });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const settle = (ran: Ran) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      done(ran);
    };
    const deadline = setTimeout(() => {
      child.kill('SIGKILL');
      settle({ code: null, stdout, stderr, error: `it did not finish within ${Math.round(options.timeoutMilliseconds / 1000)} s` });
    }, options.timeoutMilliseconds);
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', (error) => settle({ code: null, stdout, stderr, error: error.message }));
    child.on('close', (code) => settle({ code, stdout, stderr, error: null }));
  });
}

export function lastLines(text: string, count = 3): string {
  return text.split('\n').map((line) => line.trim()).filter((line) => line.length > 0).slice(-count).join(' ').slice(0, 400);
}
