import { appendFileSync } from 'node:fs';

const usage = {
  session: { total_cost_usd: 12.5, total_api_duration_ms: 9000, total_duration_ms: 12000, model_usage: { 'claude-opus-5-5': { inputTokens: 999, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } } },
  subscription_type: 'max',
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 34, resets_at: '2026-11-17T14:10:00.000Z' },
    seven_day: { utilization: 61, resets_at: '2026-11-21T09:00:00.000Z' },
    seven_day_opus: { utilization: 93, resets_at: '2026-11-21T09:00:00.000Z' },
    model_scoped: [],
    extra_usage: { is_enabled: true, monthly_limit: 100, used_credits: 25, utilization: 25, currency: 'USD' },
  },
  behaviors: { day: { request_count: 4, session_count: 2, mcp_servers: [] }, week: { request_count: 9, session_count: 3, mcp_servers: [] } },
};

export function query({ options }) {
  if (options.persistSession !== false) throw new Error('enumeration must not persist a session');
  return {
    async supportedModels() {
      return [
        { value: 'default', displayName: 'Default (recommended)', description: 'Opus 5.5' },
        { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'Most capable', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
        { value: 'claude-opus-5-5[1m]', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5 (1M context)', description: 'For long sessions', supportedEffortLevels: ['low', 'high'] },
        { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: 'Fast' },
        { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5', description: 'Fastest' },
      ];
    },
    async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(asked) {
      if (process.env.FAKE_SDK_USAGE_LOG) appendFileSync(process.env.FAKE_SDK_USAGE_LOG, `${JSON.stringify({ asked, cwd: options.cwd, persistSession: options.persistSession })}\n`);
      if (process.env.FAKE_SDK_USAGE_ERROR) throw new Error(process.env.FAKE_SDK_USAGE_ERROR);
      return process.env.FAKE_SDK_USAGE ? JSON.parse(process.env.FAKE_SDK_USAGE) : usage;
    },
    close() {},
  };
}
