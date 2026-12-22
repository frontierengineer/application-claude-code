import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { RuntimeImplementation, RuntimeQuotas } from '../../application';
import { createClaudeRuntime } from '../src/runtime.ts';
import { providerOf, quotasOfRun, quotasWithoutAsking } from '../src/quotas.ts';
import { quotasScript } from '../src/scripts.ts';
import { realMachine, run } from '../src/machine.ts';
import { harness, temporaryFolder } from './harness.ts';

const here = dirname(fileURLToPath(import.meta.url));
const english = (JSON.parse(readFileSync(join(here, '..', 'translations.json'), 'utf8')) as Record<string, Record<string, string>>).en ?? {};
const t = (token: string, values: Record<string, string | number> = {}): string => (english[token] ?? token).replace(/\{(\w+)\}/g, (whole, key: string) => (key in values ? String(values[key]) : whole));
const ran = (answer: unknown) => ({ code: 0, stdout: JSON.stringify(answer), stderr: '', error: null });
const usage = (rateLimits: unknown, rest: Record<string, unknown> = {}) => ran({ usage: { subscription_type: 'max', rate_limits_available: true, rate_limits: rateLimits, ...rest } });
const reset = '2026-11-21T09:00:00.000Z';

test('a plan with a five-hour and a weekly window, and a window for each model it scopes, is read with its plan and each window\'s share and reset; the Opus and Sonnet windows give way to the models it scopes', () => {
  assert.deepEqual(quotasOfRun(usage({
    five_hour: { utilization: 34, resets_at: '2026-11-17T14:10:00.000Z' },
    seven_day: { utilization: 61, resets_at: reset },
    seven_day_opus: { utilization: 93, resets_at: reset },
    model_scoped: [{ display_name: 'Opus', utilization: 70, resets_at: reset }, { display_name: 'Sonnet 5.5', utilization: 12.5, resets_at: null }],
  }), t), { accounts: [{
    provider: 'Anthropic', plan: 'Max', status: 'read', windows: [
      { id: 'five_hour', label: '5-hour session', usedPercent: 34, resetsAt: Date.parse('2026-11-17T14:10:00.000Z') },
      { id: 'seven_day', label: 'Week', usedPercent: 61, resetsAt: Date.parse(reset) },
      { id: 'model_scoped:Opus', label: 'Week, Opus', usedPercent: 70, resetsAt: Date.parse(reset) },
      { id: 'model_scoped:Sonnet 5.5', label: 'Week, Sonnet 5.5', usedPercent: 12.5 },
    ],
  }] });
});

test('with no model scoped the Opus and Sonnet windows show; a window Frontier does not know is named from its key, a member under a code name is passed over, one with no share is left out, and extra usage is said', () => {
  const read = quotasOfRun(usage({
    five_hour: { utilization: null, resets_at: null },
    seven_day_opus: { utilization: 93, resets_at: reset },
    seven_day_sonnet: { utilization: 5, resets_at: 'not a time' },
    seven_day_oauth_apps: { utilization: 1, resets_at: reset },
    seven_day_new: { utilization: 40, resets_at: reset },
    iguana_necktie: { utilization: 50, resets_at: reset },
    limits: [{ kind: 'weekly', percent: 61 }],
    extra_usage: { is_enabled: true, monthly_limit: 100, used_credits: 25, utilization: 25, currency: 'USD' },
  }, { subscription_type: 'pro' }), t);
  assert.deepEqual(read, { accounts: [{
    provider: 'Anthropic', plan: 'Pro', status: 'read', extra: 'Extra usage 25% of the monthly limit', windows: [
      { id: 'seven_day_oauth_apps', label: 'Week, other apps', usedPercent: 1, resetsAt: Date.parse(reset) },
      { id: 'seven_day_opus', label: 'Week, Opus', usedPercent: 93, resetsAt: Date.parse(reset) },
      { id: 'seven_day_sonnet', label: 'Week, Sonnet', usedPercent: 5 },
      { id: 'seven_day_new', label: 'Seven day new', usedPercent: 40, resetsAt: Date.parse(reset) },
    ],
  }] });
});

test('an account with no plan limits is billed per token, limits that are missing or name no window are unavailable, and a plan Frontier does not know is shown as written', () => {
  assert.deepEqual(quotasOfRun(ran({ usage: { subscription_type: null, rate_limits_available: false, rate_limits: null } }), t), { accounts: [{ provider: 'Anthropic', status: 'metered', windows: [], reason: 'Billed per token; no quota' }] });
  assert.deepEqual(quotasOfRun(usage(null), t), { accounts: [{ provider: 'Anthropic', plan: 'Max', status: 'unavailable', windows: [], reason: "Claude Code could not read its plan's limits" }] });
  assert.deepEqual(quotasOfRun(usage({ five_hour: null, extra_usage: { is_enabled: false, utilization: 3 } }, { subscription_type: 'enterprise_plus' }), t), {
    accounts: [{ provider: 'Anthropic', plan: 'enterprise_plus', status: 'unavailable', windows: [], reason: 'Claude Code reported no limit this Runtime reads' }],
  });
});

test('an error from the script, a run that did not finish and output that is not JSON are each unavailable, in their own words', () => {
  const untold = (reason: string): RuntimeQuotas => ({ accounts: [{ provider: 'Anthropic', status: 'unavailable', windows: [], reason: `Claude Code could not tell its quotas: ${reason}` }] });
  assert.deepEqual(quotasOfRun(ran({ error: 'This Claude Code does not tell its quotas.' }), t), untold('This Claude Code does not tell its quotas.'));
  assert.deepEqual(quotasOfRun({ code: null, stdout: '', stderr: '', error: 'it did not finish within 30 s' }, t), untold('it did not finish within 30 s'));
  assert.deepEqual(quotasOfRun({ code: 1, stdout: 'Segmentation fault', stderr: 'node: bad things\n', error: null }, t), untold('node: bad things'));
});

test('a cloud provider, an API key, an API key helper and a key kept from an old sign-in are billed per token, without asking Claude Code; signed out there is no account, and an expired sign-in or a locked keychain says what to do', () => {
  const unasked = (how: string) => quotasWithoutAsking({ state: 'signed_in', how, account: '' }, t);
  assert.deepEqual(unasked('CLAUDE_CODE_USE_BEDROCK'), { accounts: [{ provider: 'Amazon Bedrock', status: 'metered', windows: [], reason: 'Billed by Amazon Bedrock; no quota' }] });
  assert.deepEqual(unasked('CLAUDE_CODE_USE_VERTEX'), { accounts: [{ provider: 'Google Vertex AI', status: 'metered', windows: [], reason: 'Billed by Google Vertex AI; no quota' }] });
  assert.deepEqual(unasked('CLAUDE_CODE_USE_FOUNDRY'), { accounts: [{ provider: 'Microsoft Foundry', status: 'metered', windows: [], reason: 'Billed by Microsoft Foundry; no quota' }] });
  for (const how of ['ANTHROPIC_API_KEY', 'api_key_helper', 'api_key']) {
    assert.deepEqual(unasked(how), { accounts: [{ provider: 'Anthropic', status: 'metered', windows: [], reason: 'Billed per token through the Anthropic Console; no quota' }] });
  }
  for (const how of ['claude.ai', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN']) assert.equal(unasked(how), null, `${how} is asked of Claude Code`);
  assert.deepEqual(quotasWithoutAsking({ state: 'signed_out' }, t), { accounts: [] });
  assert.deepEqual(quotasWithoutAsking({ state: 'expired' }, t), { accounts: [{ provider: 'Anthropic', status: 'expired', windows: [], reason: 'Sign in again from the Models view' }] });
  assert.deepEqual(quotasWithoutAsking({ state: 'keychain_locked' }, t), {
    accounts: [{ provider: 'Anthropic', status: 'unavailable', windows: [], reason: 'The macOS keychain on this worker is locked, so Claude Code cannot read its sign-in' }],
  });
});

const signedIn = (h: ReturnType<typeof harness>): void => {
  writeFileSync(join(h.home, 'claude-status.json'), JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max' }));
};
const quotasOf = async (runtime: RuntimeImplementation): Promise<unknown> => {
  assert.equal(typeof runtime.quotas, 'function', 'the runtime has a quotas hook');
  return runtime.quotas?.();
};
const asked = (log: string): { asked: unknown; persistSession: unknown }[] => {
  try {
    return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as { asked: unknown; persistSession: unknown });
  } catch {
    return [];
  }
};

test('signed in to a Claude subscription, the runtime asks Claude Code itself, through the SDK it installed, skipping its scan of the local transcripts and keeping no session', async () => {
  const h = harness();
  const runtime = createClaudeRuntime(h.context, h.machine);
  signedIn(h);
  assert.equal(await runtime.install(), undefined);
  const log = join(h.base, 'usage.jsonl');
  h.machine.env.FAKE_SDK_USAGE_LOG = log;
  assert.deepEqual(await quotasOf(runtime), { accounts: [{
    provider: 'Anthropic', plan: 'Max', status: 'read', extra: 'Extra usage 25% of the monthly limit', windows: [
      { id: 'five_hour', label: '5-hour session', usedPercent: 34, resetsAt: Date.parse('2026-11-17T14:10:00.000Z') },
      { id: 'seven_day', label: 'Week', usedPercent: 61, resetsAt: Date.parse(reset) },
      { id: 'seven_day_opus', label: 'Week, Opus', usedPercent: 93, resetsAt: Date.parse(reset) },
    ],
  }] });
  assert.deepEqual(asked(log).map((call) => [call.asked, call.persistSession]), [[{ skipBehaviors: true }, false]]);
  h.machine.env.FAKE_SDK_USAGE_ERROR = 'the sign-in could not be refreshed';
  assert.deepEqual(await quotasOf(runtime), { accounts: [{ provider: 'Anthropic', status: 'unavailable', windows: [], reason: 'Claude Code could not tell its quotas: the sign-in could not be refreshed' }] });
});

test('on a cloud provider or with an API key the runtime answers billed per token and never starts Claude Code; signed out it answers no account; without Claude Code installed it is unavailable', async () => {
  const missing = harness();
  assert.deepEqual(await quotasOf(createClaudeRuntime(missing.context, missing.machine)), { ok: false, unavailable: true, message: 'Claude Code is not installed on this worker yet.' });
  const h = harness();
  const runtime = createClaudeRuntime(h.context, h.machine);
  assert.equal(await runtime.install(), undefined);
  const log = join(h.base, 'usage.jsonl');
  h.machine.env.FAKE_SDK_USAGE_LOG = log;
  assert.deepEqual(await quotasOf(runtime), { accounts: [] });
  h.machine.env.CLAUDE_CODE_USE_BEDROCK = '1';
  assert.deepEqual(await quotasOf(runtime), { accounts: [{ provider: 'Amazon Bedrock', status: 'metered', windows: [], reason: 'Billed by Amazon Bedrock; no quota' }] });
  delete h.machine.env.CLAUDE_CODE_USE_BEDROCK;
  h.machine.env.ANTHROPIC_API_KEY = 'sk-test';
  assert.deepEqual(await quotasOf(runtime), { accounts: [{ provider: 'Anthropic', status: 'metered', windows: [], reason: 'Billed per token through the Anthropic Console; no quota' }] });
  assert.deepEqual(asked(log), [], 'Claude Code was never started to tell its quotas');
});

test('the quotas script prints the plan and its limits alone, never the session\'s totals or what it was spent on, and an SDK without the usage call is said', async () => {
  const folder = temporaryFolder('claude-quotas-script-');
  const script = join(folder, 'claude-quotas.mjs');
  writeFileSync(script, quotasScript);
  const sdk = pathToFileURL(join(here, 'fixtures', 'fake-sdk.mjs')).href;
  const log = join(folder, 'usage.jsonl');
  const machine = { ...realMachine, env: { ...process.env, FAKE_SDK_USAGE_LOG: log } };
  const printed = await run(machine, { command: process.execPath, args: [script] }, [sdk, folder], { cwd: folder, timeoutMilliseconds: 30_000 });
  const answer = JSON.parse(printed.stdout) as { usage: Record<string, unknown> };
  assert.deepEqual(Object.keys(answer), ['usage']);
  assert.deepEqual(Object.keys(answer.usage).sort(), ['rate_limits', 'rate_limits_available', 'subscription_type']);
  assert.equal(printed.stdout.includes('total_cost_usd') || printed.stdout.includes('behaviors') || printed.stdout.includes('model_usage'), false);
  assert.deepEqual(asked(log).map((call) => [call.asked, call.persistSession]), [[{ skipBehaviors: true }, false]]);
  const bare = join(folder, 'bare-sdk.mjs');
  writeFileSync(bare, 'export function query() { return { close() {} }; }\n');
  const without = await run(machine, { command: process.execPath, args: [script] }, [pathToFileURL(bare).href, folder], { cwd: folder, timeoutMilliseconds: 30_000 });
  assert.deepEqual(JSON.parse(without.stdout), { error: 'This Claude Code does not tell its quotas.' });
});

test('models are named by whose account runs them, as the quotas are, and by nobody where that cannot be told', () => {
  assert.equal(providerOf({ state: 'signed_in', how: 'CLAUDE_CODE_USE_BEDROCK', account: 'Amazon Bedrock' }), 'Amazon Bedrock');
  assert.equal(providerOf({ state: 'signed_in', how: 'claude.ai', account: 'Claude Max' }), 'Anthropic');
  assert.equal(providerOf({ state: 'signed_out' }), 'Anthropic');
  assert.equal(providerOf({ state: 'cannot_tell' }), null);
});
