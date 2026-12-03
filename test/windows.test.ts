import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { locateNpm } from '../src/installer.ts';
import { type Machine, nodeAware, run, shimTarget } from '../src/machine.ts';

// What Frontier's build carries beside its node.exe.
const frontierNpmCmd = '@"%~dp0node.exe" "%~dp0..\\lib\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n';

// What Node.js's Windows installer puts beside its node.exe.
const nodeNpmCmd = [
  ':: Created by npm, please don\'t edit manually.',
  '@ECHO OFF',
  'SETLOCAL',
  'SET "NODE_EXE=%~dp0\\node.exe"',
  'IF NOT EXIST "%NODE_EXE%" (',
  '  SET "NODE_EXE=node"',
  ')',
  'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"',
  'SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"',
  'FOR /F "delims=" %%F IN (\'CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"\') DO (',
  '  SET "NPM_PREFIX_NPM_CLI_JS=%%F\\node_modules\\npm\\bin\\npm-cli.js"',
  ')',
  'IF EXIST "%NPM_PREFIX_NPM_CLI_JS%" (',
  '  SET "NPM_CLI_JS=%NPM_PREFIX_NPM_CLI_JS%"',
  ')',
  '"%NODE_EXE%" "%NPM_CLI_JS%" %*',
].join('\r\n');

// What npm installs in node_modules\.bin, or in its global prefix, for a package's bin.
const cmdShim = (target: string) => [
  '@ECHO off',
  'GOTO start',
  ':find_dp0',
  'SET dp0=%~dp0',
  'EXIT /b',
  ':start',
  'SETLOCAL',
  'CALL :find_dp0',
  '',
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ') ELSE (',
  '  SET "_prog=node"',
  '  SET PATHEXT=%PATHEXT:;.JS;=;%',
  ')',
  '',
  `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*`,
].join('\r\n');

const nativeShim = (target: string) => ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', `"%dp0%\\${target}"   %*`].join('\r\n');

function place(root: string, relative: string, content: string): string {
  const path = join(root, ...relative.split('/'));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, 0o755);
  return realpathSync(path);
}

function windows(root: string): Machine {
  return { env: { PATH: join(root, 'nowhere'), PATHEXT: '.COM;.EXE;.BAT;.CMD' }, platform: 'win32', execPath: join(root, 'node', 'bin', 'node.exe'), now: () => 0 };
}

test('the script a launcher names is found in each form npm and Frontier write them, past the node.exe they also name', () => {
  assert.equal(shimTarget(frontierNpmCmd), '..\\lib\\node_modules\\npm\\bin\\npm-cli.js');
  assert.equal(shimTarget(nodeNpmCmd), 'node_modules\\npm\\bin\\npm-cli.js');
  assert.equal(shimTarget(cmdShim('..\\opencode-ai\\bin\\opencode')), '..\\opencode-ai\\bin\\opencode');
  assert.equal(shimTarget(nativeShim('..\\opencode-ai\\bin\\opencode.exe')), '..\\opencode-ai\\bin\\opencode.exe');
  assert.equal(shimTarget('@echo off\r\nnode "%~dp0\\node.exe" %*\r\n'), null);
  assert.equal(shimTarget('@echo off\r\necho hello\r\n'), null);
});

test('on Windows the npm Frontier carries is run as its node.exe and npm-cli.js, never as npm.cmd', async () => {
  const root = mkdtempSync(join(tmpdir(), 'windows-npm-'));
  place(root, 'node/bin/node.exe', '');
  place(root, 'node/bin/npm.cmd', frontierNpmCmd);
  const cli = place(root, 'node/lib/node_modules/npm/bin/npm-cli.js', '');
  const machine = windows(root);
  assert.deepEqual(await locateNpm(machine), { command: machine.execPath, args: [cli] });
});

test('on Windows an npm found on the PATH as npm.cmd is run as the npm-cli.js it launches', async () => {
  const root = mkdtempSync(join(tmpdir(), 'windows-path-npm-'));
  const npmCmd = place(root, 'nodejs/npm.cmd', nodeNpmCmd);
  const cli = place(root, 'nodejs/node_modules/npm/bin/npm-cli.js', '');
  const machine = { ...windows(root), env: { PATH: dirname(npmCmd), PATHEXT: '.COM;.EXE;.BAT;.CMD' } };
  assert.deepEqual(await locateNpm(machine), { command: machine.execPath, args: [cli] });
});

test('on Windows a launcher npm installed is answered as what it launches: a Node script with node, a node-shebang script with node, a program as itself', async () => {
  const root = mkdtempSync(join(tmpdir(), 'windows-shims-'));
  const machine = windows(root);
  const js = place(root, 'node_modules/tool/dist/index.js', '');
  const shebang = place(root, 'node_modules/script/bin/script', '#!/usr/bin/env node\n');
  const native = place(root, 'node_modules/native/bin/native.exe', '');
  assert.deepEqual(await nodeAware(machine, place(root, 'node_modules/.bin/tool.cmd', cmdShim('..\\tool\\dist\\index.js'))), { command: machine.execPath, args: [js] });
  assert.deepEqual(await nodeAware(machine, place(root, 'node_modules/.bin/script.cmd', cmdShim('..\\script\\bin\\script'))), { command: machine.execPath, args: [shebang] });
  assert.deepEqual(await nodeAware(machine, place(root, 'node_modules/.bin/native.cmd', nativeShim('..\\native\\bin\\native.exe'))), { command: native, args: [] });
});

test('on Windows a .cmd or .bat whose script cannot be found, or that only runs commands, is not run at all', async () => {
  const root = mkdtempSync(join(tmpdir(), 'windows-unrunnable-'));
  const machine = windows(root);
  assert.equal(await nodeAware(machine, place(root, 'bin/gone.cmd', cmdShim('..\\gone\\index.js'))), null);
  assert.equal(await nodeAware(machine, place(root, 'bin/plain.bat', '@echo off\r\necho hello\r\n')), null);
  assert.equal(await nodeAware(machine, place(root, 'bin/loop.cmd', cmdShim('loop.cmd'))), null);
  assert.equal(await nodeAware(machine, place(root, 'bin/shell', '#!/bin/sh\necho hello\n')), null);
});

test('away from Windows a launcher is run as itself, as before', async () => {
  const root = mkdtempSync(join(tmpdir(), 'posix-launcher-'));
  const machine: Machine = { ...windows(root), platform: 'linux', execPath: process.execPath };
  const launcher = place(root, 'bin/tool', '#!/bin/sh\necho hello\n');
  assert.deepEqual(await nodeAware(machine, launcher), { command: launcher, args: [] });
});

test('a command Node refuses to start at all is answered as a failed run, not a rejection', async () => {
  const ran = await run({ env: {}, platform: process.platform, execPath: process.execPath, now: () => 0 }, { command: 'nul\0byte', args: [] }, [], { timeoutMilliseconds: 5_000 });
  assert.equal(ran.code, null);
  assert.match(ran.error ?? '', /\S/);
});
