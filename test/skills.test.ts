import { type TestContext, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { LaunchedAgent, RuntimeImplementation, RuntimeLaunchInput, RuntimeSkill } from '../../application';
import { createClaudeRuntime } from '../src/runtime.ts';
import { harness, request } from './harness.ts';

type Harness = ReturnType<typeof harness>;

interface Plugin { type: string; path: string }

async function signedIn(): Promise<{ h: Harness; runtime: RuntimeImplementation }> {
  const h = harness();
  h.machine.env.ANTHROPIC_API_KEY = 'sk-test';
  const runtime = createClaudeRuntime(h.context, h.machine);
  assert.equal(await runtime.install(), undefined);
  return { h, runtime };
}

const launchInput = (h: Harness, skills?: RuntimeSkill[]): RuntimeLaunchInput => ({
  directory: h.home,
  options: {},
  model: null,
  agentDefinition: '',
  environment: {},
  ...(skills === undefined ? {} : { skills }),
});

function skillFolder(h: Harness, folder: string, name: string, files: Record<string, string> = {}): RuntimeSkill {
  const directory = join(h.base, 'skill-folders', folder);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'SKILL.md'), `---\nname: ${JSON.stringify(name)}\ndescription: "What ${name} is for"\n---\nUse ${name}.\n`);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), content);
  }
  return { name, description: `What ${name} is for`, directory };
}

function tree(directory: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files[relative(directory, path)] = readFileSync(path, 'utf8');
  }
  return files;
}

function stoppedAfter(t: TestContext): LaunchedAgent[] {
  const agents: LaunchedAgent[] = [];
  t.after(async () => {
    for (const agent of agents) await agent.stop();
  });
  return agents;
}

async function launched(h: Harness, runtime: RuntimeImplementation, agents: LaunchedAgent[], skills?: RuntimeSkill[]): Promise<{ agent: LaunchedAgent; options: Record<string, unknown> | null }> {
  const agent = (await runtime.launch(launchInput(h, skills))) as LaunchedAgent;
  assert.ok(agent && 'stream' in agent, `expected an agent, got ${JSON.stringify(agent)}`);
  agents.push(agent);
  const [, created] = await request(agent, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } },
    { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: h.home, mcpServers: [] } },
  ]);
  const received = (created?.result as { _meta: { received: { claudeCode?: { options?: Record<string, unknown> } } | null } })._meta.received;
  return { agent, options: received?.claudeCode?.options ?? null };
}

function pluginOf(options: Record<string, unknown> | null): string {
  const plugins = options?.plugins as Plugin[] | undefined;
  assert.equal(plugins?.length, 1, `expected one plugin, got ${JSON.stringify(options)}`);
  assert.equal(plugins[0]?.type, 'local');
  return plugins[0]!.path;
}

function deadPid(): number {
  const ended = spawnSync(process.execPath, ['-e', '']);
  assert.ok(ended.pid);
  return ended.pid;
}

test("a launch with Skills hands Claude Code one local plugin holding a copy of each Skill's folder, which no launch after it changes", async (t) => {
  const { h, runtime } = await signedIn();
  const agents = stoppedAfter(t);
  const pdf = skillFolder(h, 'pdf-1', 'pdf', { 'scripts/extract.sh': '#!/bin/sh\npdftotext "$1"\n', 'reference.md': 'Fonts.' });
  chmodSync(join(pdf.directory, 'scripts', 'extract.sh'), 0o755);
  const review = skillFolder(h, 'review-1', 'review');
  const pdfAsHanded = tree(pdf.directory);

  const first = await launched(h, runtime, agents, [pdf, review]);
  const plugin = pluginOf(first.options);
  assert.equal(dirname(plugin), join(h.base, 'private', 'skills'));
  assert.deepEqual(JSON.parse(readFileSync(join(plugin, '.claude-plugin', 'plugin.json'), 'utf8')), { name: 'frontier' });
  assert.deepEqual(readdirSync(join(plugin, 'skills')).sort(), ['pdf', 'review']);
  assert.deepEqual(tree(join(plugin, 'skills', 'pdf')), pdfAsHanded);
  assert.deepEqual(tree(join(plugin, 'skills', 'review')), tree(review.directory));
  assert.ok(statSync(join(plugin, 'skills', 'pdf', 'scripts', 'extract.sh')).mode & 0o100, 'a program the Skill runs stays one');
  assert.deepEqual(tree(pdf.directory), pdfAsHanded, "the Skill's own folder is left as it was");
  const launch = JSON.parse(h.spawned[0]?.environment?.FRONTIER_CLAUDE_LAUNCH ?? '{}') as { hold: string | null };
  assert.equal(launch.hold, `${plugin}.held`);
  assert.equal(readdirSync(`${plugin}.held`).length, 1, 'the launcher holds the plugin while it runs');

  const again = await launched(h, runtime, agents, [review, pdf]);
  assert.equal(pluginOf(again.options), plugin, 'the same Skills are the same plugin');

  writeFileSync(join(pdf.directory, 'reference.md'), 'Fonts and forms.');
  const edited = await launched(h, runtime, agents, [pdf, review]);
  const editedPlugin = pluginOf(edited.options);
  assert.notEqual(editedPlugin, plugin);
  assert.equal(readFileSync(join(editedPlugin, 'skills', 'pdf', 'reference.md'), 'utf8'), 'Fonts and forms.');
  assert.deepEqual(tree(join(plugin, 'skills', 'pdf')), pdfAsHanded, 'what a running agent was handed is unchanged');

  const fewer = await launched(h, runtime, agents, [review]);
  const fewerPlugin = pluginOf(fewer.options);
  assert.deepEqual(readdirSync(join(fewerPlugin, 'skills')), ['review']);
  assert.deepEqual(readdirSync(join(plugin, 'skills')).sort(), ['pdf', 'review']);

});

test('a launch without Skills hands Claude Code no plugin', async (t) => {
  const { h, runtime } = await signedIn();
  const agents = stoppedAfter(t);
  for (const skills of [undefined, []]) {
    const { options } = await launched(h, runtime, agents, skills);
    assert.equal(options, null);
  }
  assert.equal(existsSync(join(h.base, 'private', 'skills')), false);
  for (const options of h.spawned.map((spawned) => JSON.parse(spawned.environment?.FRONTIER_CLAUDE_LAUNCH ?? '{}') as { hold: unknown })) assert.equal(options.hold, null);
});

test('a Skill Claude Code cannot load is left out, the log says why, and the session starts with the rest', async (t) => {
  const { h, runtime } = await signedIn();
  const agents = stoppedAfter(t);
  const pdf = skillFolder(h, 'pdf-1', 'pdf');
  const twin = skillFolder(h, 'pdf-2', 'pdf');
  const shouting = skillFolder(h, 'pdf-3', 'PDF');
  const unnamed = { ...skillFolder(h, 'escape-1', 'escape'), name: '../escape' };
  const renamed = { ...skillFolder(h, 'dotted-1', 'dotted'), name: 'dotted.v2' };
  const empty: RuntimeSkill = { name: 'empty', description: 'Nothing', directory: join(h.base, 'skill-folders', 'empty-1') };
  mkdirSync(empty.directory);
  const gone: RuntimeSkill = { name: 'gone', description: 'Gone', directory: join(h.base, 'skill-folders', 'gone-1') };

  const { options } = await launched(h, runtime, agents, [pdf, twin, shouting, unnamed, renamed, empty, gone]);
  const plugin = pluginOf(options);
  assert.deepEqual(readdirSync(join(plugin, 'skills')), ['pdf']);
  assert.deepEqual(tree(join(plugin, 'skills', 'pdf')), tree(pdf.directory));
  const said = h.logs.filter(({ level, message }) => level === 'warn' && message === 'Claude Code was not handed a Skill it cannot load');
  assert.equal(said.length, 6);

  const none = await launched(h, runtime, agents, [empty, gone]);
  assert.equal(none.options, null);
});

test('a Skills plugin that cannot be written starts the session without Skills, and the log says why', async (t) => {
  const { h, runtime } = await signedIn();
  const agents = stoppedAfter(t);
  writeFileSync(join(h.base, 'private', 'skills'), 'not a folder');
  const { options } = await launched(h, runtime, agents, [skillFolder(h, 'pdf-1', 'pdf')]);
  assert.equal(options, null);
  assert.deepEqual(h.logs.filter(({ level }) => level === 'warn').map(({ message }) => message), ['Claude Code was handed no Skills, as their plugin could not be written']);
});

test('a Skills plugin no running agent holds is removed at the next launch, and one a running agent holds is kept', async (t) => {
  const { h, runtime } = await signedIn();
  const agents = stoppedAfter(t);
  const pdf = skillFolder(h, 'pdf-1', 'pdf');
  const review = skillFolder(h, 'review-1', 'review');
  const root = join(h.base, 'private', 'skills');

  const holding = await launched(h, runtime, agents, [pdf]);
  const held = pluginOf(holding.options);
  const other = await launched(h, runtime, agents, [review]);
  const kept = pluginOf(other.options);
  const partial = join(root, '.0123456789abcdef-00000000.partial');
  mkdirSync(partial);
  utimesSync(partial, h.machine.now() / 1000, h.machine.now() / 1000);

  h.advance(11 * 60_000);
  const later = await launched(h, runtime, agents, [review]);
  assert.equal(pluginOf(later.options), kept);
  assert.ok(existsSync(join(held, 'skills', 'pdf', 'SKILL.md')), 'a plugin a running agent holds stays');
  assert.equal(existsSync(partial), false, 'a plugin left half written is removed');

  await holding.agent.stop();
  assert.deepEqual(readdirSync(`${held}.held`), [], 'the launcher lets go of the plugin as it exits');
  writeFileSync(join(`${held}.held`, String(deadPid())), '');
  h.advance(11 * 60_000);
  const last = await launched(h, runtime, agents, [review]);
  assert.equal(pluginOf(last.options), kept);
  assert.equal(existsSync(held), false, 'a plugin only an ended launcher held is removed');
  assert.equal(existsSync(`${held}.held`), false);
  assert.equal(existsSync(`${held}.used`), false);
  assert.ok(existsSync(join(kept, 'skills', 'review', 'SKILL.md')));

});

test('launches at once, one handing a plugin the other would remove, each start with their plugin in place', async (t) => {
  const { h, runtime } = await signedIn();
  const agents = stoppedAfter(t);
  const pdf = skillFolder(h, 'pdf-1', 'pdf');
  const review = skillFolder(h, 'review-1', 'review');
  const first = await launched(h, runtime, agents, [pdf]);
  const stale = pluginOf(first.options);
  await first.agent.stop();
  h.advance(11 * 60_000);
  const [reviewing, reading] = await Promise.all([launched(h, runtime, agents, [review]), launched(h, runtime, agents, [pdf])]);
  assert.equal(pluginOf(reading.options), stale);
  assert.ok(existsSync(join(stale, 'skills', 'pdf', 'SKILL.md')));
  assert.ok(existsSync(join(pluginOf(reviewing.options), 'skills', 'review', 'SKILL.md')));
});
