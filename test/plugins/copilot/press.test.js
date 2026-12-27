// Tests of the press on a mailbox row in GitHub Copilot: core/copilot-app.js
// COPILOT_CHAT_LINK and copilotOpenChat({ run, platform, timeoutMs }), and the
// Copilot tool server (core/copilot-server.js startCopilotServer and
// plugins/copilot/scripts/server.js startCopilotToolServer) with `openChat`
// and `panelPress`.
// Written from the requirement and the public interface, not from the code
// (2026-12-26): spec chat-views "The panel of an app" (the main action of a
// held row is a press that opens that chat in the app, by the app's own means;
// a press on a row that no chat holds does nothing; the press is switched on
// for an app only after the live checks have seen it open the right chat;
// until then a press does nothing); design.md of the change
// hand-over-jobs-with-trust-per-friend, decisions 40, 43 and 44 and "Live
// checks, first round (2026-12-26)" (Copilot's candidate link
// `ghapp://sessions/<id>`, opened with /usr/bin/open, behind the switch
// PANEL_PRESS_ON.copilot; the chat is looked up when the press arrives). The
// switch was on after the second round of live checks, and is off again since
// Copilot draws no panel (both 2026-12-26); see the section of the tool server
// below.
//
// No real program is started and no real ghapp:// link is opened: `run` and
// `openChat` are stand-ins, and server-helpers.js, loaded first, replaces every
// way node:child_process starts a program by one that records the call and
// refuses it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnAttempts, STEADY, copilotWorld, withServers } from './server-helpers.js';
import { repoRoot } from '../../core/helpers/procs.js';
import { certs } from '../../core/helpers/messages.js';
import { TOKENS } from '../codex/helpers.js';
import { CHAT_1, CHAT_2, setIdentity } from './helpers.js';
import { sendRecorder } from './waker-helpers.js';

const T = { timeout: 60_000 };
const NOT_OPENED = /^Nothing was opened: /;

const loadApp = () => import(pathToFileURL(path.join(repoRoot, 'core', 'copilot-app.js')).href);
const loadCoreServer = () => import(pathToFileURL(path.join(repoRoot, 'core', 'copilot-server.js')).href);

const loadCoreToolServer = () => import(pathToFileURL(path.join(repoRoot, 'core', 'tool-server.js')).href);

// A stand-in for promisify(execFile): records each call; `answer` decides.
function runRecorder(answer = async () => ({ stdout: '', stderr: '' })) {
  const calls = [];
  const run = (file, args, options) => {
    calls.push([file, args, options]);
    return answer(file, args, options);
  };
  return { run, calls };
}

// A stand-in openChat: records each chat it is asked to open; answers `answer`.
function openRecorder(answer = true) {
  const calls = [];
  return {
    calls,
    openChat: async (chat) => {
      calls.push(chat);
      return answer;
    },
  };
}

// ============================================================ core/copilot-app.js

test('COPILOT_CHAT_LINK gives ghapp://sessions/<chat>', async () => {
  const { COPILOT_CHAT_LINK } = await loadApp();
  assert.equal(COPILOT_CHAT_LINK(CHAT_1), `ghapp://sessions/${CHAT_1}`);
  assert.equal(COPILOT_CHAT_LINK(CHAT_2), `ghapp://sessions/${CHAT_2}`);
});

test('copilotOpenChat: on a Mac, a chat id that is a UUID is opened once with /usr/bin/open and its ghapp link, no shell, a time limit, SIGKILL; true', async () => {
  const { copilotOpenChat } = await loadApp();
  const rec = runRecorder();
  const open = copilotOpenChat({ run: rec.run, platform: 'darwin' });
  assert.equal(typeof open, 'function');
  assert.equal(await open(CHAT_1), true);
  assert.equal(rec.calls.length, 1, 'run once');
  const [file, args, options] = rec.calls[0];
  assert.equal(file, '/usr/bin/open');
  assert.deepEqual(args, [`ghapp://sessions/${CHAT_1}`]);
  assert.equal(options?.shell, false, 'no shell');
  assert.equal(options?.killSignal, 'SIGKILL');
  assert.equal(options?.timeout, 10000, 'the default time limit');
});

test('copilotOpenChat: timeoutMs is the time limit given to run', async () => {
  const { copilotOpenChat } = await loadApp();
  const rec = runRecorder();
  assert.equal(await copilotOpenChat({ run: rec.run, platform: 'darwin', timeoutMs: 2500 })(CHAT_2), true);
  assert.equal(rec.calls.length, 1);
  assert.deepEqual(rec.calls[0][1], [`ghapp://sessions/${CHAT_2}`]);
  assert.equal(rec.calls[0][2]?.timeout, 2500);
});

test('copilotOpenChat: false when run rejects, and it does not throw', async () => {
  const { copilotOpenChat } = await loadApp();
  const rec = runRecorder(async () => {
    throw Object.assign(new Error('Command failed: /usr/bin/open'), { code: 1 });
  });
  assert.equal(await copilotOpenChat({ run: rec.run, platform: 'darwin' })(CHAT_1), false);
  assert.equal(rec.calls.length, 1, 'tried once, not again');
});

test('copilotOpenChat: false when run throws at once, and it does not throw', async () => {
  const { copilotOpenChat } = await loadApp();
  const calls = [];
  const run = (...args) => {
    calls.push(args);
    throw new Error('spawn EACCES');
  };
  assert.equal(await copilotOpenChat({ run, platform: 'darwin' })(CHAT_1), false);
  assert.equal(calls.length, 1);
});

for (const platform of ['linux', 'win32']) {
  test(`copilotOpenChat: on ${platform}, false and nothing runs`, async () => {
    const { copilotOpenChat } = await loadApp();
    const rec = runRecorder();
    assert.equal(await copilotOpenChat({ run: rec.run, platform })(CHAT_1), false);
    assert.deepEqual(rec.calls, []);
  });
}

const NOT_UUIDS = [
  ['a shell line', 'x; rm -rf ~'],
  ['an option', '-n'],
  ['a path', '../x'],
  ['a link', `ghapp://sessions/${CHAT_1}`],
  ['a UUID with a newline after it', `${CHAT_1}\n`],
  ['a UUID with a newline before it', `\n${CHAT_1}`],
  ['a UUID with a space', `${CHAT_1} `],
  ['a UUID with a second argument', `${CHAT_1} -a Calculator`],
  ['a UUID in braces', `{${CHAT_1}}`],
  ['a UUID one digit short', CHAT_1.slice(0, -1)],
  ['a UUID one digit long', `${CHAT_1}0`],
  ['a UUID with a letter that is not hex', `${CHAT_1.slice(0, -1)}g`],
  ['a UUID with no dashes', CHAT_1.replaceAll('-', '')],
  ['an empty text', ''],
  ['undefined', undefined],
  ['null', null],
  ['a number', 42],
  ['an object', { toString: () => CHAT_1 }],
];
for (const [what, chat] of NOT_UUIDS) {
  test(`copilotOpenChat: ${what} is no chat id: false and nothing runs`, async () => {
    const { copilotOpenChat } = await loadApp();
    const rec = runRecorder();
    assert.equal(await copilotOpenChat({ run: rec.run, platform: 'darwin' })(chat), false);
    assert.deepEqual(rec.calls, []);
  });
}

test('copilotOpenChat: platform omitted means this computer\'s platform', async () => {
  const { copilotOpenChat } = await loadApp();
  const rec = runRecorder();
  const mac = process.platform === 'darwin';
  assert.equal(await copilotOpenChat({ run: rec.run })(CHAT_1), mac);
  assert.equal(rec.calls.length, mac ? 1 : 0);
});

test('copilotOpenChat: with no options, a chat id that is no UUID gives false and starts no program', async () => {
  const { copilotOpenChat } = await loadApp();
  const open = copilotOpenChat();
  assert.equal(typeof open, 'function');
  for (const chat of ['x; rm -rf ~', '-n', '../x']) assert.equal(await open(chat), false, chat);
  assert.deepEqual(spawnAttempts.splice(0), [], 'no program started');
});

// ============================================================ the Copilot tool server

// GitHub Copilot draws no panel since 2026-12-26: a Copilot chat that the app
// brought back after its idle unload got no Heyfleet tool server while page
// tools were offered, and kept its tools when they were left out. So its
// server lists neither panel_state nor panel_change, and its press is off by
// default (PANEL_PRESS_ON.copilot false). Through MCP no press can arrive; the
// press itself is still checked below on core's tool server for `copilot`,
// whose tools are called in this process, with panelPress given explicitly.

const PANEL_TOOLS = ['open_panel', 'panel_change', 'panel_state'];
const UNKNOWN_TOOL = -32602;

// A set-up Copilot home where CHAT_1 holds kq/home; no chat holds the
// fallback, and qa/review is held by none.
async function pressHome(t, prefix) {
  const w = copilotWorld(t, prefix);
  await setIdentity(w.store, CHAT_1, 'kq');
  w.ctx.lease.release();
  return w;
}

// Over MCP, as the app calls: the panel's tools are unknown tools.
async function assertNoPanelOverMcp(client, where) {
  const names = (await client.request('tools/list')).result.tools.map((x) => x.name);
  for (const name of PANEL_TOOLS) assert.ok(!names.includes(name), `${where}: ${name} is not listed`);
  for (const [name, args] of [['panel_state', {}], ['panel_change', { action: 'open', mailbox: 'kq/home' }]]) {
    const reply = await client.request('tools/call', { name, arguments: args });
    assert.equal(reply.result, undefined, `${where}: ${name} gives no result: ${JSON.stringify(reply)}`);
    assert.equal(reply.error?.code, UNKNOWN_TOOL, `${where}: ${name} is an unknown tool: ${JSON.stringify(reply)}`);
  }
}

// core's tool server for `copilot` on the world's home, its tools called in
// this process (server.tools), as the panel would call them.
async function coreTools(openWith, w, label, options = {}) {
  const { startToolServer } = await loadCoreToolServer();
  const one = await openWith(
    ({ input, output }) =>
      startToolServer({
        harness: 'copilot', home: w.b.home, input, output, pubsub: w.google.client(label), tokens: TOKENS, certs,
        mailroom: STEADY, ...options,
      }),
    label,
  );
  assert.ok(one.server.tools, `${label}: set up, so the tools are there`);
  const state = async () => {
    const r = await one.server.tools.panel_state({}, {});
    assert.equal(r.status, 'ok', r.text);
    return r.structuredContent;
  };
  const press = async (mailbox) => {
    const r = await one.server.tools.panel_change({ action: 'open', mailbox }, {});
    const sc = r.structuredContent;
    assert.ok(sc && typeof sc === 'object', `panel_change has structuredContent: ${JSON.stringify(r)}`);
    return { result: sc.result, after: sc.state };
  };
  return { ...one, state, press };
}
const kqRow = (st) => st.mailboxes.find((r) => r.bot === 'kq' && r.name === 'home');

test('copilot server, as the app starts it, with the switch omitted and a stand-in openChat: no panel tool is listed, panel_state and panel_change are unknown tools, and the stand-in is never called', T, async (t) => {
  const w = await pressHome(t, 'copilot-press-default-stand-');
  const stand = openRecorder();
  await withServers(async (open) => {
    const { server, client } = await open({ home: w.b.home, google: w.google, openChat: stand.openChat });
    assert.equal(server.on, true, 'set-up: the server is on');
    await client.initialize();
    await assertNoPanelOverMcp(client, 'copilot server');
    assert.deepEqual(stand.calls, [], 'the stand-in openChat was not called');
  });
});

test('copilot server, as the app starts it, with the switch omitted and no openChat given: no press can arrive, and no program is started (no /usr/bin/open)', T, async (t) => {
  const w = await pressHome(t, 'copilot-press-default-');
  await withServers(async (open) => {
    const { client } = await open({ home: w.b.home, google: w.google });
    await client.initialize();
    await assertNoPanelOverMcp(client, 'copilot server');
    assert.deepEqual(spawnAttempts.splice(0), [], 'no program was started');
  });
});

test('core startCopilotServer with panelPress omitted and a stand-in openChat: no panel tool is listed, panel_change is an unknown tool, and the stand-in is never called', T, async (t) => {
  const w = await pressHome(t, 'copilot-press-core-default-');
  const stand = openRecorder();
  const { startCopilotServer } = await loadCoreServer();
  await withServers(async (_open, openWith) => {
    const recorder = sendRecorder(true);
    const { client } = await openWith(
      ({ input, output }) =>
        startCopilotServer({
          home: w.b.home, input, output, pubsub: w.google.client('core-default'), tokens: TOKENS, certs,
          send: recorder.send, ready: async () => true, wakeEveryMs: 20, log: () => {}, mailroom: STEADY,
          openChat: stand.openChat,
        }),
      'core copilot server, switch by default',
    );
    await client.initialize();
    await assertNoPanelOverMcp(client, 'core copilot server');
    assert.deepEqual(stand.calls, []);
  });
});

test('core tool server for copilot with panelPress omitted and a stand-in openChat: the press is off by default: no row has a press, and a press on a held row opens nothing', T, async (t) => {
  const w = await pressHome(t, 'copilot-press-core-tools-default-');
  const stand = openRecorder();
  await withServers(async (_open, openWith) => {
    const one = await coreTools(openWith, w, 'core tools, switch by default', { openChat: stand.openChat });
    const st = await one.state();
    assert.equal(kqRow(st)?.chat, CHAT_1, 'set-up: the row shows chat 1');
    assert.equal(st.pressOn, false, 'the press is off by default');
    for (const r of st.mailboxes) assert.equal(r.press, false, `${r.bot}/${r.name}: no press`);
    const pressed = await one.press('kq/home');
    assert.equal(pressed.result.status, 'not-opened', pressed.result.text);
    assert.match(pressed.result.text, NOT_OPENED);
    assert.deepEqual(stand.calls, [], 'the stand-in openChat was not called');
  });
});

test('core tool server for copilot with panelPress false and a stand-in openChat: no row has a press and a press on a held row opens nothing', T, async (t) => {
  const w = await pressHome(t, 'copilot-press-off-');
  const stand = openRecorder();
  await withServers(async (_open, openWith) => {
    const one = await coreTools(openWith, w, 'core tools, switch off', { openChat: stand.openChat, panelPress: false });
    const st = await one.state();
    assert.equal(kqRow(st)?.chat, CHAT_1, 'set-up: the row shows chat 1');
    for (const r of st.mailboxes) assert.equal(r.press, false, `${r.bot}/${r.name}: no press`);
    const pressed = await one.press('kq/home');
    assert.equal(pressed.result.status, 'not-opened', pressed.result.text);
    assert.match(pressed.result.text, NOT_OPENED);
    assert.deepEqual(stand.calls, [], 'the stand-in openChat was not called');
  });
});

test('core tool server for copilot with panelPress true and a stand-in openChat: a press on a held row opens the chat that holds it at that moment', T, async (t) => {
  const w = await pressHome(t, 'copilot-press-on-');
  const stand = openRecorder();
  await withServers(async (_open, openWith) => {
    const one = await coreTools(openWith, w, 'core tools, switch on', { openChat: stand.openChat, panelPress: true });
    const st = await one.state();
    assert.equal(kqRow(st)?.press, true, 'kq/home, held by chat 1, has a press');
    for (const r of st.mailboxes.filter((x) => x.chat === null)) assert.equal(r.press, false, `${r.bot}/${r.name}: held by no chat, no press`);
    const chatsBefore = w.store.db.prepare('SELECT * FROM chats ORDER BY chat_id').all();
    const pressed = await one.press('kq/home');
    assert.equal(pressed.result.status, 'opened', pressed.result.text);
    assert.equal(pressed.result.text, `Opened chat ${CHAT_1}.`);
    assert.deepEqual(stand.calls, [CHAT_1], 'chat 1, once');
    assert.deepEqual(w.store.db.prepare('SELECT * FROM chats ORDER BY chat_id').all(), chatsBefore, 'a press moves no name');
    // kq/home goes to chat 2 (by whoami there) after the state was read.
    await setIdentity(w.store, CHAT_2, 'kq');
    const again = await one.press('kq/home');
    assert.equal(again.result.status, 'opened', again.result.text);
    assert.deepEqual(stand.calls, [CHAT_1, CHAT_2], 'the chat that holds it now');
  });
});

test('core tool server for copilot with panelPress true: a press on a row that no chat holds calls nothing', T, async (t) => {
  const w = await pressHome(t, 'copilot-press-none-');
  const stand = openRecorder();
  await withServers(async (_open, openWith) => {
    const one = await coreTools(openWith, w, 'core tools, none held', { openChat: stand.openChat, panelPress: true });
    for (const mailbox of ['qa/review', 'main/home', 'kq/review']) {
      const pressed = await one.press(mailbox);
      assert.equal(pressed.result.status, 'not-opened', `${mailbox}: ${pressed.result.text}`);
      assert.match(pressed.result.text, NOT_OPENED, mailbox);
    }
    assert.deepEqual(stand.calls, []);
  });
});

test('core tool server for copilot with panelPress true: an openChat that answers false says nothing was opened', T, async (t) => {
  const w = await pressHome(t, 'copilot-press-false-');
  const stand = openRecorder(false);
  await withServers(async (_open, openWith) => {
    const one = await coreTools(openWith, w, 'core tools, opener false', { openChat: stand.openChat, panelPress: true });
    const pressed = await one.press('kq/home');
    assert.equal(pressed.result.status, 'not-opened', pressed.result.text);
    assert.match(pressed.result.text, NOT_OPENED);
    assert.deepEqual(stand.calls, [CHAT_1]);
  });
});
