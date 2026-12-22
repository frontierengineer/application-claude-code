import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Failure, LaunchedAgent, RuntimeImplementation, RuntimeLaunchInput, RuntimeProbe } from '../../application';
import { adapterVersion, createClaudeRuntime } from '../src/runtime.ts';
import { SignIns } from '../src/signin.ts';
import { eventually, harness, request } from './harness.ts';

function runtimeOf(h: ReturnType<typeof harness>): RuntimeImplementation {
  return createClaudeRuntime(h.context, h.machine);
}

function probeOf(answer: unknown): RuntimeProbe {
  assert.ok(answer && typeof answer === 'object' && 'ready' in answer, `expected a probe, got ${JSON.stringify(answer)}`);
  return answer as RuntimeProbe;
}

function failureOf(answer: unknown): Failure {
  assert.ok(answer && typeof answer === 'object' && 'ok' in answer && answer.ok === false, `expected a failure, got ${JSON.stringify(answer)}`);
  return answer as Failure;
}

const launchInput = (directory: string, extra: Partial<RuntimeLaunchInput> = {}): RuntimeLaunchInput => ({
  directory,
  options: {},
  model: null,
  agentDefinition: '',
  environment: { FROM_WORKER: 'yes' },
  ...extra,
});

test('a worker without Claude Code reports it missing, and install puts the pinned adapter in the private directory', async () => {
  const h = harness();
  const runtime = runtimeOf(h);
  const missing = probeOf(await runtime.probe());
  assert.equal(missing.ready, false);
  assert.equal(missing.missing, true);
  assert.equal(missing.reason, 'Claude Code is not installed on this worker yet. It is installed automatically.');
  h.machine.env.FAKE_NPM_LOG = join(h.base, 'npm.json');
  assert.equal(await runtime.install(), undefined);
  const args = JSON.parse(readFileSync(join(h.base, 'npm.json'), 'utf8')) as string[];
  assert.deepEqual(args.slice(0, 3), ['install', '--prefix', join(h.base, 'private', 'agent')]);
  assert.equal(args[args.length - 1], `@agentclientprotocol/claude-agent-acp@${adapterVersion}`);
  const signedOut = probeOf(await runtime.probe());
  assert.equal(signedOut.ready, false);
  assert.equal(signedOut.missing, undefined);
  const cli = join(h.base, 'private', 'agent', 'node_modules', '@anthropic-ai', 'claude-agent-sdk-linux-x64', 'claude');
  assert.equal(signedOut.reason, 'Not signed in on this Worker.');
  assert.deepEqual(signedOut.signIn, {
    signedIn: false,
    methods: [
      { id: 'subscription', label: 'Claude subscription', description: 'Pro, Max, Team or Enterprise, signed in at claude.ai', command: cli, args: ['auth', 'login', '--claudeai'] },
      { id: 'console', label: 'Anthropic Console', description: 'Billed per token', command: cli, args: ['auth', 'login', '--console'] },
    ],
  });
});

test('a signed-in worker is ready and reports the models Claude Code lists, grouped by family with their effort levels', async () => {
  const h = harness();
  h.machine.env.ANTHROPIC_API_KEY = 'sk-test';
  const runtime = runtimeOf(h);
  assert.equal(await runtime.install(), undefined);
  const probe = await eventually(async () => probeOf(await runtime.probe()), (answer) => (answer.models?.length ?? 0) > 0);
  assert.equal(probe.ready, true);
  assert.equal(probe.reason, undefined);
  assert.deepEqual(probe.models?.map((model) => model.label), ['Claude Opus', 'Claude Sonnet', 'Claude Haiku']);
  assert.deepEqual(probe.models?.map((model) => model.provider), ['Anthropic', 'Anthropic', 'Anthropic'], 'each model names who serves it, as its quotas do');
  delete h.machine.env.ANTHROPIC_API_KEY;
  h.machine.env.CLAUDE_CODE_USE_BEDROCK = '1';
  assert.deepEqual(probeOf(await runtime.probe({ recheck: true })).models?.map((model) => model.provider), ['Amazon Bedrock', 'Amazon Bedrock', 'Amazon Bedrock'], 'and the cloud Claude Code is set to use');
  delete h.machine.env.CLAUDE_CODE_USE_BEDROCK;
  h.machine.env.ANTHROPIC_API_KEY = 'sk-test';
  const opus = probe.models?.[0];
  assert.deepEqual(opus?.versions.map((version) => version.id), ['opus', 'claude-opus-5-5[1m]']);
  assert.equal(opus?.versions[1]?.contextWindow, 1_000_000);
  assert.deepEqual(opus?.versions[0]?.settings, [{
    type: 'select',
    key: 'effort',
    label: 'Effort',
    description: 'How hard Claude thinks before it answers.',
    choices: [
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
      { value: 'xhigh', label: 'Extra high' },
      { value: 'max', label: 'Max' },
    ],
  }]);
  assert.equal(probe.models?.[1]?.versions[0]?.settings, undefined);
  const writtenCache = async (): Promise<{ version: string } | null> => {
    try {
      return JSON.parse(readFileSync(join(h.base, 'private', 'models.json'), 'utf8')) as { version: string };
    } catch {
      return null;
    }
  };
  const cached = await eventually(writtenCache, (written) => written !== null);
  assert.equal(cached?.version, adapterVersion);
  const reloaded = createClaudeRuntime(h.context, h.machine);
  assert.equal(probeOf(await reloaded.probe()).models?.length, 3);
});

test('an install that cannot reach the registry says so, waits before it is tried again, then is tried again', async () => {
  const h = harness();
  h.machine.env.FAKE_NPM_FAIL = 'network';
  const runtime = runtimeOf(h);
  const failed = failureOf(await runtime.install());
  assert.equal(failed.retriable, true);
  assert.equal(failed.message, "Installing Claude Code did not finish: this worker can't reach registry.npmjs.org (ENOTFOUND), so npm cannot download Claude Code; npm reads HTTPS_PROXY and its own `proxy` setting.");
  const waiting = probeOf(await runtime.probe());
  assert.equal(waiting.missing, undefined);
  assert.equal(probeOf(await runtime.probe({ recheck: false })).missing, true, 'a Frontier that times the tries itself is told it is still missing');
  assert.match(waiting.reason ?? '', /did not finish: this worker can't reach registry\.npmjs\.org .*It is tried again in 1 min\.$/);
  h.advance(61_000);
  assert.equal(probeOf(await runtime.probe()).missing, true);
  assert.equal(failureOf(await runtime.install()).retriable, true);
  assert.match(probeOf(await runtime.probe()).reason ?? '', /tried again in 4 min/);
  delete h.machine.env.FAKE_NPM_FAIL;
  h.advance(5 * 60_000);
  assert.equal(await runtime.install(), undefined);
});

test("a registry of the person's own that is unreachable is named, a firewall's certificate is said, and any other failure keeps npm's words", async () => {
  const h = harness();
  const runtime = runtimeOf(h);
  h.machine.env.FAKE_NPM_FAIL = 'mirror';
  assert.match(failureOf(await runtime.install()).message, /^Installing Claude Code did not finish: this worker can't reach npm\.example\.internal \(ETIMEDOUT\)/);
  h.advance(2 * 60 * 60_000);
  h.machine.env.FAKE_NPM_FAIL = 'certificate';
  assert.equal(failureOf(await runtime.install()).message, 'Installing Claude Code did not finish: this worker reaches registry.npmjs.org only through a certificate npm does not trust (SELF_SIGNED_CERT_IN_CHAIN), as a firewall that inspects traffic presents; `npm config set cafile <file>` on the worker gives npm that certificate.');
  h.advance(2 * 60 * 60_000);
  h.machine.env.FAKE_NPM_FAIL = 'missing';
  assert.equal(failureOf(await runtime.install()).message, 'Installing Claude Code did not finish: npm error code E404 npm error 404 Not Found - GET https://registry.npmjs.org/@agentclientprotocol%2fclaude-agent-acp - Not found.');
});

test("the npm beside the worker's Node is used before the PATH's, and the PATH's when there is none beside it", async () => {
  const h = harness();
  const runtime = runtimeOf(h);
  assert.equal(await runtime.install(), undefined);
  const elsewhere = harness();
  rmSync(join(dirname(elsewhere.machine.execPath), 'npm'));
  const fallback = runtimeOf(elsewhere);
  assert.match(failureOf(await fallback.install()).message, /the PATH's npm was run/);
});

test('without npm the install says so', async () => {
  const h = harness();
  h.machine.env.PATH = '/nonexistent';
  const runtime = createClaudeRuntime(h.context, { ...h.machine, execPath: join(h.base, 'no-node', 'node') });
  assert.equal(failureOf(await runtime.install()).message, 'Installing Claude Code did not finish: npm is not on this worker.');
});

const saidBy = (h: ReturnType<typeof harness>, status: Record<string, unknown> | string): void => {
  writeFileSync(join(h.home, 'claude-status.json'), typeof status === 'string' ? status : JSON.stringify(status));
};
const askedOf = (h: ReturnType<typeof harness>): number => {
  try {
    return readFileSync(join(h.home, 'asked-claude.log'), 'utf8').trim().split('\n').length;
  } catch {
    return 0;
  }
};
const max = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'person@example.com', orgName: 'Person', subscriptionType: 'max' };

test('the sign-in is asked of Claude Code, kept, and asked again on recheck, once its credential file changes, once the login expires and after ten minutes', async () => {
  const h = harness();
  const runtime = runtimeOf(h);
  await runtime.install();
  const probe = async (recheck = false) => probeOf(await runtime.probe({ recheck }));
  assert.equal((await probe()).signIn?.signedIn, false);
  const first = askedOf(h);
  saidBy(h, max);
  assert.equal((await probe()).ready, false, 'the answer is kept');
  assert.equal(askedOf(h), first);
  const signedIn = await probe(true);
  assert.equal(signedIn.ready, true);
  assert.deepEqual([signedIn.signIn?.signedIn, signedIn.signIn?.account], [true, 'Claude Max']);
  assert.equal(JSON.stringify(signedIn).includes('erson'), false, 'neither the email address nor the organisation is reported');
  assert.equal(askedOf(h), first + 1);

  mkdirSync(join(h.home, '.claude'));
  const credential = join(h.home, '.claude', '.credentials.json');
  writeFileSync(credential, '');
  saidBy(h, { ...max, subscriptionType: 'pro', loginExpiresAt: h.machine.now() + 120_000 });
  assert.equal((await probe()).signIn?.account, 'Claude Pro');
  utimesSync(credential, 1, 1);
  await probe();
  assert.equal(askedOf(h), first + 3);
  h.advance(121_000);
  const expired = await probe();
  assert.deepEqual([expired.ready, expired.signIn?.signedIn, expired.reason], [false, false, 'The Claude Code sign-in on this Worker has expired.']);
  h.advance(9 * 60_000);
  await probe();
  assert.equal(askedOf(h), first + 4);
  h.advance(61_000);
  saidBy(h, { loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty' });
  assert.equal((await probe()).signIn?.account, 'Anthropic Console');
});

test('the credential file is never opened, a cloud provider and a key set in the environment are named, and an answer that cannot be read is told as neither', { timeout: 60_000 }, async () => {
  const h = harness();
  const runtime = runtimeOf(h);
  await runtime.install();
  mkdirSync(join(h.home, '.claude'));
  execFileSync('mkfifo', [join(h.home, '.claude', '.credentials.json')]);
  const signIn = async () => { const { ready, signIn: told } = probeOf(await runtime.probe({ recheck: true })); return [ready, told?.signedIn, told?.account]; };
  assert.deepEqual(await signIn(), [false, false, undefined]);
  saidBy(h, { loggedIn: true, authMethod: 'third_party', apiProvider: 'bedrock' });
  assert.deepEqual(await signIn(), [true, true, 'Amazon Bedrock']);
  saidBy(h, 'error: unknown command');
  assert.deepEqual(await signIn(), [true, null, undefined]);
  h.machine.env.ANTHROPIC_API_KEY = 'sk-test';
  const asked = askedOf(h);
  assert.deepEqual(await signIn(), [true, true, 'API key']);
  assert.equal(askedOf(h), asked, 'a key in the environment is not asked about');
});

test("the person's own claude signs in when it takes a pasted code, and an older one is passed over for the adapter's", async () => {
  for (const [version, own] of [['2.1.126', true], ['2.1.125', false]] as const) {
    const h = harness();
    const runtime = runtimeOf(h);
    await runtime.install();
    h.machine.env.FAKE_CLAUDE_VERSION = version;
    const path = join(h.fakeBin, 'claude');
    writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${new URL('./fixtures/fake-claude.mjs', import.meta.url).pathname}" "$@"\n`);
    chmodSync(path, 0o755);
    const way = probeOf(await runtime.probe({ recheck: false })).signIn?.methods[0];
    assert.equal(way?.command === path, own, `${version}: ${way?.command}`);
  }
});

function adapterOnPath(h: ReturnType<typeof harness>, version: string): string {
  const own = join(h.base, 'global', 'lib', 'node_modules', '@agentclientprotocol', 'claude-agent-acp');
  mkdirSync(join(own, 'dist'), { recursive: true });
  writeFileSync(join(own, 'package.json'), JSON.stringify({ version, type: 'module' }));
  writeFileSync(join(own, 'dist', 'index.js'), readFileSync(new URL('./fixtures/fake-adapter.mjs', import.meta.url)));
  chmodSync(join(own, 'dist', 'index.js'), 0o755);
  symlinkSync(join(own, 'dist', 'index.js'), join(h.fakeBin, 'claude-agent-acp'));
  return own;
}

test('an adapter on the PATH at the minimum version or later is used, said in the log, and nothing is installed', async () => {
  const h = harness();
  h.machine.env.ANTHROPIC_API_KEY = 'sk-test';
  const own = adapterOnPath(h, '0.109.2');
  const runtime = runtimeOf(h);
  const probe = probeOf(await runtime.probe());
  assert.equal(probe.ready, true);
  assert.equal(probe.missing, undefined);
  await runtime.probe();
  assert.deepEqual(h.logs.filter(({ level }) => level === 'info').map(({ message }) => message), [`Claude Code runs claude-agent-acp 0.109.2 from the PATH, at ${join(own, 'dist', 'index.js')}.`]);
  const launched = (await runtime.launch(launchInput(h.home))) as LaunchedAgent;
  const [, created] = await request(launched, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } },
    { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: h.home, mcpServers: [] } },
  ]);
  assert.equal((created?.result as { sessionId: string }).sessionId, 'session-1');
  const launch = JSON.parse(h.spawned[0]?.environment?.FRONTIER_CLAUDE_LAUNCH ?? '{}') as { command: string; args: string[] };
  assert.deepEqual(launch.args, [join(own, 'dist', 'index.js')]);
  await launched.stop();
});

test('an adapter on the PATH older than the minimum, or of another major version, is passed over for the pinned one, and the log says which runs and why', async () => {
  for (const [version, why] of [['0.90.0', 'older than 0.108.0'], ['1.0.0', 'a major version after 0.108.0']] as const) {
    const h = harness();
    h.machine.env.ANTHROPIC_API_KEY = 'sk-test';
    const own = adapterOnPath(h, version);
    const runtime = runtimeOf(h);
    const missing = probeOf(await runtime.probe());
    assert.equal(missing.missing, true);
    assert.equal(await runtime.install(), undefined);
    assert.equal(probeOf(await runtime.probe()).ready, true);
    await runtime.probe();
    const said = h.logs.filter(({ message }) => message.includes('claude-agent-acp')).map(({ message }) => message);
    assert.equal(said.length, 2, said.join('\n'));
    assert.match(said[0] ?? '', new RegExp(`^The claude-agent-acp on the PATH at ${join(own, 'dist', 'index.js')} is ${version.replaceAll('.', '\\.')}, ${why}`));
    assert.match(said[1] ?? '', new RegExp(`^Claude Code runs claude-agent-acp ${adapterVersion.replaceAll('.', '\\.')}, installed by Frontier\\. The claude-agent-acp on the PATH`));
    const launched = (await runtime.launch(launchInput(h.home))) as LaunchedAgent;
    const launch = JSON.parse(h.spawned[0]?.environment?.FRONTIER_CLAUDE_LAUNCH ?? '{}') as { args: string[] };
    assert.equal(launch.args[0], join(h.base, 'private', 'agent', 'node_modules', '@agentclientprotocol', 'claude-agent-acp', 'dist', 'index.js'));
    await launched.stop();
  }
});

test('launch starts the adapter through the launcher, applying the agent definition, model and effort at session start', async () => {
  const h = harness();
  h.machine.env.ANTHROPIC_API_KEY = 'sk-test';
  const runtime = runtimeOf(h);
  await runtime.install();
  const directory = join(h.base, 'session');
  mkdirSync(directory);
  const definition = [
    '---',
    'name: Code Reviewer',
    'description: Reviews changes before they merge',
    'tools: Read, Grep, Glob',
    'model: sonnet',
    '---',
    '',
    'You review code. Point out bugs first.',
  ].join('\n');
  const launched = await runtime.launch(launchInput(directory, { agentDefinition: definition, model: { modelId: 'opus', settings: { effort: 'high' } } }));
  assert.ok(launched && 'stream' in launched);
  const options = h.spawned[0]!;
  assert.equal(options.command, h.machine.execPath);
  assert.deepEqual(options.args, [join(h.base, 'private', 'bin', 'claude-launch.mjs')]);
  assert.equal(options.cwd, directory);
  assert.equal(options.environment?.ANTHROPIC_MODEL, 'opus');
  assert.equal(options.environment?.FROM_WORKER, 'yes');
  const [initialized, created, other] = await request(launched, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } },
    { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: directory, mcpServers: [], _meta: { worker: { kept: true } } } },
    { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'session-1', prompt: [{ type: 'text', text: 'hi' }] } },
  ]);
  assert.equal((initialized?.result as { protocolVersion: number }).protocolVersion, 1);
  const meta = (created?.result as { _meta: Record<string, unknown> })._meta;
  assert.deepEqual(meta.received, {
    worker: { kept: true },
    claudeCode: {
      options: {
        agent: 'code-reviewer',
        agents: {
          'code-reviewer': {
            description: 'Reviews changes before they merge',
            prompt: 'You review code. Point out bugs first.',
            tools: ['Read', 'Grep', 'Glob'],
            model: 'sonnet',
          },
        },
        effort: 'high',
      },
    },
  });
  assert.equal(meta.model, 'opus');
  assert.equal(meta.protocol, 'v1');
  assert.equal(meta.leaked, null);
  assert.equal(meta.cwd, directory);
  assert.equal(meta.fromWorker, 'yes');
  assert.deepEqual((other?.result as { echo: unknown }).echo, { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'session-1', prompt: [{ type: 'text', text: 'hi' }] } });
  await launched.stop();
});

test('an empty agent definition adds nothing, and a definition without instructions only limits tools', async () => {
  const h = harness();
  h.machine.env.ANTHROPIC_API_KEY = 'sk-test';
  const runtime = runtimeOf(h);
  await runtime.install();
  const plain = (await runtime.launch(launchInput(h.home))) as LaunchedAgent;
  const [, plainSession] = await request(plain, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } },
    { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: h.home, mcpServers: [] } },
  ]);
  assert.equal((plainSession?.result as { _meta: { received: unknown; model: unknown } })._meta.received, null);
  assert.equal((plainSession?.result as { _meta: { model: unknown } })._meta.model, null);
  await plain.stop();
  const limited = (await runtime.launch(launchInput(h.home, { agentDefinition: '---\ndisallowedTools:\n  - Bash\n  - WebFetch\n---\n' }))) as LaunchedAgent;
  const [, limitedSession] = await request(limited, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } },
    { jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: 'old', cwd: h.home, mcpServers: [] } },
  ]);
  assert.deepEqual((limitedSession?.result as { echo: { params: { _meta: unknown } } }).echo.params._meta, { claudeCode: { options: { disallowedTools: ['Bash', 'WebFetch'] } } });
  await limited.stop();
});

test('launch is refused with the reason while Claude Code is missing or signed out', async () => {
  const h = harness();
  const runtime = runtimeOf(h);
  assert.equal(failureOf(await runtime.launch(launchInput(h.home))).message, 'Claude Code is not installed on this worker yet. It is installed automatically, then the session starts.');
  await runtime.install();
  const refused = failureOf(await runtime.launch(launchInput(h.home)));
  assert.match(refused.message, /^Not signed in on this Worker\./);
  assert.equal(refused.retriable, true);
  assert.equal(h.spawned.length, 0);
});

function fakeSecurity(h: ReturnType<typeof harness>, script: string): { command: string; args: string[] } {
  const path = join(h.base, 'security');
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return { command: path, args: [] };
}

test('on a Mac a locked keychain is told apart from a signed-out one, and its reason says how to unlock it', async () => {
  const h = harness();
  const mac = { ...h.machine, platform: 'darwin' as const };
  const path = join(h.fakeBin, 'claude');
  writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${new URL('./fixtures/fake-claude.mjs', import.meta.url).pathname}" "$@"\n`);
  chmodSync(path, 0o755);
  const cli = { command: path, args: [] };
  const state = (script: string) => new SignIns(mac, fakeSecurity(h, script)).state(cli);
  const locked = 'echo "security: SecKeychainCopySettings: User interaction is not allowed." >&2; exit 36';
  assert.deepEqual(await state(locked), { state: 'keychain_locked' });
  assert.deepEqual(await state('exit 0'), { state: 'signed_out' });
  saidBy(h, max);
  assert.deepEqual(await state(locked), { state: 'signed_in', how: 'claude.ai', account: 'Claude Max' });
  mac.env = { ...mac.env, ANTHROPIC_API_KEY: 'sk-test' };
  assert.deepEqual(await state(locked), { state: 'signed_in', how: 'ANTHROPIC_API_KEY', account: 'API key' });
  const translations = JSON.parse(readFileSync(new URL('../translations.json', import.meta.url), 'utf8')) as { en: Record<string, string> };
  assert.match(translations.en['probe.keychain_locked'] ?? '', /security unlock-keychain ~\/Library\/Keychains\/login\.keychain-db/);
});
