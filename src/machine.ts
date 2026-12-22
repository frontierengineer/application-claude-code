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

// What a command with no fixed time to finish is held to instead.
export interface Stall {
  // Killed when it has made no progress for this long, and answered with an
  // error saying so. Progress is anything it writes, and a new mark.
  afterMilliseconds: number;
  // How often the mark is read.
  everyMilliseconds: number;
  // How far it has got, in any words: an answer unlike the last is progress,
  // and one that cannot be read is none.
  mark(): Promise<string>;
}

export type RunOptions = {
  cwd?: string;
  env?: Record<string, string>;
} & (
  // Killed when it runs longer, and answered with an error saying so.
  | { timeoutMilliseconds: number }
  | { stall: Stall }
);

const seconds = (milliseconds: number): string => `${Math.round(milliseconds / 100) / 10} s`;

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
    const stall = 'stall' in options ? options.stall : null;
    const within = 'stall' in options ? options.stall.afterMilliseconds : options.timeoutMilliseconds;
    const overdue = stall ? `it made no progress for ${seconds(within)}` : `it did not finish within ${seconds(within)}`;
    let stdout = '';
    let stderr = '';
    let settled = false;
    const settle = (ran: Ran) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearInterval(sampling);
      done(ran);
    };
    const expire = () => {
      child.kill('SIGKILL');
      settle({ code: null, stdout, stderr, error: overdue });
    };
    let deadline = setTimeout(expire, within);
    const progressed = () => {
      if (settled || !stall) return;
      clearTimeout(deadline);
      deadline = setTimeout(expire, within);
    };
    let last: string | null = null;
    let reading = false;
    const sample = async (read: Stall) => {
      if (reading) return;
      reading = true;
      const mark = await read.mark().catch(() => last);
      reading = false;
      if (mark === last) return;
      if (last !== null) progressed();
      last = mark;
    };
    const sampling = stall ? setInterval(() => void sample(stall), stall.everyMilliseconds) : undefined;
    if (stall) void sample(stall);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      progressed();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      progressed();
    });
    child.on('error', (error) => settle({ code: null, stdout, stderr, error: error.message }));
    child.on('close', (code) => settle({ code, stdout, stderr, error: null }));
  });
}

export function lastLines(text: string, count = 3): string {
  return text.split('\n').map((line) => line.trim()).filter((line) => line.length > 0).slice(-count).join(' ').slice(0, 400);
}
