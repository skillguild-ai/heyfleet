// Tests of the start records of the Copilot tool server, core/copilot-starts.js:
// STARTS_FOLDER, recordServerStart, chatServerRuns, processRuns.
//
// Requirement: openspec/changes/copilot-says-when-its-tools-did-not-start
// (specs/harness-plugins/spec.md "Copilot says when it did not start Heyfleet's
// tools in a chat", and design.md "How it works"): one file per server,
// <Heyfleet's Copilot folder>/servers/<pid>.json = {"chat","pid","startedAt"}
// (chat null when Copilot gave no chat id), nothing else in it; the records
// whose process no longer runs are removed before the write; the Copilot
// folder itself is never created; a record that cannot be written changes
// nothing else. chatServerRuns answers true (a record of that chat whose
// process runs), false (the folder was read and there is none) or null (the
// folder is missing or cannot be read, or a record with no chat names a
// process that runs). Records that cannot be read count as no record, and
// records of other chats change nothing. A process runs when kill(pid, 0)
// succeeds or fails with EPERM.
//
// Expected values are written out here. Folders are scratch folders under
// <repo>/.tmp; whether a process runs is injected (isAlive), except in the
// tests of processRuns and of the defaults.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { scratch, repoRoot } from './helpers/procs.js';

const load = () => import(pathToFileURL(path.join(repoRoot, 'core', 'copilot-starts.js')).href);
const T = { timeout: 20_000 };

// Chat ids are UUIDs in Copilot; made up here.
const CHAT_1 = '1a2b3c4d-1f2a-4c3d-9e8f-0a1b2c3d4e5f';
const CHAT_2 = '2b3c4d5e-6a7b-4c8d-9e0f-1a2b3c4d5e6f';
const T0 = 1_800_000_000_000;

// A home with Heyfleet's Copilot folder in it (and nothing else).
function copilotFolder(t, { make = true } = {}) {
  const s = scratch(t, 'issue119-starts-');
  const home = path.join(s.dir, 'home');
  const dir = path.join(home, '.heyfleet', 'copilot');
  fs.mkdirSync(make ? dir : home, { recursive: true });
  return { s, home, dir, servers: path.join(dir, 'servers') };
}

// Writes a record file by hand, in the format the spec gives.
function writeRecord(servers, name, record) {
  fs.mkdirSync(servers, { recursive: true });
  const text = typeof record === 'string' ? record : JSON.stringify(record);
  fs.writeFileSync(path.join(servers, name), text);
}

const alive = (...pids) => {
  const live = new Set(pids);
  return (pid) => live.has(pid);
};

const list = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// The pid of a process that has ended.
function deadPid() {
  const r = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.equal(r.status, 0, 'set-up: the short child ran');
  assert.ok(Number.isInteger(r.pid) && r.pid > 0, 'set-up: it had a pid');
  return r.pid;
}

// ============================================================ STARTS_FOLDER

test('STARTS_FOLDER is servers', T, async () => {
  const { STARTS_FOLDER } = await load();
  assert.equal(STARTS_FOLDER, 'servers');
});

// ============================================================ recordServerStart

test('recordServerStart writes servers/<pid>.json with exactly chat, pid and startedAt, and answers true', T, async (t) => {
  const { recordServerStart } = await load();
  const w = copilotFolder(t);
  assert.equal(recordServerStart(w.dir, { chat: CHAT_1, pid: 4242, now: T0, isAlive: alive() }), true);
  assert.deepEqual(list(w.dir), ['servers']);
  assert.deepEqual(list(w.servers), ['4242.json']);
  const record = read(path.join(w.servers, '4242.json'));
  assert.deepEqual(record, { chat: CHAT_1, pid: 4242, startedAt: T0 });
  assert.deepEqual(Object.keys(record).sort(), ['chat', 'pid', 'startedAt'], 'nothing else in it');
});

test('recordServerStart: the record file is 0600 and a folder it made is 0700', { ...T, skip: process.platform === 'win32' }, async (t) => {
  const { recordServerStart } = await load();
  const w = copilotFolder(t);
  assert.equal(recordServerStart(w.dir, { chat: CHAT_1, pid: 4242, now: T0, isAlive: alive() }), true);
  assert.equal(fs.statSync(w.servers).mode & 0o777, 0o700, 'servers/');
  assert.equal(fs.statSync(path.join(w.servers, '4242.json')).mode & 0o777, 0o600, 'the record');
});

test('recordServerStart: chat is null when no chat id is given, or it is not a non-empty string', T, async (t) => {
  const { recordServerStart } = await load();
  const w = copilotFolder(t);
  const cases = [['no chat key', {}], ['undefined', { chat: undefined }], ['null', { chat: null }], ['empty', { chat: '' }], ['a number', { chat: 42 }], ['an object', { chat: { id: CHAT_1 } }]];
  let pid = 5000;
  for (const [what, opts] of cases) {
    pid += 1;
    assert.equal(recordServerStart(w.dir, { ...opts, pid, now: T0, isAlive: () => true }), true, what);
    assert.deepEqual(read(path.join(w.servers, `${pid}.json`)), { chat: null, pid, startedAt: T0 }, what);
  }
});

test('recordServerStart with no options at all writes a record of this process with chat null', T, async (t) => {
  const { recordServerStart } = await load();
  const w = copilotFolder(t);
  const before = Date.now();
  assert.equal(recordServerStart(w.dir), true);
  const after = Date.now();
  const record = read(path.join(w.servers, `${process.pid}.json`));
  assert.equal(record.chat, null);
  assert.equal(record.pid, process.pid);
  assert.ok(record.startedAt >= before && record.startedAt <= after, `startedAt ${record.startedAt} is now`);
});

test('recordServerStart defaults pid to this process and now to the clock', T, async (t) => {
  const { recordServerStart } = await load();
  const w = copilotFolder(t);
  const before = Date.now();
  assert.equal(recordServerStart(w.dir, { chat: CHAT_2 }), true);
  const after = Date.now();
  assert.deepEqual(list(w.servers), [`${process.pid}.json`]);
  const record = read(path.join(w.servers, `${process.pid}.json`));
  assert.equal(record.chat, CHAT_2);
  assert.equal(record.pid, process.pid);
  assert.ok(Number.isFinite(record.startedAt) && record.startedAt >= before && record.startedAt <= after, `startedAt ${record.startedAt} is now`);
});

test('recordServerStart removes the records whose process does not run, and keeps those that run', T, async (t) => {
  const { recordServerStart } = await load();
  const w = copilotFolder(t);
  writeRecord(w.servers, '100.json', { chat: CHAT_1, pid: 100, startedAt: T0 - 5000 });
  writeRecord(w.servers, '200.json', { chat: CHAT_2, pid: 200, startedAt: T0 - 4000 });
  writeRecord(w.servers, '300.json', { chat: null, pid: 300, startedAt: T0 - 3000 });
  writeRecord(w.servers, '400.json', { chat: null, pid: 400, startedAt: T0 - 2000 });
  const asked = [];
  const isAlive = (pid) => {
    asked.push(pid);
    return pid === 200 || pid === 400;
  };
  assert.equal(recordServerStart(w.dir, { chat: CHAT_1, pid: 4242, now: T0, isAlive }), true);
  assert.deepEqual(list(w.servers), ['200.json', '400.json', '4242.json']);
  assert.deepEqual(read(path.join(w.servers, '200.json')), { chat: CHAT_2, pid: 200, startedAt: T0 - 4000 }, 'a live record is left as it was');
  assert.deepEqual(read(path.join(w.servers, '4242.json')), { chat: CHAT_1, pid: 4242, startedAt: T0 });
  for (const pid of [100, 200, 300, 400]) assert.ok(asked.includes(pid), `asked about ${pid}: ${JSON.stringify(asked)}`);
});

test('recordServerStart replaces an old record of the same pid', T, async (t) => {
  const { recordServerStart } = await load();
  const w = copilotFolder(t);
  writeRecord(w.servers, '4242.json', { chat: CHAT_2, pid: 4242, startedAt: T0 - 9000 });
  assert.equal(recordServerStart(w.dir, { chat: CHAT_1, pid: 4242, now: T0, isAlive: () => true }), true);
  assert.deepEqual(list(w.servers), ['4242.json']);
  assert.deepEqual(read(path.join(w.servers, '4242.json')), { chat: CHAT_1, pid: 4242, startedAt: T0 });
});

test('recordServerStart with no Copilot folder answers false and creates nothing', T, async (t) => {
  const { recordServerStart } = await load();
  const w = copilotFolder(t, { make: false });
  assert.equal(recordServerStart(w.dir, { chat: CHAT_1, pid: 4242, now: T0, isAlive: alive() }), false);
  assert.deepEqual(list(w.home), [], 'nothing under home: no .heyfleet');
  assert.equal(fs.existsSync(w.dir), false);
});

test('recordServerStart never throws: a Copilot folder that is a file, servers that is a file, no folder given, an isAlive that throws', T, async (t) => {
  const { recordServerStart } = await load();

  const asFile = copilotFolder(t, { make: false });
  fs.mkdirSync(path.dirname(asFile.dir), { recursive: true });
  fs.writeFileSync(asFile.dir, 'not a folder');
  let out;
  assert.doesNotThrow(() => { out = recordServerStart(asFile.dir, { chat: CHAT_1, pid: 4242, now: T0, isAlive: alive() }); });
  assert.equal(out, false, 'the Copilot folder is a file');
  assert.equal(fs.readFileSync(asFile.dir, 'utf8'), 'not a folder', 'the file is left as it was');

  const serversFile = copilotFolder(t);
  fs.writeFileSync(serversFile.servers, 'not a folder');
  assert.doesNotThrow(() => { out = recordServerStart(serversFile.dir, { chat: CHAT_1, pid: 4242, now: T0, isAlive: alive() }); });
  assert.equal(out, false, 'servers is a file');
  assert.equal(fs.readFileSync(serversFile.servers, 'utf8'), 'not a folder', 'servers is left as it was');

  for (const dir of [undefined, null, '', 42]) {
    assert.doesNotThrow(() => { out = recordServerStart(dir, { chat: CHAT_1, pid: 4242, now: T0, isAlive: alive() }); }, JSON.stringify(dir));
    assert.equal(out, false, `no folder: ${JSON.stringify(dir)}`);
  }

  const throwing = copilotFolder(t);
  writeRecord(throwing.servers, '100.json', { chat: CHAT_2, pid: 100, startedAt: T0 });
  assert.doesNotThrow(() => {
    out = recordServerStart(throwing.dir, { chat: CHAT_1, pid: 4242, now: T0, isAlive: () => { throw new Error('ps failed'); } });
  });
  assert.equal(typeof out, 'boolean', 'still answers true or false');
});

// ============================================================ chatServerRuns

test('chatServerRuns: true for a record of that chat whose process runs', T, async (t) => {
  const { chatServerRuns } = await load();
  const w = copilotFolder(t);
  writeRecord(w.servers, '4242.json', { chat: CHAT_1, pid: 4242, startedAt: T0 });
  assert.equal(chatServerRuns(w.dir, CHAT_1, { isAlive: alive(4242) }), true);
});

test('chatServerRuns: true also beside other records, dead ones of the same chat and records that cannot be read', T, async (t) => {
  const { chatServerRuns } = await load();
  const w = copilotFolder(t);
  writeRecord(w.servers, '100.json', { chat: CHAT_1, pid: 100, startedAt: T0 - 9000 });
  writeRecord(w.servers, '200.json', { chat: CHAT_2, pid: 200, startedAt: T0 });
  writeRecord(w.servers, '300.json', '{"chat": "broken');
  writeRecord(w.servers, '4242.json', { chat: CHAT_1, pid: 4242, startedAt: T0 });
  assert.equal(chatServerRuns(w.dir, CHAT_1, { isAlive: alive(200, 4242) }), true);
});

test('chatServerRuns: false for an empty servers folder', T, async (t) => {
  const { chatServerRuns } = await load();
  const w = copilotFolder(t);
  fs.mkdirSync(w.servers);
  assert.equal(chatServerRuns(w.dir, CHAT_1, { isAlive: alive() }), false);
});

test('chatServerRuns: false when only another chat has a running server (records of other chats change nothing)', T, async (t) => {
  const { chatServerRuns } = await load();
  const w = copilotFolder(t);
  writeRecord(w.servers, '200.json', { chat: CHAT_2, pid: 200, startedAt: T0 });
  assert.equal(chatServerRuns(w.dir, CHAT_1, { isAlive: alive(200) }), false);
  assert.equal(chatServerRuns(w.dir, CHAT_2, { isAlive: alive(200) }), true, 'the contrast: the other chat');
});

test('chatServerRuns: false when the record of that chat names a process that does not run', T, async (t) => {
  const { chatServerRuns } = await load();
  const w = copilotFolder(t);
  writeRecord(w.servers, '100.json', { chat: CHAT_1, pid: 100, startedAt: T0 });
  assert.equal(chatServerRuns(w.dir, CHAT_1, { isAlive: alive() }), false);
});

test('chatServerRuns: a record that cannot be read or parsed counts as no record', T, async (t) => {
  const { chatServerRuns } = await load();
  const unreadable = [
    ['truncated JSON', '{"chat": "' + CHAT_1 + '", "pid": 42'],
    ['not JSON', 'pid=4242 chat=' + CHAT_1],
    ['empty', ''],
    ['JSON null', 'null'],
    ['a list', JSON.stringify([CHAT_1, 4242])],
    ['no pid', JSON.stringify({ chat: CHAT_1, startedAt: T0 })],
  ];
  for (const [what, text] of unreadable) {
    const w = copilotFolder(t);
    writeRecord(w.servers, '4242.json', text);
    let out;
    assert.doesNotThrow(() => { out = chatServerRuns(w.dir, CHAT_1, { isAlive: () => true }); }, what);
    assert.equal(out, false, what);
  }
});

test('chatServerRuns: null when a record with no chat names a process that runs (it cannot tell)', T, async (t) => {
  const { chatServerRuns } = await load();
  const w = copilotFolder(t);
  writeRecord(w.servers, '300.json', { chat: null, pid: 300, startedAt: T0 });
  writeRecord(w.servers, '200.json', { chat: CHAT_2, pid: 200, startedAt: T0 });
  assert.equal(chatServerRuns(w.dir, CHAT_1, { isAlive: alive(200, 300) }), null);
});

test('chatServerRuns: a record with no chat whose process does not run changes nothing', T, async (t) => {
  const { chatServerRuns } = await load();
  const w = copilotFolder(t);
  writeRecord(w.servers, '300.json', { chat: null, pid: 300, startedAt: T0 });
  assert.equal(chatServerRuns(w.dir, CHAT_1, { isAlive: alive() }), false);
});

test('chatServerRuns: a running server of that chat answers true even beside a running record with no chat', T, async (t) => {
  const { chatServerRuns } = await load();
  const w = copilotFolder(t);
  writeRecord(w.servers, '300.json', { chat: null, pid: 300, startedAt: T0 });
  writeRecord(w.servers, '4242.json', { chat: CHAT_1, pid: 4242, startedAt: T0 });
  assert.equal(chatServerRuns(w.dir, CHAT_1, { isAlive: alive(300, 4242) }), true);
});

test('chatServerRuns: null when the servers folder is missing, is a file, or the Copilot folder is missing', T, async (t) => {
  const { chatServerRuns } = await load();
  const noServers = copilotFolder(t);
  assert.equal(chatServerRuns(noServers.dir, CHAT_1, { isAlive: alive() }), null, 'no servers folder');
  assert.deepEqual(list(noServers.dir), [], 'and none is made');

  const asFile = copilotFolder(t);
  fs.writeFileSync(asFile.servers, 'not a folder');
  assert.equal(chatServerRuns(asFile.dir, CHAT_1, { isAlive: alive() }), null, 'servers is a file');

  const noDir = copilotFolder(t, { make: false });
  assert.equal(chatServerRuns(noDir.dir, CHAT_1, { isAlive: alive() }), null, 'no Copilot folder');
  assert.deepEqual(list(noDir.home), [], 'and nothing is made');
});

test('chatServerRuns writes nothing: it does not remove dead records', T, async (t) => {
  const { chatServerRuns } = await load();
  const w = copilotFolder(t);
  writeRecord(w.servers, '100.json', { chat: CHAT_1, pid: 100, startedAt: T0 });
  writeRecord(w.servers, '300.json', 'broken');
  assert.equal(chatServerRuns(w.dir, CHAT_1, { isAlive: alive() }), false);
  assert.deepEqual(list(w.servers), ['100.json', '300.json']);
});

test('chatServerRuns with the default isAlive: this process runs, an ended one does not', T, async (t) => {
  const { chatServerRuns } = await load();
  const w = copilotFolder(t);
  const gone = deadPid();
  writeRecord(w.servers, `${gone}.json`, { chat: CHAT_2, pid: gone, startedAt: T0 });
  writeRecord(w.servers, `${process.pid}.json`, { chat: CHAT_1, pid: process.pid, startedAt: T0 });
  assert.equal(chatServerRuns(w.dir, CHAT_1), true, 'this process');
  assert.equal(chatServerRuns(w.dir, CHAT_2), false, 'an ended process');
});

test('chatServerRuns together with recordServerStart: a recorded chat runs, another does not', T, async (t) => {
  const { chatServerRuns, recordServerStart } = await load();
  const w = copilotFolder(t);
  assert.equal(recordServerStart(w.dir, { chat: CHAT_1, pid: 4242, now: T0, isAlive: alive() }), true);
  assert.equal(chatServerRuns(w.dir, CHAT_1, { isAlive: alive(4242) }), true);
  assert.equal(chatServerRuns(w.dir, CHAT_2, { isAlive: alive(4242) }), false);
  assert.equal(chatServerRuns(w.dir, CHAT_1, { isAlive: alive() }), false, 'once its process ended');
});

// ============================================================ processRuns

test('processRuns: true for this process and for pid 1 (EPERM counts as running), false for an ended process', T, async () => {
  const { processRuns } = await load();
  assert.equal(processRuns(process.pid), true, 'this process');
  if (process.platform !== 'win32') assert.equal(processRuns(1), true, 'pid 1: kill(1, 0) succeeds or fails with EPERM');
  assert.equal(processRuns(deadPid()), false, 'an ended process');
});
