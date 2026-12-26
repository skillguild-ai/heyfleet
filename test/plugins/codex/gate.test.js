// Tests of the Codex plugin's gate: plugins/codex/scripts/gate.js.
// Requirement: on only in the Codex app:
//   tool server on only with no ORCA_ variable and a parent executable path
//   containing /ChatGPT.app/Contents/; hooks on only with no ORCA_ variable and
//   a transcript whose first line is JSON with type "session_meta" and
//   payload.originator exactly "Codex Desktop". A missing, empty, unreadable
//   or non-JSON transcript, or a missing transcript_path, means off.
// Spec: openspec/specs/harness-plugins/spec.md "Codex plugin in the Codex app" and
//   "Claude Code plugin in the desktop app only" (the Codex plugin follows the
//   same rule). The markers were seen on 2026-12-19.
// Each off case sits beside the on case that differs from it in one input.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { underOrca, originatorOf, hookOn, toolServerOn, parentExecutable } from '../../../plugins/codex/scripts/gate.js';
import { scratch } from '../../core/helpers/procs.js';
import { APP_CODEX, transcript } from './helpers.js';

// ------------------------------------------------------------ underOrca

test('underOrca: true for Orca chat/pane/terminal markers (empty included), false for computer-use or non-chat vars', () => {
  const cases = [
    [{}, false],
    [{ PATH: '/usr/bin', HOME: '/home/x' }, false],
    [{ ORCA_AGENT_SESSION_ID: 'abc' }, true],
    [{ ORCA_AGENT_SESSION_ID: '' }, true], // set, even if empty
    [{ ORCA_AGENT_SESSION_SPAWN_TOKEN: 'tok-1' }, true],
    [{ ORCA_AGENT_SESSION_SPAWN_TOKEN: '' }, true],
    [{ PATH: '/usr/bin', ORCA_PANE_KEY: 'pane-1' }, true],
    [{ ORCA_PANE_KEY: '' }, true],
    [{ ORCA_AGENT_PANE: '1' }, true],
    [{ ORCA_AGENT_PANE: '' }, true],
    [{ ORCA_TERMINAL_HANDLE: 'term-1' }, true],
    [{ ORCA_TERMINAL_HANDLE: '' }, true],
    [{ ORCA_STRUCTURED_SESSION: '1' }, true],
    [{ ORCA_STRUCTURED_SESSION: '' }, true],
    [{ ORCA_APP_VERSION: '1.4.308' }, false], // computer-use var, not a chat marker
    [{ ORCA_COMPUTER_SIDECAR: '/Applications/Orca.app/Contents/Resources/orca-computer' }, false],
    [{ ORCA_X: '1' }, false], // non-chat ORCA_ name
    [{ ORCA_: '1' }, false],
    [{ ORCA: '1' }, false], // no underscore
    [{ MY_ORCA_X: '1' }, false], // does not start with it
    [{ orca_pane_key: '1' }, false], // wrong case
    [{ CLAUDE_CODE_ENTRYPOINT: 'orca' }, false], // a value is not a name
  ];
  for (const [env, expected] of cases) assert.equal(underOrca(env), expected, JSON.stringify(env));
});

// ------------------------------------------------------------ toolServerOn

test('toolServerOn: on only with the Codex app as parent and no ORCA_ variable', () => {
  const cases = [
    [{ env: {}, parentExecutable: APP_CODEX }, true],
    [{ env: { PATH: '/usr/bin', HOME: '/h' }, parentExecutable: '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT' }, true],
    [{ env: { HOME: '/h' }, parentExecutable: '/Users/someone/Applications/ChatGPT.app/Contents/Resources/codex-cli/codex' }, true],
    // under Orca: an ORCA_ variable switches it off, whatever the parent
    [{ env: { ORCA_AGENT_SESSION_ID: 'x' }, parentExecutable: APP_CODEX }, false],
    // not the app
    [{ env: {}, parentExecutable: '/opt/homebrew/bin/codex' }, false],
    [{ env: {}, parentExecutable: '/usr/local/bin/node' }, false],
    [{ env: {}, parentExecutable: '/Applications/Orca.app/Contents/MacOS/Orca' }, false],
    [{ env: {}, parentExecutable: '/Applications/ChatGPT.app/codex' }, false], // no /Contents/
    [{ env: {}, parentExecutable: '/Applications/ChatGPT.app/Contents' }, false], // no slash after Contents
    [{ env: {}, parentExecutable: null }, false], // unknown parent
    [{ env: {}, parentExecutable: '' }, false],
  ];
  for (const [input, expected] of cases) assert.equal(toolServerOn(input), expected, JSON.stringify(input));
});

// ------------------------------------------------------------ originatorOf

test('originatorOf gives payload.originator of a session_meta first line', (t) => {
  const s = scratch(t, 'issue16-gate-');
  for (const value of ['Codex Desktop', 'orca_desktop', 'codex-tui', 'codex_exec']) {
    assert.equal(originatorOf(transcript(s.dir, value)), value);
  }
});

test('originatorOf reads only the first line: a short first line before a large record still counts', (t) => {
  const s = scratch(t, 'issue16-gate-');
  const big = JSON.stringify({ type: 'response_item', payload: { text: 'x'.repeat(3 * 1024 * 1024) } }) + '\n';
  assert.equal(originatorOf(transcript(s.dir, 'Codex Desktop', { rest: big })), 'Codex Desktop');
});

test('originatorOf is null for a missing, empty, garbled or other first line', (t) => {
  const s = scratch(t, 'issue16-gate-');
  const on = transcript(s.dir, 'Codex Desktop', { name: 'on.jsonl' });
  assert.equal(originatorOf(on), 'Codex Desktop', 'the contrast: a good record');

  const empty = path.join(s.dir, 'empty.jsonl');
  fs.writeFileSync(empty, '');
  const blankFirst = path.join(s.dir, 'blank-first.jsonl');
  fs.writeFileSync(blankFirst, '\n' + fs.readFileSync(on, 'utf8'));
  const cases = {
    missing: path.join(s.dir, 'no-such.jsonl'),
    empty,
    'a blank first line': blankFirst,
    garbled: transcript(s.dir, null, { name: 'garbled.jsonl', firstLine: '{"type":"session_meta","payload":{"originator":"Codex Des' }),
    'not JSON': transcript(s.dir, null, { name: 'text.jsonl', firstLine: 'Codex Desktop' }),
    'another type': transcript(s.dir, null, {
      name: 'other-type.jsonl',
      firstLine: JSON.stringify({ type: 'turn_context', payload: { originator: 'Codex Desktop' } }),
    }),
    'no payload': transcript(s.dir, null, { name: 'no-payload.jsonl', firstLine: JSON.stringify({ type: 'session_meta' }) }),
    'JSON null': transcript(s.dir, null, { name: 'null.jsonl', firstLine: 'null' }),
    'a JSON array': transcript(s.dir, null, { name: 'array.jsonl', firstLine: '[1,2]' }),
    'a folder': s.dir,
  };
  for (const [name, file] of Object.entries(cases)) assert.equal(originatorOf(file), null, name);
});

// ------------------------------------------------------------ hookOn

test('hookOn: on only for a "Codex Desktop" record and no ORCA_ variable', (t) => {
  const s = scratch(t, 'issue16-gate-');
  const desktop = transcript(s.dir, 'Codex Desktop');
  assert.equal(hookOn({ env: {}, transcriptPath: desktop }), true, 'the app');
  assert.equal(hookOn({ env: { PATH: '/usr/bin', CODEX_HOME: '/h/.codex' }, transcriptPath: desktop }), true, 'the app, other variables');

  assert.equal(hookOn({ env: { ORCA_AGENT_SESSION_ID: 'x' }, transcriptPath: desktop }), false, 'an ORCA_ variable');
  for (const other of ['orca_desktop', 'codex-tui', 'codex_exec', 'codex desktop', 'Codex Desktop ', 'Codex']) {
    assert.equal(hookOn({ env: {}, transcriptPath: transcript(s.dir, other, { name: `t-${other}.jsonl` }) }), false, other);
  }
  const empty = path.join(s.dir, 'empty.jsonl');
  fs.writeFileSync(empty, '');
  assert.equal(hookOn({ env: {}, transcriptPath: empty }), false, 'empty record');
  assert.equal(hookOn({ env: {}, transcriptPath: transcript(s.dir, null, { name: 'g.jsonl', firstLine: '{not json' }) }), false, 'garbled');
  assert.equal(hookOn({ env: {}, transcriptPath: path.join(s.dir, 'missing.jsonl') }), false, 'missing record');
  assert.equal(hookOn({ env: {}, transcriptPath: undefined }), false, 'no transcript_path');
  assert.equal(hookOn({ env: {}, transcriptPath: null }), false, 'transcript_path null');
  assert.equal(hookOn({ env: {}, transcriptPath: '' }), false, 'transcript_path empty');
});

// ------------------------------------------------------------ parentExecutable

test('parentExecutable gives the executable of a live process and null for an unknown one', { skip: process.platform === 'win32' }, () => {
  // This test runs in a node process: its executable's file name is node.
  const mine = parentExecutable(process.pid);
  assert.equal(typeof mine, 'string', `got ${mine}`);
  assert.equal(path.basename(mine), path.basename(process.execPath), mine);

  // A process that has exited: nothing to report.
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  assert.equal(parentExecutable(gone), null);
  assert.equal(parentExecutable(2 ** 22 + 12345), null, 'a pid above the usual maximum');
});
