// Tests of the Antigravity plugin config & off-switch gate
// (plugins/antigravity/scripts/config.js and scripts/gate.js).
//
// Spec: openspec/specs/harness-plugins/spec.md "Antigravity plugin in the desktop app
//   only" (scenarios "Desktop", "Inside Orca", "Command line");
//   "Setup asks once for the fallback".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { scratch } from '../../core/helpers/procs.js';
import {
  APP_LS, APP_TRANSCRIPT, CLI_TRANSCRIPT, IDE_TRANSCRIPT,
  loadConfig, loadGate, writeConfig,
} from './helpers.js';

const ORCA_ENVS = [
  ['ORCA_PANE_KEY', { ORCA_PANE_KEY: 'pane-1' }],
  ['empty ORCA_PANE_KEY', { ORCA_PANE_KEY: '' }],
  ['ORCA_AGENT_PANE', { ORCA_AGENT_PANE: '1' }],
  ['ORCA_AGENT_SESSION_ID', { ORCA_AGENT_SESSION_ID: 'sess-1' }],
  ['ORCA_AGENT_SESSION_SPAWN_TOKEN', { ORCA_AGENT_SESSION_SPAWN_TOKEN: 'tok-1' }],
  ['ORCA_TERMINAL_HANDLE', { ORCA_TERMINAL_HANDLE: 'term-1' }],
  ['ORCA_STRUCTURED_SESSION', { ORCA_STRUCTURED_SESSION: '1' }],
];

// ------------------------------------------------------------ config.js

test('config.js exports harness/plugin/server constants, antigravityDir, and fallbackOf', async (t) => {
  const cfg = await loadConfig();
  assert.equal(cfg.HARNESS, 'antigravity');
  assert.equal(cfg.PLUGIN_NAME, 'heyfleet');
  assert.equal(cfg.SERVER_NAME, 'heyfleet');
  assert.equal(cfg.FULL_SERVER_NAME, 'heyfleet_heyfleet');

  const s = scratch(t, 'issue31-cfg-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  assert.equal(cfg.antigravityDir(home), path.join(home, '.heyfleet', 'antigravity'));

  assert.equal(cfg.fallbackOf(home), 'main', 'missing config.json defaults to main');
  writeConfig(home, { machine: 'mac-a' });
  assert.equal(cfg.fallbackOf(home), 'main', 'config.json with no fallback defaults to main');
  writeConfig(home, { fallback: 'triage' });
  assert.equal(cfg.fallbackOf(home), 'triage', 'fallback read from config.json');
  for (const bad of ['', 'Not A Name', 42, null]) {
    writeConfig(home, { fallback: bad });
    assert.equal(cfg.fallbackOf(home), 'main', `invalid fallback ${JSON.stringify(bad)} defaults to main`);
  }
  fs.writeFileSync(path.join(cfg.antigravityDir(home), 'config.json'), '{ damaged');
  assert.equal(cfg.fallbackOf(home), 'main', 'damaged config.json defaults to main');
});

// ------------------------------------------------------------ gate.js

test('underOrca is true for Orca chat/pane/terminal markers and false otherwise', async () => {
  const { underOrca } = await loadGate();
  for (const [label, env] of ORCA_ENVS) {
    assert.equal(underOrca(env), true, label);
  }
  for (const [label, env] of [
    ['empty object', {}],
    ['Antigravity env', { ANTIGRAVITY_CONVERSATION_ID: 'conv-1', PLUGIN_ROOT: '/p' }],
    ['computer-use ORCA_APP_VERSION', { ORCA_APP_VERSION: '1.4.308' }],
    ['computer-use ORCA_COMPUTER_SIDECAR', { ORCA_COMPUTER_SIDECAR: '/Applications/Orca.app/Contents/Resources/orca-computer' }],
    ['non-prefix ORCA', { MY_ORCA_VAR: '1', orca_lower: '1' }],
    ['undefined', undefined],
    ['null', null],
  ]) {
    assert.equal(underOrca(env), false, label);
  }
});

test('isAppTranscript accepts antigravity/ paths and rejects antigravity-cli/, antigravity-ide/, and invalid inputs', async () => {
  const { isAppTranscript } = await loadGate();
  for (const yes of [
    APP_TRANSCRIPT,
    'antigravity/brain/conv-1/transcript.jsonl',
    'C:\\Users\\someone\\.gemini\\antigravity\\brain\\conv-1\\transcript.jsonl',
  ]) {
    assert.equal(isAppTranscript(yes), true, yes);
  }
  for (const no of [
    CLI_TRANSCRIPT,
    IDE_TRANSCRIPT,
    '/Users/someone/.gemini/antigravity/antigravity-cli/transcript.jsonl',
    '/Users/someone/.gemini/antigravity-ide/antigravity/transcript.jsonl',
    '/Users/someone/.gemini/other/transcript.jsonl',
    '/Users/someone/my-antigravity/transcript.jsonl',
    'antigravity',
    '',
    null,
    undefined,
    42,
  ]) {
    assert.equal(isAppTranscript(no), false, String(no));
  }
});

test('hookOn is true only in Antigravity desktop app with no Orca chat/pane/terminal marker', async () => {
  const { hookOn } = await loadGate();
  assert.equal(hookOn({ env: {}, transcriptPath: APP_TRANSCRIPT }), true, 'desktop app transcript, clean env');
  assert.equal(hookOn({ env: { ANTIGRAVITY_CONVERSATION_ID: 'c1' }, transcriptPath: APP_TRANSCRIPT }), true);

  for (const [label, env] of ORCA_ENVS) {
    assert.equal(hookOn({ env, transcriptPath: APP_TRANSCRIPT }), false, `off under ${label}`);
  }
  for (const [label, transcriptPath] of [
    ['agy CLI transcript', CLI_TRANSCRIPT],
    ['antigravity-ide transcript', IDE_TRANSCRIPT],
    ['empty transcriptPath', ''],
    ['missing transcriptPath', undefined],
    ['null transcriptPath', null],
  ]) {
    assert.equal(hookOn({ env: {}, transcriptPath }), false, `off for ${label}`);
  }
  assert.equal(hookOn(), false, 'off with no arguments');
  assert.equal(hookOn({}), false, 'off with empty options');
});

test('toolServerOn is true only for Antigravity.app/Contents/.../language_server with no Orca chat/pane/terminal marker', async () => {
  const { toolServerOn } = await loadGate();
  for (const yes of [
    APP_LS,
    '/Users/someone/Applications/Antigravity.app/Contents/Resources/bin/language_server',
    '/Applications/Antigravity.app/Contents/MacOS/language_server',
  ]) {
    assert.equal(toolServerOn({ env: {}, parentExecutable: yes }), true, `on for ${yes}`);
  }

  for (const [label, env] of ORCA_ENVS) {
    assert.equal(toolServerOn({ env, parentExecutable: APP_LS }), false, `off under ${label}`);
  }
  for (const [label, parentExecutable] of [
    ['agy CLI', '/Users/someone/.local/bin/agy'],
    ['node', '/opt/homebrew/bin/node'],
    ['Antigravity app non-ls binary', '/Applications/Antigravity.app/Contents/MacOS/Antigravity'],
    ['language_server suffix mismatch', '/Applications/Antigravity.app/Contents/Resources/bin/language_server_helper'],
    ['outside Antigravity.app', '/usr/local/bin/language_server'],
    ['empty string', ''],
    ['null', null],
    ['undefined', undefined],
  ]) {
    assert.equal(toolServerOn({ env: {}, parentExecutable }), false, `off for ${label}`);
  }
  assert.equal(toolServerOn(), false, 'off with no arguments');
});

test('sidecarOn is true with no Orca chat/pane/terminal marker and false under any Orca chat/pane/terminal marker', async () => {
  const { sidecarOn } = await loadGate();
  assert.equal(sidecarOn({ env: {} }), true);
  assert.equal(sidecarOn({ env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999' } }), true);
  for (const [label, env] of ORCA_ENVS) {
    assert.equal(sidecarOn({ env }), false, `off under ${label}`);
  }
});

test('parentExecutable returns the executable path for a live pid and null for an invalid pid', async () => {
  const { parentExecutable } = await loadGate();
  const own = parentExecutable(process.pid);
  assert.equal(typeof own, 'string', `live pid returns path string (got ${own})`);
  assert.ok(own.length > 0, 'non-empty executable path');
  for (const bad of [null, undefined, -1, 0, 'not-a-pid', 999_999_999]) {
    assert.equal(parentExecutable(bad), null, `invalid pid ${String(bad)} returns null`);
  }
});
