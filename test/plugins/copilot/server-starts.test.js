// Tests of the start record that the Copilot plugin's tool server writes for
// its own chat (plugins/copilot/scripts/server.js startCopilotToolServer), and
// of the waker's check wired through core/copilot-server.js.
//
// Requirement: openspec/changes/copilot-says-when-its-tools-did-not-start,
// specs/harness-plugins/spec.md "Copilot says when it did not start Heyfleet's
// tools in a chat", and design.md "The record" and "The waker": when the
// server starts with its off-switch on, it writes
// <home>/.heyfleet/copilot/servers/<pid>.json = {"chat","pid","startedAt"}
// (chat from COPILOT_AGENT_SESSION_ID, null when there is none) before its
// other work, and removes the records whose process no longer runs. Off: no
// record. It writes the record only once Heyfleet is set up for Copilot
// (identity.json and config.json are there): a server that is not set up
// creates no files, and never <home>/.heyfleet/copilot. A record that
// cannot be written changes nothing else of the server. The waker of the
// server asks, by default, whether a server of the woken chat runs, from
// these records, after checkAfterMs.
//
// The spawn guard of server-helpers.js is on in this file: no program runs,
// except the one short child below that gives the pid of an ended process.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { waitFor, sleep } from '../../core/helpers/procs.js';
import { notSetUp } from '../../core/helpers/not-set-up.js';
import { TOOL_NAMES } from '../codex/helpers.js';
import { CHAT_1, CHAT_2, cliAncestry, copilotDir, setIdentity, listTree } from './helpers.js';
import { logRecorder } from './waker-helpers.js';
import { realSpawn, gateWith, copilotWorld, copilotHome, googleFor, homeState, withServers } from './server-helpers.js';

const T = { timeout: 60_000 };
// Since GitHub Copilot shows its pages again (2026-12-27), its server lists the
// three choice tools and the three panel tools beside the five, once the app
// turns the server on, as in server.test.js.
const ON_TOOLS = [...TOOL_NAMES, 'choice_press', 'choice_state', 'open_panel', 'panel_change', 'panel_state', 'show_choice'].sort();

const noServerLine = (name, chat) =>
  `heyfleet: wake for ${name} sent to chat ${chat}, but Copilot did not start Heyfleet in that chat; its notices stay unread for inbox`;

const serversOf = (home) => path.join(copilotDir(home), 'servers');
const list = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// The pid of a process that has ended (the real spawn, past the guard).
async function deadPid() {
  const child = realSpawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  const pid = child.pid;
  await new Promise((resolve) => child.once('close', resolve));
  assert.ok(Number.isInteger(pid) && pid > 0, 'set-up: the short child had a pid');
  return pid;
}

// A set-up home whose lease is free, so a server's mailroom takes it.
function freeWorld(t) {
  const w = copilotWorld(t, 'issue119-srv-');
  return w;
}

// ============================================================ the record

test('on, with COPILOT_AGENT_SESSION_ID: a record of that chat and the server\'s pid, written by the time the server has started', T, async (t) => {
  const w = freeWorld(t);
  w.ctx.lease.release();
  const before = Date.now();
  await withServers(async (open) => {
    const { server } = await open({ home: w.b.home, google: w.google, env: { COPILOT_AGENT_SESSION_ID: CHAT_1 }, pid: 4242 });
    const after = Date.now();
    assert.equal(server.on, true);
    assert.deepEqual(list(serversOf(w.b.home)), ['4242.json']);
    const record = read(path.join(serversOf(w.b.home), '4242.json'));
    assert.deepEqual(Object.keys(record).sort(), ['chat', 'pid', 'startedAt'], 'nothing else in it');
    assert.equal(record.chat, CHAT_1);
    assert.equal(record.pid, 4242);
    assert.ok(record.startedAt >= before && record.startedAt <= after, `startedAt ${record.startedAt} is the start`);
  });
});

test('on, with no pid given: the record names this process', T, async (t) => {
  const w = freeWorld(t);
  w.ctx.lease.release();
  await withServers(async (open) => {
    await open({ home: w.b.home, google: w.google, env: { COPILOT_AGENT_SESSION_ID: CHAT_2 } });
    assert.deepEqual(list(serversOf(w.b.home)), [`${process.pid}.json`]);
    const record = read(path.join(serversOf(w.b.home), `${process.pid}.json`));
    assert.equal(record.chat, CHAT_2);
    assert.equal(record.pid, process.pid);
  });
});

test('on, with no COPILOT_AGENT_SESSION_ID (or an empty one): a record with chat null', T, async (t) => {
  for (const env of [{}, { COPILOT_AGENT_SESSION_ID: '' }]) {
    const w = freeWorld(t);
    w.ctx.lease.release();
    await withServers(async (open) => {
      await open({ home: w.b.home, google: w.google, env, pid: 4243 });
      const record = read(path.join(serversOf(w.b.home), '4243.json'));
      assert.equal(record.chat, null, JSON.stringify(env));
      assert.equal(record.pid, 4243);
    });
  }
});

test('on: the records of ended servers are removed, those of running ones kept', T, async (t) => {
  const w = freeWorld(t);
  w.ctx.lease.release();
  const servers = serversOf(w.b.home);
  fs.mkdirSync(servers, { recursive: true });
  const gone = await deadPid();
  fs.writeFileSync(path.join(servers, `${gone}.json`), JSON.stringify({ chat: CHAT_2, pid: gone, startedAt: Date.now() - 60_000 }));
  fs.writeFileSync(path.join(servers, `${process.pid}.json`), JSON.stringify({ chat: CHAT_2, pid: process.pid, startedAt: Date.now() - 60_000 }));
  await withServers(async (open) => {
    await open({ home: w.b.home, google: w.google, env: { COPILOT_AGENT_SESSION_ID: CHAT_1 }, pid: 4244 });
    assert.deepEqual(list(servers), [`${process.pid}.json`, '4244.json'].sort());
  });
});

test('off: no record and nothing written, also with COPILOT_AGENT_SESSION_ID', T, async (t) => {
  const w = freeWorld(t);
  w.ctx.lease.release();
  w.store.close();
  const env = { COPILOT_AGENT_SESSION_ID: CHAT_1 };
  for (const [why, gate] of [
    ['gate false', () => false],
    ['an ORCA_ variable', null],
    ['the copilot command line', await gateWith(cliAncestry)],
  ]) {
    const before = homeState(w.b.home);
    await withServers(async (open) => {
      const one = await open({
        home: w.b.home, google: w.google, label: why, pid: 4245,
        env: why === 'an ORCA_ variable' ? { ...env, ORCA_PANE_KEY: 'x' } : env,
        ...(gate ? { gate } : {}),
      });
      assert.equal(one.server.on, false, why);
      await sleep(100);
    });
    assert.equal(fs.existsSync(serversOf(w.b.home)), false, `${why}: no servers folder`);
    assert.deepEqual(homeState(w.b.home), before, `${why}: home unchanged`);
  }
});

test('on, with no Copilot folder: no record, and nothing created; the server still answers not set up', T, async (t) => {
  const w = freeWorld(t);
  const bare = path.join(w.s.dir, 'bare');
  fs.mkdirSync(bare);
  await withServers(async (open) => {
    const { server, client, close } = await open({ home: bare, google: googleFor(), env: { COPILOT_AGENT_SESSION_ID: CHAT_1 }, pid: 4246 });
    assert.equal(server.on, true);
    await client.initialize();
    const result = await client.call('whoami', {});
    assert.equal(result.isError, true);
    assert.equal(result.content.map((c) => c.text).join(''), notSetUp('copilot'));
    await close();
  });
  assert.deepEqual(listTree(bare), [], 'nothing under home');
});

// The spec: a tool server that is not set up creates no files; the record is
// written only once identity.json and config.json are both there.
test('on, but not set up (only the Copilot folder, or only one of identity.json and config.json): no record, nothing created, the server answers not set up', T, async (t) => {
  const w = freeWorld(t);
  const onlyFolder = path.join(w.s.dir, 'only-folder');
  fs.mkdirSync(copilotDir(onlyFolder), { recursive: true });
  const noConfig = copilotHome(w.s, 'no-config');
  fs.rmSync(path.join(noConfig.dir, 'config.json'));
  const noIdentity = copilotHome(w.s, 'no-identity');
  fs.rmSync(path.join(noIdentity.dir, 'identity.json'));
  for (const [name, home] of [['only the Copilot folder', onlyFolder], ['no config.json', noConfig.home], ['no identity.json', noIdentity.home]]) {
    const before = homeState(home);
    await withServers(async (open) => {
      const { server, client, close } = await open({ home, google: googleFor(), label: name, env: { COPILOT_AGENT_SESSION_ID: CHAT_1 }, pid: 4247 });
      assert.equal(server.on, true, `${name}: on`);
      assert.equal(server.mailroom, null, `${name}: no mailroom`);
      await client.initialize();
      const result = await client.call('whoami', {});
      assert.equal(result.isError, true, name);
      assert.equal(result.content.map((c) => c.text).join(''), notSetUp('copilot'), name);
      await close();
    });
    assert.equal(fs.existsSync(serversOf(home)), false, `${name}: no servers folder`);
    assert.deepEqual(homeState(home), before, `${name}: nothing created`);
  }
});

test('a record that cannot be written (servers is a file) changes nothing else: the server is on with its tools and mailroom', T, async (t) => {
  const w = freeWorld(t);
  w.ctx.lease.release();
  fs.writeFileSync(serversOf(w.b.home), 'not a folder');
  await withServers(async (open) => {
    const { server, client } = await open({ home: w.b.home, google: w.google, env: { COPILOT_AGENT_SESSION_ID: CHAT_1 }, pid: 4248 });
    assert.equal(server.on, true);
    assert.ok(server.mailroom, 'a mailroom');
    await client.initialize();
    assert.deepEqual((await client.request('tools/list')).result.tools.map((x) => x.name).sort(), ON_TOOLS);
  });
  assert.equal(fs.readFileSync(serversOf(w.b.home), 'utf8'), 'not a folder', 'left as it was');
});

// ============================================================ the waker's check, wired through

test('serverRuns and checkAfterMs reach the waker: a sent wake and no server gives the line', T, async (t) => {
  const w = freeWorld(t);
  await setIdentity(w.store, CHAT_1, 'kq');
  await w.seed([{ n: 1, toBot: 'kq', wake: true }]);
  w.ctx.lease.release();
  const log = logRecorder();
  const asked = [];
  await withServers(async (open) => {
    const { sent } = await open({
      home: w.b.home, google: w.google, env: { COPILOT_AGENT_SESSION_ID: CHAT_2 },
      log: log.log, checkAfterMs: 50, serverRuns: (chat) => { asked.push(chat); return false; },
    });
    await waitFor(() => sent.length > 0, { timeoutMs: 20_000, what: 'the wake' });
    await waitFor(() => log.lines.some((l) => l.includes('did not start Heyfleet')), { timeoutMs: 10_000, what: 'the line' });
    assert.deepEqual(log.lines.filter((l) => l.includes('did not start Heyfleet')), [noServerLine('kq', CHAT_1)]);
    assert.deepEqual(asked, [CHAT_1]);
  });
});

for (const [what, env, line] of [
  ['another chat\'s server runs (this one\'s record names CHAT_2): the line', { COPILOT_AGENT_SESSION_ID: CHAT_2 }, true],
  ['the woken chat\'s own server runs (its record names CHAT_1): no line', { COPILOT_AGENT_SESSION_ID: CHAT_1 }, false],
  ['a server with no chat id runs: no line', {}, false],
]) {
  test(`the default serverRuns reads the start records: ${what}`, T, async (t) => {
    const w = freeWorld(t);
    await setIdentity(w.store, CHAT_1, 'kq');
    await w.seed([{ n: 1, toBot: 'kq', wake: true }]);
    w.ctx.lease.release();
    const log = logRecorder();
    await withServers(async (open) => {
      const { sent } = await open({ home: w.b.home, google: w.google, env, log: log.log, checkAfterMs: 50 });
      await waitFor(() => sent.length > 0, { timeoutMs: 20_000, what: 'the wake' });
      if (line) {
        await waitFor(() => log.lines.some((l) => l.includes('did not start Heyfleet')), { timeoutMs: 10_000, what: 'the line' });
        assert.deepEqual(log.lines.filter((l) => l.includes('did not start Heyfleet')), [noServerLine('kq', CHAT_1)]);
      } else {
        await sleep(500);
        assert.deepEqual(log.lines.filter((l) => l.includes('did not start Heyfleet')), [], JSON.stringify(log.lines));
      }
    });
  });
}
