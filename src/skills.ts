import { createHash, randomBytes } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { RuntimeSkill } from '../../application';
import { running } from './machine.ts';

// Claude Code loads a session's Skills from a local plugin: a folder holding
// .claude-plugin/plugin.json and skills/<name>/SKILL.md, given to the Agent
// SDK as `plugins: [{ type: 'local', path }]`. It knows each of them as
// `frontier:<name>`. One plugin folder is made for each set of Skills and
// their files, so the folder a running agent was handed never changes. Beside
// it, `<plugin>.used` holds when a launch last handed it, and `<plugin>.held`
// a file named by the pid of each launcher running with it; a launch removes
// every plugin nothing holds that was not handed in the last 10 minutes.

const pluginName = 'frontier';
const manifest = `${JSON.stringify({ name: pluginName }, null, 2)}\n`;

// A folder name on every system, and one Claude Code keeps as it is in the
// name it knows the Skill by, where it makes any other character a hyphen.
const folderName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const pluginFolder = /^[0-9a-f]{16}$/;
const partialFolder = /^\.[0-9a-f]{16}-[0-9a-f]{8}\.partial$/;
const besidePlugin = /^([0-9a-f]{16})\.(held|used)$/;
// A plugin a launch handed is kept this long whether or not anything holds
// it, which covers its launcher starting.
const keptAfterUseMilliseconds = 10 * 60_000;
const deepestFolder = 16;

export interface SkillsPlugin {
  path: string;
  hold: string;
}

type Warn = (message: string, fields: Record<string, string>) => void;

interface SkillFile {
  relative: string;
  absolute: string;
}

interface Accepted {
  name: string;
  files: SkillFile[];
  digest: string;
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function filesOf(root: string, under = '', depth = 0): Promise<SkillFile[]> {
  if (depth > deepestFolder) throw new Error(`its folders nest deeper than ${deepestFolder}`);
  const files: SkillFile[] = [];
  for (const entry of await readdir(join(root, under), { withFileTypes: true })) {
    const relative = under === '' ? entry.name : join(under, entry.name);
    const absolute = join(root, relative);
    const kind = entry.isSymbolicLink() ? await stat(absolute) : entry;
    if (kind.isDirectory()) files.push(...(await filesOf(root, relative, depth + 1)));
    else if (kind.isFile()) files.push({ relative, absolute });
  }
  return files.sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0));
}

async function digestOf(files: SkillFile[]): Promise<string> {
  const hash = createHash('sha256');
  for (const file of files) {
    const [content, info] = await Promise.all([readFile(file.absolute), stat(file.absolute)]);
    hash.update(`${file.relative}\0${info.mode & 0o111 ? 'x' : '-'}\0${content.length}\0`).update(content);
  }
  return hash.digest('hex');
}

async function accept(skills: readonly RuntimeSkill[], warn: Warn): Promise<Accepted[]> {
  const accepted: Accepted[] = [];
  const taken = new Set<string>();
  for (const skill of skills) {
    const leaveOut = (reason: string) => warn('Claude Code was not handed a Skill it cannot load', { skill: skill.name, directory: skill.directory, reason });
    if (!folderName.test(skill.name)) {
      leaveOut('its name cannot name a folder');
      continue;
    }
    if (taken.has(skill.name.toLowerCase())) {
      leaveOut('an earlier Skill has its name');
      continue;
    }
    try {
      const files = await filesOf(skill.directory);
      if (!files.some((file) => file.relative === 'SKILL.md')) {
        leaveOut('its folder holds no SKILL.md');
        continue;
      }
      accepted.push({ name: skill.name, files, digest: await digestOf(files) });
      taken.add(skill.name.toLowerCase());
    } catch (error) {
      leaveOut(`its folder could not be read: ${reasonOf(error)}`);
    }
  }
  return accepted;
}

function keyOf(skills: Accepted[]): string {
  const hash = createHash('sha256').update(manifest);
  for (const skill of [...skills].sort((a, b) => (a.name < b.name ? -1 : 1))) hash.update(`\0${skill.name}\0${skill.digest}`);
  return hash.digest('hex').slice(0, 16);
}

async function isFolder(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isDirectory() ?? false;
}

async function write(root: string, key: string, skills: Accepted[]): Promise<void> {
  const path = join(root, key);
  if (await isFolder(path)) return;
  const partial = join(root, `.${key}-${randomBytes(4).toString('hex')}.partial`);
  try {
    await mkdir(join(partial, '.claude-plugin'), { recursive: true });
    await writeFile(join(partial, '.claude-plugin', 'plugin.json'), manifest);
    for (const skill of skills) {
      for (const file of skill.files) {
        const target = join(partial, 'skills', skill.name, file.relative);
        await mkdir(dirname(target), { recursive: true });
        await copyFile(file.absolute, target);
      }
    }
    try {
      await rename(partial, path);
    } catch (error) {
      if (!(await isFolder(path))) throw error;
    }
  } finally {
    await rm(partial, { recursive: true, force: true });
  }
}

async function liveHolds(held: string): Promise<number> {
  let live = 0;
  for (const name of await readdir(held).catch(() => [] as string[])) {
    const pid = Number(name);
    if (Number.isInteger(pid) && pid > 0 && running(pid)) live += 1;
    else await rm(join(held, name), { force: true });
  }
  return live;
}

async function handedSince(plugin: string, since: number): Promise<boolean> {
  const handed = Number(await readFile(`${plugin}.used`, 'utf8').catch(() => '0'));
  return Number.isFinite(handed) && handed >= since;
}

async function sweep(root: string, keep: string | null, now: number, warn: Warn): Promise<void> {
  const entries = await readdir(root).catch(() => [] as string[]);
  const since = now - keptAfterUseMilliseconds;
  await Promise.all(entries.map(async (entry) => {
    const path = join(root, entry);
    try {
      if (pluginFolder.test(entry)) {
        const held = await liveHolds(`${path}.held`);
        if (entry === keep || held > 0 || (await handedSince(path, since))) return;
        await rm(path, { recursive: true, force: true });
        await rm(`${path}.held`, { recursive: true, force: true });
        await rm(`${path}.used`, { force: true });
      } else if (partialFolder.test(entry)) {
        if ((await stat(path)).mtimeMs < since) await rm(path, { recursive: true, force: true });
      } else {
        const plugin = besidePlugin.exec(entry)?.[1];
        if (plugin === undefined || entries.includes(plugin)) return;
        const handed = await handedSince(join(root, plugin), since);
        if (!handed && (await liveHolds(join(root, `${plugin}.held`))) === 0) await rm(path, { recursive: true, force: true });
      }
    } catch (error) {
      warn('A Skills plugin Claude Code no longer needs was not removed', { path, reason: reasonOf(error) });
    }
  }));
}

async function handed(root: string, skills: readonly RuntimeSkill[], now: number, warn: Warn): Promise<SkillsPlugin | null> {
  const accepted = await accept(skills, warn);
  if (accepted.length === 0) {
    await sweep(root, null, now, warn);
    return null;
  }
  const key = keyOf(accepted);
  const path = join(root, key);
  try {
    await mkdir(root, { recursive: true });
    await writeFile(`${path}.used`, String(now));
    await write(root, key, accepted);
    await mkdir(`${path}.held`, { recursive: true });
  } catch (error) {
    warn('Claude Code was handed no Skills, as their plugin could not be written', { path, reason: reasonOf(error) });
    await sweep(root, null, now, warn);
    return null;
  }
  await sweep(root, key, now, warn);
  return { path, hold: `${path}.held` };
}

// The plugins under root, one launch at a time, so that no launch removes a
// plugin another is handing.
export class SkillsPlugins {
  private turn: Promise<unknown> = Promise.resolve();
  private readonly root: string;
  private readonly warn: Warn;
  constructor(root: string, warn: Warn) {
    this.root = root;
    this.warn = warn;
  }

  // The plugin holding every Skill Claude Code can load of those given,
  // written unless the same Skills were written before, or null when there
  // are none. A Skill it cannot load is left out and said through warn.
  handed(skills: readonly RuntimeSkill[], now: number): Promise<SkillsPlugin | null> {
    const plugin = this.turn.then(() => handed(this.root, skills, now, this.warn));
    this.turn = plugin.catch(() => undefined);
    return plugin;
  }
}
