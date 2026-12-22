import { readdir, realpath, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { type Command, type Machine, firstExecutable, lastLines, nodeAware, run, which } from './machine.ts';

// The npm beside the Node that runs this worker comes first: a Frontier build
// carries its own Node with npm, and a PATH's npm may belong to another Node.
// Its npm-cli.js is run with that Node, ahead of the launcher beside it, which
// on Windows is an npm.cmd that Node does not start.
export async function locateNpm(machine: Machine): Promise<Command | null> {
  const beside = dirname(machine.execPath);
  const found = (await realpath(join(beside, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')).catch(() => null))
    ?? (await realpath(join(beside, 'node_modules', 'npm', 'bin', 'npm-cli.js')).catch(() => null))
    ?? (await firstExecutable([join(beside, 'npm'), join(beside, 'npm.cmd')]))
    ?? (await which(machine, 'npm'));
  return found ? nodeAware(machine, found) : null;
}

// npm on a slow registry takes as long as it takes, and is held to its
// progress, not to the clock: one that has stalled is killed. Its progress is
// each request it says it finished, and any change in how many entries and
// bytes the install holds, or its cache holds unfinished or kept.
const stalledAfterMilliseconds = 2 * 60 * 1000;
const sampledEveryMilliseconds = 5_000;
const cacheWithinMilliseconds = 30_000;
const requestLine = /^npm http\b/;
const cacheWritten = [['_cacache', 'tmp'], ['_cacache', 'content-v2']];

// How many entries the directory holds, however deep, and their bytes.
async function held(directory: string): Promise<string> {
  const names = await readdir(directory, { recursive: true }).catch(() => []);
  const sizes = await Promise.all(names.map(async (name) => (await stat(join(directory, name)).catch(() => null))?.size ?? 0));
  return `${names.length}:${sizes.reduce((total, size) => total + size, 0)}`;
}

// Where npm keeps its cache, in its own words, which its configuration and
// npm_config_cache decide; null when it does not say.
async function cacheOf(machine: Machine, npm: Command): Promise<string | null> {
  const asked = await run(machine, npm, ['config', 'get', 'cache'], { cwd: machine.env.HOME, timeoutMilliseconds: cacheWithinMilliseconds });
  const said = asked.code === 0 ? asked.stdout.trim() : '';
  return said === '' ? null : said;
}

async function progressOf(prefix: string, cache: string | null): Promise<string> {
  const watched = [join(prefix, 'node_modules'), ...(cache === null ? [] : cacheWritten.map((parts) => join(cache, ...parts)))];
  return (await Promise.all(watched.map(held))).join(' ');
}

const networkCodes = ['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ERR_SOCKET_TIMEOUT', 'EPROTO'];
const certificateCodes = ['SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID'];
const defaultRegistry = 'registry.npmjs.org';

export type Unreached = { host: string; code: string; certificate: boolean };

export function unreachedRegistry(output: string): Unreached | null {
  const code = [...certificateCodes, ...networkCodes].find((candidate) => new RegExp(`\\b${candidate}\\b`).test(output));
  if (!code) return null;
  const host = /https?:\/\/([^/\s:'"]+)/.exec(output)?.[1] ?? defaultRegistry;
  return { host, code, certificate: certificateCodes.includes(code) };
}

export type InstallOutcome = { ok: true } | { ok: false; reason: string; unreached?: Unreached };

export interface InstallOptions {
  stalledMilliseconds?: number;
  sampleMilliseconds?: number;
}

export async function npmInstall(machine: Machine, prefix: string, specification: string, options: InstallOptions = {}): Promise<InstallOutcome> {
  const npm = await locateNpm(machine);
  if (!npm) return { ok: false, reason: 'npm is not on this worker' };
  const cache = await cacheOf(machine, npm);
  const stall = { afterMilliseconds: options.stalledMilliseconds ?? stalledAfterMilliseconds, everyMilliseconds: options.sampleMilliseconds ?? sampledEveryMilliseconds, mark: () => progressOf(prefix, cache) };
  const ran = await run(machine, npm, ['install', '--prefix', prefix, '--no-audit', '--no-fund', '--no-update-notifier', '--loglevel=http', specification], { cwd: machine.env.HOME, stall });
  if (ran.error) return { ok: false, reason: ran.error };
  if (ran.code !== 0) {
    const output = (ran.stderr || ran.stdout).split('\n').filter((line) => !requestLine.test(line)).join('\n');
    const reason = lastLines(output) || `npm exited with code ${ran.code}`;
    const unreached = unreachedRegistry(output);
    return unreached ? { ok: false, reason, unreached } : { ok: false, reason };
  }
  return { ok: true };
}

export interface InstallFailure {
  message: string;
  at: number;
  retryAt: number;
}

export class Installer {
  private running: Promise<InstallOutcome> | null = null;
  private failures = 0;
  private last: InstallFailure | null = null;
  private readonly machine: Machine;
  constructor(machine: Machine) {
    this.machine = machine;
  }

  get busy(): boolean {
    return this.running !== null;
  }

  failure(): InstallFailure | null {
    return this.last && this.machine.now() < this.last.retryAt ? this.last : null;
  }

  async run(work: () => Promise<InstallOutcome>): Promise<InstallOutcome> {
    if (this.running) return this.running;
    this.running = (async () => {
      try {
        const outcome = await work();
        if (outcome.ok) {
          this.failures = 0;
          this.last = null;
        } else {
          this.failures += 1;
          const minutes = Math.min(60, 4 ** (this.failures - 1));
          const at = this.machine.now();
          this.last = { message: outcome.reason, at, retryAt: at + minutes * 60_000 };
        }
        return outcome;
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }
}
