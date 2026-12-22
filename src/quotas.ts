import type { RuntimeQuotaAccount, RuntimeQuotas, RuntimeQuotaWindow } from '../../application';
import type { Ran } from './machine.ts';
import { type SignIn, clouds, plans } from './signin.ts';

type Translate = (token: string, values?: Record<string, string | number>) => string;
type Fields = Record<string, unknown>;

const anthropic = 'Anthropic';
const consoleKeys = new Set(['ANTHROPIC_API_KEY', 'api_key', 'api_key_helper']);
// Read apart, in the order Claude Code's own /usage shows them; any other
// member named as a window, with a share used, is shown after these, named
// from its key. Claude Code also answers members under code names, such as
// iguana_necktie, which are not windows and are passed over.
const known = new Set(['five_hour', 'seven_day', 'seven_day_oauth_apps', 'seven_day_opus', 'seven_day_sonnet', 'model_scoped', 'extra_usage']);
const windowKey = /^(five_hour|seven_day)_[a-z_]+$/;

const fields = (value: unknown): Fields | null => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : null);
const share = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

const one = (account: RuntimeQuotaAccount): RuntimeQuotas => ({ accounts: [account] });
const metered = (provider: string, reason: string): RuntimeQuotas => one({ provider, status: 'metered', windows: [], reason });
const unavailable = (reason: string, plan?: string): RuntimeQuotas => one({ provider: anthropic, ...(plan ? { plan } : {}), status: 'unavailable', windows: [], reason });

// Whose account runs a Turn, in the words its quotas are named by; null where
// the sign-in cannot be told.
export function providerOf(signIn: SignIn): string | null {
  if (signIn.state === 'cannot_tell') return null;
  return (signIn.state === 'signed_in' ? clouds[signIn.how] : undefined) ?? anthropic;
}

// The quotas a sign-in answers by itself, so that Claude Code is not started
// to tell them; null where only Claude Code can tell them.
export function quotasWithoutAsking(signIn: SignIn, t: Translate): RuntimeQuotas | null {
  if (signIn.state === 'signed_out') return { accounts: [] };
  if (signIn.state === 'expired') return one({ provider: anthropic, status: 'expired', windows: [], reason: t('quotas.expired') });
  if (signIn.state === 'keychain_locked') return unavailable(t('quotas.keychain_locked'));
  if (signIn.state === 'cannot_tell') return null;
  const cloud = clouds[signIn.how];
  if (cloud) return metered(cloud, t('quotas.metered_cloud', { provider: cloud }));
  if (consoleKeys.has(signIn.how)) return metered(anthropic, t('quotas.metered_console'));
  return null;
}

function windowOf(id: string, label: string, given: unknown): RuntimeQuotaWindow | null {
  const window = fields(given);
  const usedPercent = share(window?.utilization);
  if (!window || usedPercent === null) return null;
  const resetsAt = typeof window.resets_at === 'string' ? Date.parse(window.resets_at) : Number.NaN;
  return Number.isFinite(resetsAt) ? { id, label, usedPercent, resetsAt } : { id, label, usedPercent };
}

const wordsOf = (key: string): string => {
  const words = key.split('_').filter(Boolean).join(' ');
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
};

function windowsOf(limits: Fields, t: Translate): RuntimeQuotaWindow[] {
  const scoped = Array.isArray(limits.model_scoped) ? limits.model_scoped.map(fields).filter((model): model is Fields => model !== null) : [];
  const week = (model: string) => t('quotas.window_week_of', { model });
  const windows = [
    windowOf('five_hour', t('quotas.window_five_hour'), limits.five_hour),
    windowOf('seven_day', t('quotas.window_week'), limits.seven_day),
    windowOf('seven_day_oauth_apps', t('quotas.window_other_apps'), limits.seven_day_oauth_apps),
    ...scoped.map((model) => {
      const name = typeof model.display_name === 'string' ? model.display_name : '';
      return name === '' ? null : windowOf(`model_scoped:${name}`, week(name), model);
    }),
    ...(scoped.length === 0 ? [windowOf('seven_day_opus', week('Opus'), limits.seven_day_opus), windowOf('seven_day_sonnet', week('Sonnet'), limits.seven_day_sonnet)] : []),
    ...Object.entries(limits).filter(([key]) => !known.has(key) && windowKey.test(key)).map(([key, value]) => windowOf(key, wordsOf(key), value)),
  ];
  return windows.filter((window): window is RuntimeQuotaWindow => window !== null);
}

function extraOf(limits: Fields, t: Translate): string | null {
  const extra = fields(limits.extra_usage);
  const used = share(extra?.utilization);
  return extra?.is_enabled === true && used !== null ? t('quotas.extra', { percent: Math.round(used) }) : null;
}

// What the quotas script printed, read as Claude Code's own /usage reads it.
export function quotasOfRun(ran: Ran, t: Translate): RuntimeQuotas {
  const untold = (reason: string) => unavailable(t('quotas.could_not_tell', { reason }));
  let printed: Fields | null;
  try {
    printed = fields(JSON.parse(ran.stdout));
  } catch {
    printed = null;
  }
  if (!printed) return untold(ran.error ?? (ran.stderr.trim().split('\n').at(-1)?.slice(0, 300) || t('quotas.no_answer')));
  if (typeof printed.error === 'string') return untold(printed.error);
  const usage = fields(printed.usage);
  if (!usage) return untold(t('quotas.no_answer'));
  const subscription = typeof usage.subscription_type === 'string' && usage.subscription_type !== '' ? usage.subscription_type : null;
  const plan = subscription === null ? undefined : (plans[subscription] ?? subscription);
  if (usage.rate_limits_available === false) return one({ provider: anthropic, ...(plan ? { plan } : {}), status: 'metered', windows: [], reason: t('quotas.metered') });
  const limits = fields(usage.rate_limits);
  if (!limits) return unavailable(t('quotas.no_limits'), plan);
  const windows = windowsOf(limits, t);
  if (windows.length === 0) return unavailable(t('quotas.no_window'), plan);
  const extra = extraOf(limits, t);
  return one({ provider: anthropic, ...(plan ? { plan } : {}), status: 'read', windows, ...(extra ? { extra } : {}) });
}
