// The page of the panel, driven for real: the one script of PANEL_HTML
// (core/panel.js) runs in node:vm with a small fake DOM and a fake app that
// answers its MCP Apps messages (JSON-RPC over postMessage).
// Written from the requirement and the public interface, not from the code
// (2026-12-25): spec chat-views "The panel of an app" (a way to remove a
// friend, scenario "Remove": removed as by `friends` `remove`; the switch of a
// friend, which belongs to the friend's identity; the panel shows the state
// that holds each time it is opened or drawn, and after each change);
// identity-and-friends "Each friend's jobs ask first or start at once";
// design.md of the change hand-over-jobs-with-trust-per-friend, decision 18.
// What the review of 2026-12-25 asked for: one press removes; a switch sends
// the code of its row, and each row shows its code; a saved change whose state
// could not be read leaves no stale switch; no click and no refresh while a
// change waits, and an answer that a newer one replaced is not drawn; an
// address that is not this app's is not shown; copy says "Copied" only when
// something was copied.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { PANEL_HTML } from '../../core/panel.js';

const T = { timeout: 30_000 };
const SELECTED = 'Selected: copy it with the keys of your computer';
const AT_ONCE_LINE =
  'Start at once means that every job from any chat of that app starts at once, without a question. This can be changed back in the panel at any time.';

// Made-up friend codes, 52 characters each.
const CODE_A = 'A'.repeat(52); // this app's
const CODE_B = 'B'.repeat(50) + 'B2';
const CODE_B2 = 'B'.repeat(50) + 'C3';
const CODE_C = 'C'.repeat(52);
const CODE_D = 'D'.repeat(52);
const SHARED = 'owner/mac-b/codex';
const RECEIVED = Date.UTC(2027, 0, 15, 9, 0);

function baseState(over = {}) {
  return {
    app: 'codex',
    address: 'owner/mac-a/codex',
    connected: true,
    problem: null,
    code: CODE_A,
    codeProblem: null,
    friends: [
      { address: SHARED, account: 'b-msg@my-gcp-project.iam.gserviceaccount.com', code: CODE_B, state: 'friend', jobs: 'ask' },
      { address: SHARED, account: 'b-msg@my-gcp-project.iam.gserviceaccount.com', code: CODE_B2, state: 'friend', jobs: 'ask' },
    ],
    addedYou: [
      { address: null, account: null, received: RECEIVED, code: CODE_C },
      { address: null, account: null, received: RECEIVED, code: CODE_D },
    ],
    mailboxes: [
      { bot: 'kq', name: 'home', chat: '019b2e3a-7c41-7d22-9e10-0000000000c1', since: RECEIVED, fallback: false, press: true },
      { bot: 'main', name: 'home', chat: null, since: null, fallback: true, press: false },
    ],
    atOnceLine: AT_ONCE_LINE,
    pressOn: true,
    ...over,
  };
}
const withJobs = (s, code, jobs) => ({ ...s, friends: s.friends.map((f) => (f.code === code ? { ...f, jobs } : f)) });

// The text of the page's one script, between the exact strings <script> and
// </script> of our own fixed page; each occurs exactly once.
function scriptOf(page) {
  const OPEN = '<script>';
  const CLOSE = '</script>';
  const count = (text) => page.split(text).length - 1;
  assert.equal(count(OPEN), 1, 'the page has one script: one <script>');
  assert.equal(count(CLOSE), 1, 'the page has one script: one </script>');
  const start = page.indexOf(OPEN) + OPEN.length;
  const end = page.indexOf(CLOSE);
  assert.ok(end > start, 'the script closes after it opens');
  return page.slice(start, end);
}

// ------------------------------------------------------------ a small fake DOM

class Node {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this._text = '';
    this._value = '';
    this.className = '';
    this.type = '';
    this.disabled = false;
    this.dataset = {};
    this.onclick = null;
    this.onsubmit = null;
    this.id = '';
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this._text = v === null || v === undefined ? '' : String(v);
    this.children = [];
  }
  get value() {
    return this._value;
  }
  set value(v) {
    this._value = v === null || v === undefined ? '' : String(v);
  }
  append(...xs) {
    for (const x of xs) {
      if (x instanceof Node) this.children.push(x);
      else {
        const t = new Node('#text');
        t._text = String(x);
        this.children.push(t);
      }
    }
  }
  replaceChildren(...xs) {
    this.children = [];
    this.append(...xs);
  }
  select() {
    this.selected = true;
  }
}
const all = (node) => [node, ...node.children.flatMap(all)];
const buttonsIn = (node) => all(node).filter((n) => n.tagName === 'BUTTON');

const IDS = { who: 'h1', connected: 'div', address: 'div', code: 'input', copy: 'button', add: 'form', 'add-code': 'input', friends: 'ul', added: 'ul', mailboxes: 'ul', refresh: 'button', status: 'div' };

// The page, booted: answers ui/initialize with {} and the first panel_state
// with `first`, or with `firstAnswer`, a whole answer of the app ({ error }
// or { result }), when it is given. clipboard: undefined (absent) or { writeText }. execCommand: a
// function for document.execCommand.
async function boot(t, { first = baseState(), firstAnswer, clipboard, execCommand = () => true } = {}) {
  const sent = [];
  const listeners = { message: [], focus: [] };
  const docListeners = { visibilitychange: [] };
  const body = new Node('body');
  const byId = {};
  for (const [id, tag] of Object.entries(IDS)) {
    const n = new Node(tag);
    n.id = id;
    if (tag === 'button') n.textContent = id === 'copy' ? 'Copy' : 'Refresh';
    byId[id] = n;
    body.append(n);
  }
  const document = {
    visibilityState: 'visible',
    documentElement: { scrollWidth: 600, scrollHeight: 800 },
    getElementById: (id) => byId[id] ?? null,
    createElement: (tag) => new Node(tag),
    addEventListener: (type, fn) => (docListeners[type] ??= []).push(fn),
    execCommand: (...args) => execCommand(...args),
  };
  const parent = { postMessage: (m) => sent.push(JSON.parse(JSON.stringify(m))) };
  const timers = new Set();
  const context = vm.createContext({
    parent,
    document,
    navigator: clipboard === undefined ? {} : { clipboard },
    addEventListener: (type, fn) => (listeners[type] ??= []).push(fn),
    setTimeout: (fn, ms, ...a) => {
      const h = setTimeout(() => {
        timers.delete(h);
        fn(...a);
      }, ms);
      timers.add(h);
      return h;
    },
    clearTimeout: (h) => {
      timers.delete(h);
      clearTimeout(h);
    },
    console,
  });
  t.after(() => {
    for (const h of timers) clearTimeout(h);
  });
  vm.runInContext(scriptOf(PANEL_HTML), context);

  const flush = async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
  };
  const answered = new Set();
  const requests = () => sent.filter((m) => m.method && m.id !== undefined && m.method !== 'ui/notifications/size-changed');
  const open = () => requests().filter((m) => !answered.has(m.id));
  const reply = async (id, result) => {
    answered.add(id);
    for (const fn of listeners.message) fn({ source: parent, data: { jsonrpc: '2.0', id, result } });
    await flush();
  };
  // The app's whole answer to the request `id`: { error: { code, message } }
  // or { result }.
  const answer = async (id, message) => {
    answered.add(id);
    for (const fn of listeners.message) fn({ source: parent, data: { jsonrpc: '2.0', id, ...message } });
    await flush();
  };
  const toolAnswer = (structuredContent, text = JSON.stringify(structuredContent)) => ({ content: [{ type: 'text', text }], structuredContent });
  const calls = (name) => requests().filter((m) => m.method === 'tools/call' && m.params?.name === name);
  const openCalls = (name) => open().filter((m) => m.method === 'tools/call' && m.params?.name === name);

  await flush();
  const init = open().find((m) => m.method === 'ui/initialize');
  assert.ok(init, `the page sends ui/initialize first: ${JSON.stringify(sent)}`);
  await reply(init.id, {});
  const st = openCalls('panel_state')[0];
  assert.ok(st, `then panel_state: ${JSON.stringify(sent)}`);
  if (firstAnswer) await answer(st.id, firstAnswer);
  else await reply(st.id, toolAnswer(first));

  const page = {
    sent,
    byId,
    body,
    flush,
    reply,
    answer,
    toolAnswer,
    requests,
    calls,
    openCalls,
    // A click as a browser does it: none on a disabled button.
    async click(button) {
      if (!button.disabled && typeof button.onclick === 'function') button.onclick({ preventDefault() {} });
      await flush();
    },
    async focus() {
      for (const fn of listeners.focus) fn({});
      await flush();
    },
    async visible() {
      document.visibilityState = 'visible';
      for (const fn of docListeners.visibilitychange) fn({});
      await flush();
    },
    // The row of a friend by its place in the list, as the state gives them.
    friendAt(i) {
      const li = byId.friends.children[i];
      assert.ok(li, `a friend row at ${i}`);
      return li;
    },
    addedAt(i) {
      const li = byId.added.children[i];
      assert.ok(li, `an entry of "added you" at ${i}`);
      return li;
    },
    friendRow(code) {
      const rows = byId.friends.children.filter((li) => li.textContent.includes(code));
      assert.equal(rows.length, 1, `one friend row shows ${code}: ${byId.friends.children.map((c) => c.textContent).join(' | ')}`);
      return rows[0];
    },
    addedRow(code) {
      const rows = byId.added.children.filter((li) => li.textContent.includes(code));
      assert.equal(rows.length, 1, `one entry of "added you" shows ${code}`);
      return rows[0];
    },
    button(row, label) {
      const found = buttonsIn(row).filter((b) => b.textContent.includes(label));
      assert.equal(found.length, 1, `one button "${label}" in the row: ${row.textContent}`);
      return found[0];
    },
    allButtons: () => buttonsIn(body),
  };
  return page;
}

const newCalls = (page, name, before) => page.calls(name).slice(before);

// ============================================================ Remove: one press

test('Remove: one click on a friend\'s Remove sends exactly one panel_change remove with the code of that row, at once', T, async (t) => {
  const page = await boot(t);
  const before = page.requests().length;
  await page.click(page.button(page.friendAt(0), 'Remove'));
  const sentNow = page.requests().slice(before);
  assert.equal(sentNow.length, 1, `one request at the first click: ${JSON.stringify(sentNow)}`);
  assert.equal(sentNow[0].method, 'tools/call');
  assert.equal(sentNow[0].params.name, 'panel_change');
  assert.deepEqual(sentNow[0].params.arguments, { action: 'remove', code: CODE_B });
});

test('Remove on the second of two rows with the same address sends the code of that row', T, async (t) => {
  const page = await boot(t);
  const before = page.calls('panel_change').length;
  await page.click(page.button(page.friendAt(1), 'Remove'));
  assert.deepEqual(newCalls(page, 'panel_change', before).map((m) => m.params.arguments), [{ action: 'remove', code: CODE_B2 }]);
});

// ============================================================ the switch sends the code of its row

test('start at once sends exactly one panel_change jobs with the address, at-once and the code of that row', T, async (t) => {
  const page = await boot(t);
  const before = page.requests().length;
  await page.click(page.button(page.friendAt(1), 'start at once'));
  const sentNow = page.requests().slice(before);
  assert.equal(sentNow.length, 1, JSON.stringify(sentNow));
  assert.equal(sentNow[0].params.name, 'panel_change');
  assert.deepEqual(sentNow[0].params.arguments, { action: 'jobs', address: SHARED, start: 'at-once', code: CODE_B2 });
});

test('ask me each time sends exactly one panel_change jobs with ask and the code of that row', T, async (t) => {
  const page = await boot(t, { first: withJobs(baseState(), CODE_B, 'at-once') });
  const before = page.calls('panel_change').length;
  await page.click(page.button(page.friendAt(0), 'ask me each time'));
  assert.deepEqual(newCalls(page, 'panel_change', before).map((m) => m.params.arguments), [{ action: 'jobs', address: SHARED, start: 'ask', code: CODE_B }]);
});

test('every friend row and every entry of "added you" shows its friend code, so that rows with the same address or no card differ', T, async (t) => {
  const page = await boot(t);
  const friends = page.byId.friends.children.map((li) => li.textContent);
  const added = page.byId.added.children.map((li) => li.textContent);
  for (const code of [CODE_B, CODE_B2]) assert.equal(friends.filter((x) => x.includes(code)).length, 1, `the friend ${code}: ${friends.join(' | ')}`);
  for (const code of [CODE_C, CODE_D]) assert.equal(added.filter((x) => x.includes(code)).length, 1, `the entry ${code}: ${added.join(' | ')}`);
  assert.notEqual(friends[0], friends[1]);
  assert.notEqual(added[0], added[1]);
});

test('Add on an entry of "added you" sends one panel_change add with its code', T, async (t) => {
  const page = await boot(t);
  const before = page.calls('panel_change').length;
  await page.click(page.button(page.addedAt(1), 'Add'));
  assert.deepEqual(newCalls(page, 'panel_change', before).map((m) => m.params.arguments), [{ action: 'add', code: CODE_D }]);
});

// ============================================================ a saved change whose state could not be read

test('a change answered with state null and a stateError shows the result and the error, and leaves no friend row and no stale switch', T, async (t) => {
  const page = await boot(t);
  await page.click(page.button(page.friendAt(0), 'start at once'));
  const [pending] = page.openCalls('panel_change');
  assert.ok(pending, 'the change was sent');
  const resultText = `Jobs from ${SHARED} now start at once.\n${AT_ONCE_LINE}`;
  await page.reply(
    pending.id,
    page.toolAnswer({ result: { status: 'ok', text: resultText }, state: null, stateError: 'the panel could not be read again' }, resultText),
  );
  const status = page.byId.status.textContent;
  assert.ok(status.includes('now start at once'), `the result text: ${status}`);
  assert.ok(status.includes('the panel could not be read again'), `the stateError: ${status}`);
  for (const id of ['friends', 'added', 'mailboxes']) {
    const text = page.byId[id].textContent;
    for (const code of [CODE_B, CODE_B2, CODE_C, CODE_D]) assert.ok(!text.includes(code), `#${id} holds no row of ${code}: ${text}`);
    for (const label of ['ask me each time', 'start at once', 'Remove', 'Add']) {
      assert.ok(!buttonsIn(page.byId[id]).some((b) => b.textContent.includes(label)), `#${id} holds no "${label}" button`);
    }
  }
});

test('panel_state with code null leaves the code empty and shows codeProblem', T, async (t) => {
  const page = await boot(t, { first: baseState({ code: null, codeProblem: 'the friend code of this app cannot be read' }) });
  assert.equal(page.byId.code.value, '');
  assert.ok(page.body.textContent.includes('the friend code of this app cannot be read'), page.body.textContent);
});

// ============================================================ one change at a time, and no stale answer

test('while a change waits, every button is disabled, a further click sends nothing, and a refresh waits until the change has its answer', T, async (t) => {
  const page = await boot(t);
  await page.click(page.button(page.friendAt(0), 'start at once'));
  const [pending] = page.openCalls('panel_change');
  assert.ok(pending, 'the change was sent');
  const buttons = page.allButtons();
  assert.ok(buttons.length >= 8, `the page has its buttons: ${buttons.length}`);
  for (const b of buttons) assert.equal(b.disabled, true, `"${b.textContent}" is disabled while the change waits`);

  const changesBefore = page.calls('panel_change').length;
  const statesBefore = page.calls('panel_state').length;
  await page.click(page.button(page.friendAt(1), 'Remove'));
  await page.click(page.button(page.addedAt(0), 'Add'));
  await page.click(page.byId.refresh);
  await page.focus();
  await page.visible();
  assert.equal(page.calls('panel_change').length, changesBefore, 'no further change is sent');
  assert.equal(page.calls('panel_state').length, statesBefore, 'no refresh is sent while the change waits');

  const after = withJobs(baseState(), CODE_B, 'at-once');
  await page.reply(pending.id, page.toolAnswer({ result: { status: 'ok', text: 'done' }, state: after }, 'done'));
  assert.equal(page.calls('panel_state').length, statesBefore + 1, 'the refresh asked meanwhile is sent after the answer');
  for (const b of page.allButtons()) assert.equal(b.disabled, false, `"${b.textContent}" works again`);
});

test('an older refresh that answers after a newer change does not undo the change on the page', T, async (t) => {
  const page = await boot(t);
  const askText = page.friendAt(0).textContent;
  await page.focus();
  const [oldRefresh] = page.openCalls('panel_state');
  assert.ok(oldRefresh, 'set-up: the focus sends a refresh, not answered yet');

  await page.click(page.button(page.friendAt(0), 'start at once'));
  const [pending] = page.openCalls('panel_change');
  assert.ok(pending, 'the change is sent');
  await page.reply(pending.id, page.toolAnswer({ result: { status: 'ok', text: 'done' }, state: withJobs(baseState(), CODE_B, 'at-once') }, 'done'));
  const atOnceText = page.friendAt(0).textContent;
  assert.notEqual(atOnceText, askText, 'set-up: the page shows at-once differently from ask');

  await page.reply(oldRefresh.id, page.toolAnswer(baseState()));
  assert.equal(page.friendAt(0).textContent, atOnceText, 'the page still shows at-once');
});

// ============================================================ an address that is not this app's

test('with no address, not connected and a problem, the page says not connected with the problem and shows no old address', T, async (t) => {
  const page = await boot(t);
  assert.ok(page.byId.address.textContent.includes('owner/mac-a/codex'), 'set-up: the address is shown');
  await page.focus();
  const [refresh] = page.openCalls('panel_state');
  assert.ok(refresh, 'the focus sends a refresh');
  const problem = 'config.json changed; restart the tool server of this app';
  await page.reply(refresh.id, page.toolAnswer(baseState({ address: null, connected: false, problem })));
  const connected = page.byId.connected.textContent;
  assert.match(connected, /not connected/i, connected);
  assert.ok(connected.includes(problem), connected);
  assert.ok(!page.byId.address.textContent.includes('owner/mac-a/codex'), `no old address: ${page.byId.address.textContent}`);
  assert.ok(!/\bnull\b/.test(page.byId.address.textContent), page.byId.address.textContent);
});

// ============================================================ copy

const copyCases = [
  ['the clipboard rejects and execCommand returns false', { clipboard: { writeText: async () => { throw new Error('denied'); } }, execCommand: () => false }, SELECTED],
  ['the clipboard rejects and execCommand throws', { clipboard: { writeText: async () => { throw new Error('denied'); } }, execCommand: () => { throw new Error('no'); } }, SELECTED],
  ['there is no clipboard and execCommand returns false', { clipboard: undefined, execCommand: () => false }, SELECTED],
  ['there is no clipboard and execCommand throws', { clipboard: undefined, execCommand: () => { throw new Error('no'); } }, SELECTED],
  ['the clipboard rejects and execCommand returns true', { clipboard: { writeText: async () => { throw new Error('denied'); } }, execCommand: () => true }, 'Copied'],
  ['there is no clipboard and execCommand returns true', { clipboard: undefined, execCommand: () => true }, 'Copied'],
];
for (const [what, options, expected] of copyCases) {
  test(`copy: when ${what}, the status is "${expected}"`, T, async (t) => {
    const page = await boot(t, options);
    await page.click(page.byId.copy);
    assert.equal(page.byId.status.textContent, expected);
  });
}

test('copy: when the clipboard write resolves, it is given this app\'s code and the status is "Copied"', T, async (t) => {
  const written = [];
  const page = await boot(t, { clipboard: { writeText: async (text) => { written.push(text); } }, execCommand: () => false });
  await page.click(page.byId.copy);
  assert.deepEqual(written, [CODE_A]);
  assert.equal(page.byId.status.textContent, 'Copied');
});

// ============================================================ the server is lost (2026-12-27)
// GitHub Copilot answers a page's tool call with "MCP server not connected"
// when the chat's Heyfleet server is not running, also in a healthy chat that
// its open page brought back after the app unloaded it (seen live as this
// JSON-RPC error). The page then says to send any message in the chat to start
// it again, never to open a new chat, and does not show the raw error. Any
// other failure keeps its text.

const LOST_MESSAGE =
  'MCP server not connected: heyfleet (no MCP server by that name is configured for this session. Session MCP configuration is not persisted, so a resumed session must be given mcpServers again.)';
const LOST_ERROR = { error: { code: -32603, message: LOST_MESSAGE } };
const LOST_RESULT = { result: { content: [{ type: 'text', text: LOST_MESSAGE }], isError: true } };
// SERVER_LOST_LINE of core/views.js, spelled out so that a wrong text is caught.
const LOST_LINE = 'Heyfleet is not running in this chat at the moment. Send any message in this chat to start it again, then try once more.';

function assertLostSaid(status, where) {
  assert.match(status, /Send any message in this chat/, `${where}: says to send a message in this chat: ${status}`);
  assert.doesNotMatch(status, /new chat/i, `${where}: never says to open a new chat: ${status}`);
  assert.doesNotMatch(status, /MCP server not connected/, `${where}: no raw error: ${status}`);
  assert.doesNotMatch(status, /mcpServers|session MCP/i, `${where}: nothing of the raw error: ${status}`);
}

test('lost server: the first panel_state answered with Copilot\'s "MCP server not connected" error shows the line to send a message in this chat', T, async (t) => {
  const page = await boot(t, { firstAnswer: LOST_ERROR });
  const status = page.byId.status.textContent;
  assert.equal(status, LOST_LINE);
  assertLostSaid(status, 'first load');
});

test('lost server: the first panel_state answered with an isError result that holds "MCP server not connected" shows the same line', T, async (t) => {
  const page = await boot(t, { firstAnswer: LOST_RESULT });
  const status = page.byId.status.textContent;
  assert.equal(status, LOST_LINE);
  assertLostSaid(status, 'first load, isError result');
});

for (const [what, lost] of [['a JSON-RPC error', LOST_ERROR], ['an isError result', LOST_RESULT]]) {
  test(`lost server: a refresh after a good load, answered with ${what} of "MCP server not connected", shows the line to send a message in this chat`, T, async (t) => {
    const page = await boot(t);
    await page.click(page.byId.refresh);
    const [pending] = page.openCalls('panel_state');
    assert.ok(pending, 'the refresh asked for the state');
    await page.answer(pending.id, lost);
    const status = page.byId.status.textContent;
    assert.equal(status, LOST_LINE);
    assertLostSaid(status, `refresh, ${what}`);
  });

  test(`lost server: a change answered with ${what} of "MCP server not connected" says "Not done. " and the line to send a message in this chat, and the buttons work again`, T, async (t) => {
    const page = await boot(t);
    await page.click(page.button(page.friendAt(0), 'start at once'));
    const [pending] = page.openCalls('panel_change');
    assert.ok(pending, 'the change was sent');
    await page.answer(pending.id, lost);
    const status = page.byId.status.textContent;
    assert.equal(status, `Not done. ${LOST_LINE}`);
    assertLostSaid(status, `change, ${what}`);
    assert.ok(page.byId.refresh.disabled !== true, 'the refresh button can be pressed again');
  });
}

test('another failure keeps its text: panel_state refused says "No link to the app: " with the message, a change refused says "Not done: " with the message', T, async (t) => {
  const first = await boot(t, { firstAnswer: { error: { code: -32000, message: 'no answer in time' } } });
  assert.equal(first.byId.status.textContent, 'No link to the app: no answer in time');

  const page = await boot(t);
  await page.click(page.byId.refresh);
  const [refresh] = page.openCalls('panel_state');
  assert.ok(refresh, 'the refresh asked for the state');
  await page.answer(refresh.id, { error: { code: -32603, message: 'the app closed the page' } });
  assert.equal(page.byId.status.textContent, 'No link to the app: the app closed the page');

  await page.click(page.button(page.friendAt(0), 'start at once'));
  const [change] = page.openCalls('panel_change');
  assert.ok(change, 'the change was sent');
  await page.answer(change.id, { error: { code: -32000, message: 'the user cancelled the question of the app' } });
  assert.equal(page.byId.status.textContent, 'Not done: the user cancelled the question of the app');
  for (const text of [first.byId.status.textContent, page.byId.status.textContent]) {
    assert.doesNotMatch(text, /Send any message in this chat/, `no lost-server line for another failure: ${text}`);
  }
});

test('another isError result keeps its text: the page shows the text of the answer, with no lost-server line', T, async (t) => {
  const first = await boot(t, { firstAnswer: { result: { content: [{ type: 'text', text: 'Heyfleet is not set up here.' }], isError: true } } });
  assert.equal(first.byId.status.textContent, 'Heyfleet is not set up here.');
});
