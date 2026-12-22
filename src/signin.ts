import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { RuntimeSignIn } from '../../application';
import { type Command, type Machine, homeOf, nodeAware, run, which } from './machine.ts';
import { judgeVersion } from './version.ts';

type Translate = (token: string, values?: Record<string, string | number>) => string;

export type SignIn =
  | { state: 'signed_in'; how: string; account: string }
  | { state: 'signed_out' }
  | { state: 'expired' }
  | { state: 'keychain_locked' }
  | { state: 'cannot_tell' };

// The first Claude Code whose `auth login` takes a code pasted into its
// terminal, which signing in on a machine with no browser needs. It answers
// `auth status --json` too. An older one on the PATH is passed over.
export const cliMinimum = '2.1.126';

const keyVariables: Record<string, string> = { ANTHROPIC_API_KEY: 'API key', CLAUDE_CODE_OAUTH_TOKEN: 'Claude token', ANTHROPIC_AUTH_TOKEN: 'API token' };
export const clouds: Record<string, string> = { CLAUDE_CODE_USE_BEDROCK: 'Amazon Bedrock', CLAUDE_CODE_USE_VERTEX: 'Google Vertex AI', CLAUDE_CODE_USE_FOUNDRY: 'Microsoft Foundry' };
const cloudsByProvider: Record<string, string> = { bedrock: 'CLAUDE_CODE_USE_BEDROCK', vertex: 'CLAUDE_CODE_USE_VERTEX', foundry: 'CLAUDE_CODE_USE_FOUNDRY' };
export const plans: Record<string, string> = { pro: 'Pro', max: 'Max', team: 'Team', enterprise: 'Enterprise' };

const keptMilliseconds = 10 * 60 * 1000;
const keptUntoldMilliseconds = 60 * 1000;
const statusWithinMilliseconds = 15_000;
const macSecurity: Command = { command: '/usr/bin/security', args: [] };
// errSecInteractionNotAllowed: the keychain is locked and nothing may ask for
// its password, as on a Mac no one has logged in to since it started.
const interactionNotAllowed = 36;

// What the environment alone says. Only whether a key is set is read of it.
function fromEnvironment(machine: Machine): SignIn | null {
  for (const [name, account] of Object.entries(keyVariables)) if (machine.env[name]) return { state: 'signed_in', how: name, account };
  for (const [name, account] of Object.entries(clouds)) if (machine.env[name] && machine.env[name] !== '0') return { state: 'signed_in', how: name, account };
  return null;
}

// Of what `claude auth status --json` prints, only these are read: the
// person's email address and organisation are beside them.
function fromStatus(printed: string): { signIn: SignIn; expiresAt: number | null } | null {
  let status: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(printed);
    if (parsed === null || typeof parsed !== 'object') return null;
    status = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof status.loggedIn !== 'boolean') return null;
  if (!status.loggedIn) return { signIn: { state: 'signed_out' }, expiresAt: null };
  const cloud = cloudsByProvider[String(status.apiProvider)];
  if (cloud) return { signIn: { state: 'signed_in', how: cloud, account: clouds[cloud]! }, expiresAt: null };
  const how = String(status.authMethod);
  const plan = typeof status.subscriptionType === 'string' ? status.subscriptionType : '';
  const expiry = typeof status.loginExpiresAt === 'number' ? status.loginExpiresAt : Date.parse(String(status.loginExpiresAt));
  const account = plan !== '' ? `Claude ${plans[plan] ?? plan}` : how === 'api_key' || how === 'api_key_helper' ? 'Anthropic Console' : 'Claude';
  return { signIn: { state: 'signed_in', how, account }, expiresAt: Number.isFinite(expiry) ? expiry : null };
}

export class SignIns {
  private kept: { signIn: SignIn; until: number; stamp: number; cli: string } | null = null;
  private asking: Promise<SignIn> | null = null;
  private readonly judged = new Map<string, { stamp: number; usable: boolean }>();
  private readonly machine: Machine;
  private readonly security: Command;
  constructor(machine: Machine, security: Command = macSecurity) {
    this.machine = machine;
    this.security = security;
  }

  // The person's own Claude Code when it is new enough, else the one given,
  // which the adapter carries.
  async cli(carried: string | null): Promise<Command | null> {
    const found = await which(this.machine, 'claude');
    const own = found ? await nodeAware(this.machine, found) : null;
    if (found && own) {
      const stamp = await modifiedAt(own.args[0] ?? own.command);
      let known = this.judged.get(found);
      if (known?.stamp !== stamp) {
        const ran = await run(this.machine, own, ['--version'], { timeoutMilliseconds: statusWithinMilliseconds });
        known = { stamp, usable: ran.code === 0 && judgeVersion(ran.stdout, cliMinimum).usable };
        this.judged.set(found, known);
      }
      if (known.usable) return own;
    }
    return carried ? { command: carried, args: [] } : null;
  }

  // Asked of Claude Code itself, and kept, for each asking starts a process
  // and a Worker probes every few seconds. The credential file is only stat'd,
  // so that a login made in a terminal of the person's own shows at once.
  async state(cli: Command | null, recheck = false): Promise<SignIn> {
    const set = fromEnvironment(this.machine);
    if (set) return set;
    if (!cli) return { state: 'cannot_tell' };
    const stamp = await modifiedAt(join(this.machine.env.CLAUDE_CONFIG_DIR || join(homeOf(this.machine), '.claude'), '.credentials.json'));
    const name = [cli.command, ...cli.args].join(' ');
    if (!recheck && this.kept && this.kept.stamp === stamp && this.kept.cli === name && this.machine.now() < this.kept.until) return this.kept.signIn;
    if (this.asking && !recheck) return this.asking;
    const asking = this.ask(cli, stamp, name);
    this.asking = asking;
    try {
      return await asking;
    } finally {
      if (this.asking === asking) this.asking = null;
    }
  }

  private async ask(cli: Command, stamp: number, name: string): Promise<SignIn> {
    const ran = await run(this.machine, cli, ['auth', 'status', '--json'], { timeoutMilliseconds: statusWithinMilliseconds });
    const now = this.machine.now();
    const read = fromStatus(ran.stdout);
    let signIn: SignIn = read?.signIn ?? { state: 'cannot_tell' };
    let until = now + (read ? keptMilliseconds : keptUntoldMilliseconds);
    if (read && read.expiresAt !== null) {
      if (read.expiresAt <= now) signIn = { state: 'expired' };
      else until = Math.min(until, read.expiresAt);
    }
    if (signIn.state === 'signed_out' && this.machine.platform === 'darwin' && (await this.keychainLocked())) signIn = { state: 'keychain_locked' };
    this.kept = { signIn, until, stamp, cli: name };
    return signIn;
  }

  private async keychainLocked(): Promise<boolean> {
    const shown = await run(this.machine, this.security, ['show-keychain-info'], { timeoutMilliseconds: 5_000 });
    return shown.code === interactionNotAllowed || /User interaction is not allowed/i.test(shown.stderr);
  }
}

async function modifiedAt(path: string): Promise<number> {
  return (await stat(path).catch(() => null))?.mtimeMs ?? 0;
}

export function runtimeSignIn(signIn: SignIn, cli: Command | null, t: Translate): RuntimeSignIn {
  const way = (id: string, flag: string) => ({ id, label: t(`signin.${id}`), description: t(`signin.${id}_description`), command: cli!.command, args: [...cli!.args, 'auth', 'login', flag] });
  return {
    signedIn: signIn.state === 'signed_in' ? true : signIn.state === 'signed_out' || signIn.state === 'expired' ? false : null,
    ...(signIn.state === 'signed_in' ? { account: signIn.account } : {}),
    methods: cli ? [way('subscription', '--claudeai'), way('console', '--console')] : [],
  };
}
