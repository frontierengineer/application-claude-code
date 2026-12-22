import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realMachine, run } from '../src/machine.ts';

test('a command that runs too long is killed and answered as not finished', async () => {
  const started = Date.now();
  const ran = await run(realMachine, { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60_000)'] }, [], { timeoutMilliseconds: 300 });
  assert.equal(ran.code, null);
  assert.match(ran.error ?? '', /did not finish within/);
  assert.ok(Date.now() - started < 10_000);
});

test('a command that finishes in time answers its output and exit code', async () => {
  const ran = await run(realMachine, { command: process.execPath, args: ['-e', 'process.stdout.write("out"); process.exit(3)'] }, [], { timeoutMilliseconds: 10_000 });
  assert.deepEqual({ code: ran.code, stdout: ran.stdout, error: ran.error }, { code: 3, stdout: 'out', error: null });
});

test('a command timed by its progress runs as long as it writes or its mark changes, and is killed once neither has happened for the stall', async () => {
  const writing = await run(realMachine, { command: process.execPath, args: ['-e', 'let n = 0; const t = setInterval(() => { process.stderr.write("."); if (++n === 70) clearInterval(t); }, 100)'] }, [], { stall: { afterMilliseconds: 5_000, everyMilliseconds: 50, mark: async () => '' } });
  assert.deepEqual({ code: writing.code, error: writing.error }, { code: 0, error: null });

  let marks = 0;
  const started = Date.now();
  const marked = await run(realMachine, { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60_000)'] }, [], { stall: { afterMilliseconds: 500, everyMilliseconds: 50, mark: async () => String(Math.min(++marks, 30)) } });
  assert.equal(marked.code, null);
  assert.equal(marked.error, 'it made no progress for 0.5 s');
  assert.ok(Date.now() - started >= 1_500, 'it ran while its mark changed');
  assert.ok(Date.now() - started < 10_000);
});

test('a mark that cannot be read is no progress', async () => {
  const ran = await run(realMachine, { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60_000)'] }, [], { stall: { afterMilliseconds: 300, everyMilliseconds: 50, mark: async () => { throw new Error('unreadable'); } } });
  assert.equal(ran.error, 'it made no progress for 0.3 s');
});
