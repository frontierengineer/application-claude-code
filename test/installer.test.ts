import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { npmInstall } from '../src/installer.ts';
import { harness } from './harness.ts';

const specification = '@agentclientprotocol/claude-agent-acp@1.0.0';
const quick = { stalledMilliseconds: 4_000, sampleMilliseconds: 50 };

test('npm is not killed while it writes into the install, however long it takes without a word', async () => {
  const h = harness();
  h.machine.env.FAKE_NPM_SLOW = 'prefix';
  const prefix = join(h.base, 'private', 'agent');
  assert.deepEqual(await npmInstall(h.machine, prefix, specification, quick), { ok: true });
  assert.ok(existsSync(join(prefix, 'node_modules', '@agentclientprotocol', 'claude-agent-acp', 'package.json')));
});

test('npm is not killed while one download grows in its cache, though nothing is written into the install', async () => {
  const h = harness();
  h.machine.env.FAKE_NPM_SLOW = 'cache';
  assert.deepEqual(await npmInstall(h.machine, join(h.base, 'private', 'agent'), specification, quick), { ok: true });
});

test('npm is not killed while one file it unpacks grows, nor while what it has downloaded is kept in its cache', async () => {
  for (const slow of ['growing', 'content']) {
    const h = harness();
    h.machine.env.FAKE_NPM_SLOW = slow;
    assert.deepEqual(await npmInstall(h.machine, join(h.base, 'private', 'agent'), specification, quick), { ok: true }, slow);
  }
});

test('npm is not killed while it says each request it finishes, and what it said of them is no part of why it failed', async () => {
  const h = harness();
  h.machine.env.FAKE_NPM_LOG = join(h.base, 'npm.json');
  h.machine.env.FAKE_NPM_SLOW = 'requests';
  h.machine.env.FAKE_NPM_FAIL = 'network';
  const failed = await npmInstall(h.machine, join(h.base, 'private', 'agent'), specification, quick);
  assert.ok(!failed.ok);
  assert.deepEqual(failed.unreached, { host: 'registry.npmjs.org', code: 'ENOTFOUND', certificate: false });
  assert.doesNotMatch(failed.reason, /npm http/);
  assert.ok((JSON.parse(readFileSync(join(h.base, 'npm.json'), 'utf8')) as string[]).includes('--loglevel=http'));
});

test('npm that does nothing at all is killed once it has made no progress for the stall, and the install says so', async () => {
  const h = harness();
  h.machine.env.FAKE_NPM_SLOW = 'stalled';
  const started = Date.now();
  assert.deepEqual(await npmInstall(h.machine, join(h.base, 'private', 'agent'), specification, quick), { ok: false, reason: 'it made no progress for 4 s' });
  assert.ok(Date.now() - started < 20_000);
});
