import type { ConfigurationContext, Failure, RuntimeOnWorker, ToastInput } from '../../../application';
import { registration } from '../../surface.ts';
import translations from '../../translations.json';

const ok = <T>(value: T) => ({ ok: true as const, value });
const workers = [
  { id: 'w1', title: 'Laptop', connected: true },
  { id: 'w2', title: 'Build server', connected: true },
  { id: 'w3', title: 'Old desktop', connected: false },
  { id: 'w4', title: 'New box', connected: true },
];
const reports: Record<string, RuntimeOnWorker> = {
  w1: { workerId: 'w1', ready: true, reason: null, models: [{ label: 'Claude Opus', versions: [{ id: 'opus', label: 'Opus 5.5', contextWindow: 200000, settings: [] }] }, { label: 'Claude Sonnet', versions: [{ id: 'sonnet', label: 'Sonnet 5.5', contextWindow: null, settings: [] }] }] },
  w2: { workerId: 'w2', ready: false, reason: 'Claude Code is not signed in on this worker. Open a terminal on the worker and run `claude auth login`.', models: [] },
  w3: { workerId: 'w3', ready: true, reason: null, models: [] },
};
const runtimeHandlers: ((change: { id: string; kind: string }) => void)[] = [];
const workerHandlers: (() => void)[] = [];
const clipboard: string[] = [];
const toasts: ToastInput[] = [];
// What copying answers in place of copying; null copies.
let copying: Failure | null = null;

const context = {
  applicationId: 'github.com/frontierengineer/application-claude-code',
  translate: (token: string) => (translations.en as Record<string, string>)[token] ?? token,
  workers: {
    list: async () => ok(workers.map((worker) => ({ id: worker.id, title: () => worker.title, isConnected: () => worker.connected }))),
    onChanged: (handler: () => void) => {
      workerHandlers.push(handler);
      return { unsubscribe() {} };
    },
  },
  runtimes: {
    get: async (id: string) => ok({ id, title: 'Claude Code', options: [], on: (workerId: string) => reports[workerId] ?? null }),
    onChanged: (handler: (change: { id: string; kind: string }) => void) => {
      runtimeHandlers.push(handler);
      return { unsubscribe() {} };
    },
  },
  clipboard: { copy: async (text: string) => {
    if (copying !== null) return copying;
    clipboard.push(text);
    return ok(undefined);
  } },
  toasts: { show: async (toast: ToastInput) => { toasts.push(toast); return ok(undefined); } },
} as unknown as ConfigurationContext;

Object.assign(window, {
  clipboard,
  toasts,
  setCopying: (answer: Failure | null) => (copying = answer),
  mountView: () => registration.configuration.mount(context),
  giveModels: (workerId: string, count: number) => {
    reports[workerId] = { workerId, ready: true, reason: null, models: Array.from({ length: count }, (_, index) => ({ label: `Model ${index + 1}`, versions: [{ id: `model-${index + 1}`, label: `Model ${index + 1}`, contextWindow: null, settings: [] }] })) };
    for (const handler of runtimeHandlers) handler({ id: 'github.com/frontierengineer/application-claude-code', kind: 'changed' });
  },
  dropWorkers: () => {
    workers.splice(0);
    for (const handler of workerHandlers) handler();
  },
  signIn: (workerId: string) => {
    reports[workerId] = { workerId, ready: true, reason: null, models: [] };
    for (const handler of runtimeHandlers) handler({ id: 'github.com/frontierengineer/application-claude-code', kind: 'changed' });
  },
});
