// Tests of the start records after review round 1: core/copilot-starts.js.
//
// Requirement: openspec/changes/copilot-says-when-its-tools-did-not-start,
// specs/harness-plugins/spec.md, second paragraph ("the server SHALL then
// write, where it can, a record with no chat's id in its place, so that the
// readers cannot tell rather than see no server. No part of a record SHALL be
// left behind"), the hook's "cannot read the folder ... or this user cannot
// write in it", and the scenarios "A server that could not write its record"
// and "No part of a record is left".
//
// Interface (review round 1):
// - chatServerRuns answers null when this user cannot write <dir>/servers
//   (fs.accessSync(folder, W_OK)), and when there is a <pid>.json.part whose
//   pid (from the file name) runs.
// - recordServerStart writes <pid>.json.part and renames it to <pid>.json.
//   When a step throws, it removes its part (ignoring errors), then tries to
//   write <pid>.json directly as {"chat":null,"pid","startedAt"}, and answers
//   false.
// - At each start it removes every <n>.json.part and every <n>.json whose pid
//   n does not run (for a record that cannot be read, the pid comes from the
//   name); it keeps a part whose pid runs and its own pid's files.
//
// Scratch folders under <repo>/.tmp; whether a process runs is injected.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { scratch, repoRoot } from './helpers/procs.js';

const load = () => import(pathToFileURL(path.join(repoRoot, 'core', 'copilot-starts.js')).href);
const T = { timeout: 20_000 };
const NOT_AS_ROOT = { ...T, skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'needs a user that file modes bind (not root, not Windows)' : false };

const CHAT_1 = '1a2b3c4d-1f2a-4c3d-9e8f-0a1b2c3d4e5f';
const CHAT_2 = '2b3c4d5e-6a7b-4c8d-9e0f-1a2b3c4d5e6f';
const T0 = 1_800_000_000_000;
const OWN = 4242;

function copilotFolder(t) {
  const s = scratch(t, 'issue119-review1-');
  const dir = path.join(s.dir, 'home', '.heyfleet', 'copilot');
  const servers = path.join(dir, 'servers');
  fs.mkdirSync(servers, { recursive: true });
  return { s, dir, servers };
}

const alive = (...pids) => {
  const live = new Set(pids);
  return (pid) => live.has(pid);
};
const list = (dir) => fs.readdirSync(dir).sort();
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const put = (servers, name, record) =>
  fs.writeFileSync(path.join(servers, name), typeof record === 'string' ? record : JSON.stringify(record));

// Runs body with servers/ at mode 0500, and puts 0700 back after, pass or fail
// (before the scratch folder is removed).
async function readOnly(servers, body) {
  fs.chmodSync(servers, 0o500);
  try {
    return await body();
  } finally {
    fs.chmodSync(servers, 0o700);
  }
}

// ============================================================ a folder this user cannot write

test('chatServerRuns: null when this user cannot write servers/, also when it is empty', NOT_AS_ROOT, async (t) => {
  const { chatServerRuns } = await load();
  const w = copilotFolder(t);
  await readOnly(w.servers, () => {
    assert.equal(chatServerRuns(w.dir, CHAT_1, { isAlive: alive() }), null);
  });
  assert.equal(chatServerRuns(w.dir, CHAT_1, { isAlive: alive() }), false, 'the contrast: the same folder, writable');
});

test('chatServerRuns: null when this user cannot write servers/ and it holds only another chat\'s running record', NOT_AS_ROOT, async (t) => {
  const { chatServerRuns } = await load();
  const w = copilotFolder(t);
  put(w.servers, '200.json', { chat: CHAT_2, pid: 200, startedAt: T0 });
  await readOnly(w.servers, () => {
    assert.equal(chatServerRuns(w.dir, CHAT_1, { isAlive: alive(200) }), null);
  });
  assert.equal(chatServerRuns(w.dir, CHAT_1, { isAlive: alive(200) }), false, 'the contrast: writable');
});

// ============================================================ a part file

test('chatServerRuns: null when a <pid>.json.part names a process that runs (a writer at work, or one that failed)', T, async (t) => {
  const { chatServerRuns } = await load();
  const w = copilotFolder(t);
  put(w.servers, '300.json.part', '{"chat": "' + CHAT_1);
  assert.equal(chatServerRuns(w.dir, CHAT_1, { isAlive: alive(300) }), null, 'a running writer');
  assert.equal(chatServerRuns(w.dir, CHAT_1, { isAlive: alive() }), false, 'the contrast: its process ended');
});

test('chatServerRuns: a running part is judged by the pid in its name, whatever is in it', T, async (t) => {
  const { chatServerRuns } = await load();
  const w = copilotFolder(t);
  put(w.servers, '300.json.part', JSON.stringify({ chat: CHAT_2, pid: 999, startedAt: T0 }));
  assert.equal(chatServerRuns(w.dir, CHAT_1, { isAlive: alive(300) }), null, 'pid 300 from the name runs');
  assert.equal(chatServerRuns(w.dir, CHAT_1, { isAlive: alive(999) }), false, 'pid 999 inside does not count');
});

// ============================================================ a write that fails

test('recordServerStart: when the rename fails and the fallback fails too (<pid>.json is a folder), no part is left and it answers false', T, async (t) => {
  const { recordServerStart } = await load();
  const w = copilotFolder(t);
  fs.mkdirSync(path.join(w.servers, `${OWN}.json`));
  let out;
  assert.doesNotThrow(() => { out = recordServerStart(w.dir, { chat: CHAT_1, pid: OWN, now: T0, isAlive: alive(OWN) }); });
  assert.equal(out, false);
  assert.ok(!list(w.servers).includes(`${OWN}.json.part`), `no part left: ${JSON.stringify(list(w.servers))}`);
  assert.deepEqual(list(w.servers).filter((name) => name.endsWith('.part')), [], 'no part file at all');
});

test('recordServerStart: when the first write fails (<pid>.json.part is a folder), <pid>.json holds a record with no chat, and it answers false', T, async (t) => {
  const { recordServerStart, chatServerRuns } = await load();
  const w = copilotFolder(t);
  fs.mkdirSync(path.join(w.servers, `${OWN}.json.part`));
  let out;
  assert.doesNotThrow(() => { out = recordServerStart(w.dir, { chat: CHAT_1, pid: OWN, now: T0, isAlive: alive(OWN) }); });
  assert.equal(out, false);
  const record = read(path.join(w.servers, `${OWN}.json`));
  assert.deepEqual(record, { chat: null, pid: OWN, startedAt: T0 });
  assert.deepEqual(Object.keys(record).sort(), ['chat', 'pid', 'startedAt']);
  assert.equal(chatServerRuns(w.dir, CHAT_1, { isAlive: alive(OWN) }), null, 'the readers cannot tell');
  assert.equal(chatServerRuns(w.dir, CHAT_2, { isAlive: alive(OWN) }), null, 'for any chat');
});

test('recordServerStart: a write that succeeds leaves no part file', T, async (t) => {
  const { recordServerStart } = await load();
  const w = copilotFolder(t);
  assert.equal(recordServerStart(w.dir, { chat: CHAT_1, pid: OWN, now: T0, isAlive: alive(OWN) }), true);
  assert.deepEqual(list(w.servers), [`${OWN}.json`]);
});

// ============================================================ the sweep at each start

test('recordServerStart sweeps: an abandoned part of an ended process goes, a part of a running process stays', T, async (t) => {
  const { recordServerStart } = await load();
  const w = copilotFolder(t);
  put(w.servers, '100.json.part', '{"chat": "' + CHAT_2);
  put(w.servers, '200.json.part', '{"chat": "' + CHAT_2);
  assert.equal(recordServerStart(w.dir, { chat: CHAT_1, pid: OWN, now: T0, isAlive: alive(OWN, 200) }), true);
  assert.deepEqual(list(w.servers), ['200.json.part', `${OWN}.json`]);
  assert.equal(fs.readFileSync(path.join(w.servers, '200.json.part'), 'utf8'), '{"chat": "' + CHAT_2, 'the live writer\'s part is left as it was');
});

test('recordServerStart sweeps: a record that cannot be read goes when the pid in its name does not run, and stays when it runs', T, async (t) => {
  const { recordServerStart } = await load();
  const w = copilotFolder(t);
  put(w.servers, '300.json', 'not json at all');
  put(w.servers, '400.json', '{"chat": ');
  assert.equal(recordServerStart(w.dir, { chat: CHAT_1, pid: OWN, now: T0, isAlive: alive(OWN, 400) }), true);
  assert.deepEqual(list(w.servers), ['400.json', `${OWN}.json`]);
});

test('recordServerStart sweeps: its own pid\'s old part and record are replaced, not swept, even if its pid is not seen as running', T, async (t) => {
  const { recordServerStart } = await load();
  const w = copilotFolder(t);
  put(w.servers, `${OWN}.json`, { chat: CHAT_2, pid: OWN, startedAt: T0 - 9000 });
  put(w.servers, `${OWN}.json.part`, '{"chat": ');
  assert.equal(recordServerStart(w.dir, { chat: CHAT_1, pid: OWN, now: T0, isAlive: alive() }), true);
  assert.deepEqual(list(w.servers), [`${OWN}.json`]);
  assert.deepEqual(read(path.join(w.servers, `${OWN}.json`)), { chat: CHAT_1, pid: OWN, startedAt: T0 });
});
