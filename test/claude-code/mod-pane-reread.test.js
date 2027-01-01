// The pane of the plugin's mod in the Claude Code desktop app
// (plugins/claude-code/hooks/mod.js) re-reads by itself while it is open, and
// each mailbox row shows its holder and its link from one read (2026-12-25,
// the press on a held mailbox row of step 9 of the change
// hand-over-jobs-with-trust-per-friend).
// Written from the requirement and the interface of the mod, not from its
// code: spec chat-views "The panel of an app" (the mailboxes, the press on a
// held row as a link that the app opens itself, behind its switch). The mod
// uses `$.clock.every(PANE_REREAD_MS, fn)`, asks `$.ui.panes()` at each tick,
// and hears `ui.close`; the stand-in engine (mod-engine.js) fires the timers
// only when a test says so (`s.tick()`). Time for `Date.now()` and
// `$.clock.after` is driven manually per test, and held calls use explicit
// deferred promises so no real-time wait decides a verdict.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startToolServer } from '../../core/tool-server.js';
import { setChat, writeClaudeChat } from '../../core/chats.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { connectHome } from '../core/helpers/connect-home.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { certs, HOUR } from '../core/helpers/messages.js';
import { within } from '../plugins/choice-home.js';
import {
  loadMod, engine, keyOf, isPassed, elementsOf, linesOf, linksOf, buttonsOf, result, errorResult, fire,
} from './mod-engine.js';

const PANE = 'heyfleet-panel';
const SERVER = 'plugin:heyfleet:heyfleet';
const AT_ONCE_LINE =
  'Start at once means that every job from any chat of that app starts at once, without a question. This can be changed back in the panel at any time.';
const CA = '5f0c2a1e-0000-4000-8000-0000000000ca';
const CB = '5f0c2a1e-0000-4000-8000-0000000000cb';
const LINKS = { [CA]: 'claude://code/continue?session=local_aa11-a', [CB]: 'claude://code/continue?session=local_bb22-b' };
const CODE_ME = 'A'.repeat(52);
const CODE_F = 'B'.repeat(52);
const BASE_TIME = Date.UTC(2026, 11, 25, 10, 0, 0);
const SINCE = BASE_TIME - HOUR;
const FRESH_MS = 2000; // as the mod exports it (checked in mod-review.test.js)
const LOOK_WAIT_MS = 1500;
const BAND = { hasSurvey: false, isWorking: false };
const clone = (v) => JSON.parse(JSON.stringify(v));
const turn = () => new Promise((resolve) => setImmediate(resolve));

// Anchors Date.now() without mocking setTimeout/setInterval so IPC and mailroom
// timers in the real-server test continue to work normally.
function useClock(t, now = BASE_TIME) {
  let current = now;
  t.mock.timers.enable({ apis: ['Date'], now: current });
  const hooks = new Set();
  const clock = {
    now: () => current,
    advance(ms) {
      assert.ok(ms >= 0, `clock.advance expects >= 0, got ${ms}`);
      current += ms;
      t.mock.timers.setTime(current);
      for (const fn of hooks) fn();
    },
    onAdvance(fn) {
      hooks.add(fn);
      return () => hooks.delete(fn);
    },
  };
  t.after(() => hooks.clear());
  return clock;
}

// Replaces $.clock.after on a session with a manual queue tied to `clock`, so a
// busy machine cannot fire a lookup wait while a test holds a deferred call.
function installFakeAfter(s, clock) {
  const entries = [];
  s.afterTimers = entries;
  s.$.clock.after = (ms, fn) => {
    const entry = { at: clock.now() + ms, ms, fn, cancelled: false, fired: false };
    entries.push(entry);
    return {
      cancel: () => {
        entry.cancelled = true;
      },
    };
  };
  s.fireDueAfter = () => {
    const now = clock.now();
    const due = entries.filter((e) => !e.cancelled && !e.fired && e.at <= now);
    for (const entry of due) {
      entry.fired = true;
      try {
        const out = entry.fn();
        if (out && typeof out.then === 'function') out.catch(() => {});
      } catch {
        // observed through its effect on the mod
      }
    }
  };
  s.cancelAllAfter = () => {
    for (const entry of entries) entry.cancelled = true;
  };
  clock.onAdvance(() => s.fireDueAfter());
  return s;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function drainTurns(n = 10) {
  for (let i = 0; i < n; i += 1) await turn();
}

// Tracks whether a promise has settled without blocking forever if it does not.
function trackPromise(promise) {
  const state = { settled: false, value: undefined, error: undefined };
  promise.then(
    (v) => {
      state.settled = true;
      state.value = v;
    },
    (e) => {
      state.settled = true;
      state.error = e;
    },
  );
  return state;
}

async function waitForSettled(state, what, maxTurns = 100) {
  for (let i = 0; i < maxTurns; i += 1) {
    if (state.settled) {
      if (state.error !== undefined) throw state.error;
      return state.value;
    }
    await turn();
  }
  assert.fail(`${what} did not settle within ${maxTurns} turns`);
}

// Starts a render and waits up to `maxTurns` turns so a held lookup cannot stall
// the test process if a regression triggers an unexpected read.
async function renderWithinTurns(en, s, srv, component, props = {}, options = {}, maxTurns = 100) {
  const state = trackPromise(en.render(s, component, props, options));
  const heldTools = () => (srv ? srv.held.map((h) => h.tool).join(', ') : '');
  for (let i = 0; i < maxTurns; i += 1) {
    if (state.settled) {
      if (state.error !== undefined) throw state.error;
      return state.value;
    }
    await turn();
  }
  const tools = heldTools();
  assert.fail(
    `render(${component}) did not settle within ${maxTurns} turns (pending=${s.pending}, held=${srv ? srv.held.length : 0}${tools ? `: ${tools}` : ''})`,
  );
}

// Runs setImmediate turns until no non-held call is in flight and pending stays
// stable across consecutive turns.
async function drainUnheld(s, srv = null, maxTurns = 500) {
  let stable = 0;
  for (let i = 0; i < maxTurns; i += 1) {
    await turn();
    const held = srv ? srv.held.length : 0;
    if (s.pending <= held) {
      stable += 1;
      if (stable >= 5) return;
    } else {
      stable = 0;
    }
  }
  throw new Error(`drainUnheld did not settle within ${maxTurns} turns (pending=${s.pending}, held=${srv ? srv.held.length : 0})`);
}

async function drainSettled(en, s, component, props = {}, options = {}, srv = null, maxRounds = 50) {
  let last = await en.render(s, component, props, options);
  let lastKey = keyOf(last);
  let same = 0;
  for (let round = 0; round < maxRounds; round += 1) {
    await drainUnheld(s, srv);
    const next = await en.render(s, component, props, options);
    const key = keyOf(next);
    const held = srv ? srv.held.length : 0;
    if (key === lastKey && s.pending <= held) {
      same += 1;
      if (same >= 2) return next;
    } else {
      same = 0;
    }
    last = next;
    lastKey = key;
  }
  throw new Error(`drainSettled(${component}) did not stabilize within ${maxRounds} rounds`);
}

async function pressBtn(s, button, srv = null) {
  assert.ok(button, 'no such button');
  await button.onPress({ surface: 'desktop' });
  await drainUnheld(s, srv);
}

// Waits on real IPC/SQLite call promises tracked by the real-server wrapper.
async function drainRealCalls(s, inFlight, maxRounds = 50) {
  for (let round = 0; round < maxRounds; round += 1) {
    while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
    await drainTurns(10);
    if (inFlight.size === 0 && s.pending === 0) return;
  }
  throw new Error(`drainRealCalls did not settle (pending=${s.pending}, inFlight=${inFlight.size})`);
}

async function drainRealSettled(en, s, inFlight, component, props = {}, options = {}, maxRounds = 50) {
  let last = await en.render(s, component, props, options);
  let lastKey = keyOf(last);
  let same = 0;
  for (let round = 0; round < maxRounds; round += 1) {
    await drainRealCalls(s, inFlight);
    const next = await en.render(s, component, props, options);
    const key = keyOf(next);
    if (key === lastKey && s.pending === 0 && inFlight.size === 0) {
      same += 1;
      if (same >= 2) return next;
    } else {
      same = 0;
    }
    last = next;
    lastKey = key;
  }
  throw new Error(`drainRealSettled(${component}) did not stabilize within ${maxRounds} rounds`);
}

// What panel_state answers: kq/home held by `holder`, its row with the press
// and the holder's link; one friend; the fallback with no holder.
function stateOf(holder = CA, row = { press: true, link: LINKS[holder] }) {
  return {
    app: 'claude-code',
    address: 'owner/mac-a/claude-code',
    connected: true,
    problem: null,
    code: CODE_ME,
    codeProblem: null,
    friends: [{ address: 'owner/mac-b/codex', account: 'owner@example.com', code: CODE_F, state: 'friend', jobs: 'ask' }],
    addedYou: [],
    mailboxes: [
      { bot: 'kq', name: 'home', chat: holder, since: SINCE, fallback: false, ...row },
      { bot: 'main', name: 'home', chat: null, since: null, fallback: true, press: false },
    ],
    atOnceLine: AT_ONCE_LINE,
    pressOn: true,
  };
}
// kq/home moves to `holder` in the server, with that chat's link.
const moveTo = (srv, holder) => {
  srv.panel = clone(srv.panel);
  srv.panel.mailboxes[0] = { ...srv.panel.mailboxes[0], chat: holder, link: LINKS[holder] };
};

// A stand-in tool server, as in mod-review.test.js: mode 'ok' or 'reject' or
// 'unknown'; hold[tool] holds back that many of the next calls of the tool,
// each with the answer of the time it was asked. Exposes explicit waiters so
// tests never poll on wall-clock time.
function stub(panel = stateOf()) {
  const callCounts = new Map();
  const srv = {
    panel,
    mode: 'ok',
    hold: {},
    held: [],
    callCount: (tool) => callCounts.get(tool) ?? 0,
    async waitForCall(tool, count = 1, maxTurns = 100) {
      for (let i = 0; i < maxTurns; i += 1) {
        if (srv.callCount(tool) >= count) return;
        await turn();
      }
      assert.fail(`expected at least ${count} ${tool} call(s) within ${maxTurns} turns, saw ${srv.callCount(tool)}`);
    },
    async waitForHeld(tool, count = 1, maxTurns = 100) {
      const heldNow = () => srv.held.filter((h) => h.tool === tool).length;
      for (let i = 0; i < maxTurns; i += 1) {
        if (heldNow() >= count) return;
        await turn();
      }
      assert.fail(`expected at least ${count} held ${tool} call(s) within ${maxTurns} turns, saw ${heldNow()}`);
    },
    async answer(tool, args = {}) {
      callCounts.set(tool, (callCounts.get(tool) ?? 0) + 1);
      if (srv.mode === 'reject') throw new Error('no such server');
      if (srv.mode === 'unknown') return errorResult('unknown tool');
      let out;
      if (tool === 'panel_state') {
        out = result(clone(srv.panel));
      } else if (tool === 'panel_change') {
        const next = clone(srv.panel);
        if (args.action === 'jobs') next.friends = next.friends.map((f) => (f.code === args.code ? { ...f, jobs: args.start } : f));
        srv.panel = next;
        const answer = { result: { status: 'ok', text: `done: ${args.action}` }, state: clone(next) };
        out = { content: [{ type: 'text', text: answer.result.text }], structuredContent: answer };
      } else if (tool === 'choice_state') {
        out = result({ id: args.id, state: 'none', said: 'No such job here.' });
      } else {
        throw new Error(`unexpected tool ${tool}`);
      }
      if ((srv.hold[tool] ?? 0) > 0) {
        srv.hold[tool] -= 1;
        const gate = deferred();
        srv.held.push({ tool, release: () => gate.resolve(out) });
        return gate.promise;
      }
      return out;
    },
    release(tool) {
      const i = srv.held.findIndex((h) => h.tool === tool);
      assert.ok(i >= 0, `a held ${tool}`);
      srv.held.splice(i, 1)[0].release();
    },
    releaseAll() {
      for (const h of srv.held.splice(0)) h.release();
    },
  };
  return srv;
}

const reads = (s) => s.callsOf('panel_state').length;
const above = (en, s, srv = null) => drainSettled(en, s, 'AbovePrompt', BAND, {}, srv);
const drawPane = (en, s) => en.render(s, 'Pane', {}, { requestId: PANE });
const settledPane = (en, s, srv = null) => drainSettled(en, s, 'Pane', {}, { requestId: PANE }, srv);

// The pane, opened from the button above the prompt, as the user opens it.
async function openPane(en, s, srv = null) {
  const band = await above(en, s, srv);
  assert.ok(buttonsOf(band).heyfleet, `set-up: the button above the prompt: ${JSON.stringify(band).slice(0, 200)}`);
  await pressBtn(s, buttonsOf(band).heyfleet, srv);
  assert.ok(s.panes.some((p) => p.id === PANE && p.isShown), `set-up: the pane ${PANE} is open: ${JSON.stringify(s.opened)}`);
  return settledPane(en, s, srv);
}

// A mod that is on, in chat CA, with its pane open, manual clock, and fake $.clock.after.
async function opened(t, srv = stub()) {
  const clock = useClock(t);
  const mod = await loadMod();
  const en = await engine({ mod, answer: srv.answer });
  const s = installFakeAfter(en.session({ id: CA }), clock);
  t.after(() => {
    srv.releaseAll();
    s.cancelAllAfter();
  });
  const drawn = await openPane(en, s, srv);
  return { mod, en, s, srv, clock, drawn };
}

// The whole text of an element: its strings, the labels of its Links and the
// text of the elements inside it.
function deepText(node) {
  if (node === null || node === undefined || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(deepText).join('');
  if (isPassed(node) || typeof node !== 'object' || !node.props) return '';
  return (node.type === 'Link' && node.props.label !== undefined ? String(node.props.label) : '') + deepText(node.props.children);
}
const holdersIn = (text) => [CA, CB].filter((c) => text.includes(c));

// The kq/home row of a drawing: the text of the innermost Text that names it
// (or of the Link that does), and the hrefs of the Links in that row.
function rowOf(tree) {
  let best = null;
  for (const el of elementsOf(tree)) {
    if (el.type !== 'Text' && el.type !== 'Link') continue;
    const text = deepText(el);
    if (!text.includes('kq/home')) continue;
    if (best === null || text.length < best.text.length) best = { el, text };
  }
  if (!best) return null;
  const hrefs = elementsOf(best.el).filter((x) => x.type === 'Link').map((x) => x.props.href);
  return { text: best.text, hrefs };
}

// One read: every Link of the drawing points to the chat that its row names,
// and its label names no other chat. Answers the holder the row names (or
// null when the row is not drawn yet).
function oneRead(tree, what) {
  const links = linksOf(tree);
  const row = rowOf(tree);
  for (const l of links) {
    const holder = Object.keys(LINKS).find((c) => LINKS[c] === l.href);
    assert.ok(holder, `${what}: a link of a known chat: ${l.href}`);
    assert.ok(row, `${what}: a link with no kq/home row: ${JSON.stringify(links)}`);
    assert.deepEqual(holdersIn(row.text), [holder], `${what}: the row names the chat its link opens (${l.href}): ${row.text}`);
    for (const other of holdersIn(String(l.label ?? ''))) assert.equal(other, holder, `${what}: the label names the chat its link opens: ${l.label}`);
  }
  if (!row) return null;
  const named = holdersIn(row.text);
  assert.ok(named.length <= 1, `${what}: one holder in the row: ${row.text}`);
  return named[0] ?? null;
}

// The row shows `holder` and, with the press on, is a link to that chat.
function shows(tree, holder, what) {
  assert.equal(oneRead(tree, what), holder, `${what}: kq/home held by ${holder}: ${linesOf(tree).join(' | ')}`);
  assert.deepEqual(linksOf(tree).map((l) => l.href), [LINKS[holder]], `${what}: the row links to ${holder}`);
}

// Draws the pane `n` times, draining turns (and optionally advancing fake time)
// between drawings, checking one read in each.
async function drawingsOfOneRead(en, s, what, n = 5, { srv = null, clock = null, stepMs = 0 } = {}) {
  let last;
  for (let i = 0; i < n; i += 1) {
    last = srv
      ? await renderWithinTurns(en, s, srv, 'Pane', {}, { requestId: PANE })
      : await drawPane(en, s);
    oneRead(last, `${what}, drawing ${i}`);
    if (clock && stepMs > 0) clock.advance(stepMs);
    await drainTurns(2);
  }
  return last;
}

// ============================================================ 1. the export

test('1. mod.js exports PANE_REREAD_MS 5000', async () => {
  const mod = await loadMod();
  assert.equal(mod.PANE_REREAD_MS, 5000);
});

// ============================================================ 2. one read

test('2. one read: after a Refresh, a tick, a drawing after FRESH_MS, a panel_change with state, and a late superseded reply, the row\'s text and its link name the same chat', async (t) => {
  const { en, s, srv, clock, drawn } = await opened(t);
  shows(drawn, CA, 'set-up: the first read');

  // A Refresh.
  moveTo(srv, CB);
  await pressBtn(s, buttonsOf(drawn).refresh, srv);
  shows(await drawingsOfOneRead(en, s, 'after Refresh', 5, { srv, clock, stepMs: 20 }), CB, 'after Refresh');

  // A tick of the timer while the pane is open and shown.
  moveTo(srv, CA);
  clock.advance(FRESH_MS);
  const beforeTick = reads(s);
  await Promise.allSettled(en.tick(s));
  await drainUnheld(s, srv);
  const tickReadAt = clock.now();
  assert.equal(reads(s), beforeTick + 1, 'set-up: the tick read the panel');
  shows(await drawingsOfOneRead(en, s, 'after a tick', 5, { srv, clock, stepMs: 20 }), CA, 'after a tick');

  // Exact FRESH_MS boundary: no re-read at FRESH_MS - 1, re-read at FRESH_MS.
  moveTo(srv, CB);
  const beforeBoundary = reads(s);
  clock.advance(FRESH_MS - 1 - (clock.now() - tickReadAt));
  let last = await drawingsOfOneRead(en, s, 'before FRESH_MS', 5, { srv });
  assert.equal(reads(s), beforeBoundary, 'no re-read at FRESH_MS - 1');
  shows(last, CA, 'still CA at FRESH_MS - 1');

  clock.advance(1);
  last = await renderWithinTurns(en, s, srv, 'Pane', {}, { requestId: PANE });
  oneRead(last, 'first drawing at FRESH_MS');
  await drainUnheld(s, srv);
  assert.equal(reads(s), beforeBoundary + 1, 're-read at FRESH_MS');
  shows(last, CB, 'at exact FRESH_MS');
  last = await drawingsOfOneRead(en, s, 'after FRESH_MS', 5, { srv, clock, stepMs: 20 });
  shows(last, CB, 'after a drawing at FRESH_MS');

  // Separate stale read strictly past FRESH_MS with no draw at the exact deadline.
  moveTo(srv, CA);
  const beforePast = reads(s);
  clock.advance(FRESH_MS + 300);
  last = await renderWithinTurns(en, s, srv, 'Pane', {}, { requestId: PANE });
  oneRead(last, 'first drawing past FRESH_MS');
  await drainUnheld(s, srv);
  last = await drawingsOfOneRead(en, s, 'after FRESH_MS + 300', 5, { srv, clock, stepMs: 20 });
  assert.equal(reads(s), beforePast + 1, 're-read past FRESH_MS');
  shows(last, CA, 'after a drawing past FRESH_MS');

  // The state of a panel_change answer, with every panel_state held back, so
  // that only the change's answer can show the move.
  moveTo(srv, CB);
  srv.hold.panel_state = Infinity;
  const changesBeforeFirst = s.callsOf('panel_change').length;
  fire(buttonsOf(last)[`at-once:${CODE_F}`]);
  await srv.waitForCall('panel_change', changesBeforeFirst + 1);
  await drainUnheld(s, srv);
  assert.equal(s.callsOf('panel_change').length, 1, 'set-up: the change was made');
  last = await drawingsOfOneRead(en, s, 'after a panel_change', 5, { srv, clock, stepMs: 20 });
  shows(last, CB, 'the state of the panel_change answer');
  srv.hold.panel_state = 0;
  srv.releaseAll();
  await drainUnheld(s, srv);
  last = await renderWithinTurns(en, s, srv, 'Pane', {}, { requestId: PANE });

  // A late reply: a Refresh that read CA, superseded by a change whose state
  // has CB, answers after the change.
  moveTo(srv, CA);
  srv.hold.panel_state = 1;
  fire(buttonsOf(last).refresh ?? buttonsOf(drawn).refresh);
  await srv.waitForHeld('panel_state', 1);
  assert.equal(srv.held.length, 1, 'set-up: a Refresh in flight that read CA');
  moveTo(srv, CB);
  const change = buttonsOf(last)[`ask:${CODE_F}`] ?? buttonsOf(last)[`at-once:${CODE_F}`];
  assert.ok(change, `set-up: a friend control: ${Object.keys(buttonsOf(last))}`);
  const changes = s.callsOf('panel_change').length;
  fire(change);
  await srv.waitForCall('panel_change', changes + 1);
  await drainUnheld(s, srv);
  assert.equal(s.callsOf('panel_change').length, changes + 1, 'set-up: the change was made while the Refresh was held');
  srv.release('panel_state');
  const released = clock.now();
  await drainUnheld(s, srv);
  last = await drawingsOfOneRead(en, s, 'after the late reply', 5, { srv, clock, stepMs: 20 });
  shows(last, CB, 'after the late reply: the change\'s state holds');
  assert.ok(clock.now() - released < FRESH_MS / 2, 'set-up: the drawings stayed well inside FRESH_MS');
});

// ============================================================ 3. the link only with the switch on

for (const [label, row, linked] of [
  ['press false with a link', { press: false, link: LINKS[CA] }, false],
  ['press true with no link', { press: true }, false],
  ['press true with an empty link', { press: true, link: '' }, false],
  ['press true with a link', { press: true, link: LINKS[CA] }, true],
]) {
  test(`3. the link only with the switch on: ${label} → ${linked ? 'a Link with that href' : 'text'}`, async (t) => {
    const { drawn } = await opened(t, stub(stateOf(CA, row)));
    const r = rowOf(drawn);
    assert.ok(r, `the kq/home row is shown: ${linesOf(drawn).join(' | ')}`);
    assert.deepEqual(holdersIn(r.text), [CA], `the row names its holder: ${r.text}`);
    if (linked) {
      const links = linksOf(drawn);
      assert.deepEqual(links.map((l) => l.href), [LINKS[CA]], 'one Link to the holder');
      assert.equal(links[0].inText, true, 'the Link stands in a Text');
    } else {
      assert.deepEqual(linksOf(drawn), [], 'no Link');
    }
  });
}

// ============================================================ 4. re-read while open

test('4. re-read while open: the mod starts one timer of PANE_REREAD_MS; after a move in the server a tick makes one panel_state call and the pane shows chat B and its link with no press of Refresh', async (t) => {
  const { mod, en, s, srv, clock, drawn } = await opened(t);
  shows(drawn, CA, 'set-up');
  const live = s.liveTimers();
  assert.equal(live.length, 1, `one live timer once the pane is open: ${JSON.stringify(s.timers.map((tm) => tm.ms))}`);
  assert.equal(live[0].ms, mod.PANE_REREAD_MS, 'every PANE_REREAD_MS');
  assert.equal(live[0].ms, 5000);
  clock.advance(FRESH_MS);
  moveTo(srv, CB);
  const before = reads(s);
  const redraws = s.invalidated;
  await Promise.allSettled(en.tick(s));
  await drainUnheld(s, srv);
  assert.equal(reads(s), before + 1, 'one panel_state call at the tick');
  assert.ok(s.invalidated > redraws, 'the mod asks for a redraw after the tick\'s read');
  const after = await drawPane(en, s);
  shows(after, CB, 'the drawing right after the tick');
  assert.equal(reads(s), before + 1, 'the drawing read nothing more: the tick\'s read is fresh');
  assert.deepEqual(s.callsOf('panel_change'), [], 'no press of anything');
});

// ============================================================ 5. not shown

test('5. not shown: with the pane listed but not shown, a tick calls nothing; once it is shown again, a tick reads', async (t) => {
  const { en, s, srv, clock } = await opened(t);
  assert.equal(s.liveTimers().length, 1, 'set-up: the timer runs');
  clock.advance(FRESH_MS);
  s.showPane(PANE, false);
  const calls = s.calls.length;
  await Promise.allSettled(en.tick(s));
  clock.advance(60);
  await drainUnheld(s, srv);
  assert.equal(s.calls.length, calls, `a tick while the pane is not shown calls nothing: ${JSON.stringify(s.calls.slice(calls))}`);
  s.showPane(PANE, true);
  assert.equal(s.liveTimers().length, 1, 'the timer still runs: the pane is still listed');
  await Promise.allSettled(en.tick(s));
  await drainUnheld(s, srv);
  assert.equal(s.calls.length, calls + 1, 'a tick once it is shown again reads panel_state once');
  assert.equal(s.calls.at(-1).tool, 'panel_state');
});

// ============================================================ 6. closed

test('6. closed: after ui.close of the pane (passed on, the pane is gone) the timer is cancelled and a tick calls nothing; drawing or opening the pane again starts exactly one timer', async (t) => {
  const { en, s, srv, clock } = await opened(t);
  assert.equal(s.liveTimers().length, 1, 'set-up: the timer runs');
  const { e, out } = await en.close(s, PANE);
  assert.ok(isPassed(out), 'ui.close is passed on');
  assert.equal(out.e, e, 'with the same e');
  assert.ok(!s.panes.some((p) => p.id === PANE), 'the pane is gone');
  assert.equal(s.liveTimers().length, 0, 'the timer is cancelled');
  clock.advance(FRESH_MS);
  const calls = s.calls.length;
  // The clock fires no cancelled timer; one that fired late anyway finds the
  // pane gone and reads nothing.
  for (const timer of s.timers) {
    try {
      await timer.fn(); // even a cancelled timer that fired late reads nothing
    } catch {
      // a late timer may throw; what counts is that it calls nothing
    }
  }
  await Promise.allSettled(en.tick(s));
  clock.advance(60);
  await drainUnheld(s, srv);
  assert.deepEqual(s.calls.slice(calls), [], 'nothing is called after the close');

  // Drawn again: exactly one new timer.
  const made = s.timers.length;
  await settledPane(en, s, srv);
  assert.equal(s.liveTimers().length, 1, 'one live timer after the pane is drawn again');
  assert.equal(s.timers.length, made + 1, 'exactly one timer started');

  // Closed and opened again from the button: one timer.
  await en.close(s, PANE);
  assert.equal(s.liveTimers().length, 0, 'set-up: cancelled again');
  const band = await above(en, s, srv);
  await pressBtn(s, buttonsOf(band).heyfleet, srv);
  await settledPane(en, s, srv);
  assert.equal(s.liveTimers().length, 1, 'one live timer after the pane is opened again');
});

test('6. closed without the event reaching the mod: when the pane is no longer listed, the next tick cancels the timer and reads nothing', async (t) => {
  const { en, s, srv, clock } = await opened(t);
  assert.equal(s.liveTimers().length, 1, 'set-up: the timer runs');
  clock.advance(FRESH_MS);
  s.dropPane(PANE);
  const calls = s.calls.length;
  await Promise.allSettled(en.tick(s));
  clock.advance(60);
  await drainUnheld(s, srv);
  assert.deepEqual(s.calls.slice(calls), [], 'the tick calls nothing');
  assert.equal(s.liveTimers().length, 0, 'the tick cancelled the timer');
});

// ============================================================ 7. one timer

test('7. one timer: many drawings of the pane and the band and two openings leave one live timer', async (t) => {
  const { en, s, srv } = await opened(t);
  const band = await above(en, s, srv);
  await pressBtn(s, buttonsOf(band).heyfleet, srv);
  for (let i = 0; i < 20; i += 1) {
    await drawPane(en, s);
    await en.render(s, 'AbovePrompt', BAND);
    await drainTurns(2);
  }
  await settledPane(en, s, srv);
  await pressBtn(s, buttonsOf(await above(en, s, srv)).heyfleet, srv);
  await settledPane(en, s, srv);
  assert.equal(s.liveTimers().length, 1, `one live timer: ${s.timers.length} made, ${s.liveTimers().length} live`);
});

// ============================================================ 8. off

for (const [label, env, mode] of [
  ['on the command line', { CLAUDE_CODE_ENTRYPOINT: 'cli' }, 'ok'],
  ['in the desktop app with panel_state rejected', { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }, 'reject'],
  ['in the desktop app with panel_state answering isError "unknown tool"', { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }, 'unknown'],
]) {
  test(`8. off ${label}: no timer is made, however the pane and the band are drawn`, async (t) => {
    const clock = useClock(t);
    const srv = stub();
    srv.mode = mode;
    const en = await engine({ answer: srv.answer });
    const s = installFakeAfter(en.session({ id: CA, env }), clock);
    t.after(() => {
      srv.releaseAll();
      s.cancelAllAfter();
    });
    for (let i = 0; i < 4; i += 1) {
      assert.ok(isPassed(await en.render(s, 'AbovePrompt', BAND)), 'the band passes');
      assert.ok(isPassed(await drawPane(en, s)), 'the pane passes');
      await drainUnheld(s, srv);
    }
    await drainUnheld(s, srv);
    await settledPane(en, s, srv);
    assert.equal(s.timers.length, 0, '$.clock.every was never called');
  });
}

// ============================================================ 9. order

test('9. order: a tick while a panel_change is held calls no panel_state until the change answers; a tick while a panel_state is in flight makes no second one', async (t) => {
  const { en, s, srv, clock, drawn } = await opened(t);
  clock.advance(FRESH_MS);
  srv.hold.panel_change = 1;
  fire(buttonsOf(drawn)[`at-once:${CODE_F}`]);
  await srv.waitForHeld('panel_change', 1);
  assert.equal(s.callsOf('panel_change').length, 1, 'set-up: a change in flight');
  const during = reads(s);
  en.tick(s);
  clock.advance(80);
  await drainUnheld(s, srv);
  assert.equal(reads(s), during, 'no panel_state while the change runs');
  srv.release('panel_change');
  await drainUnheld(s, srv);
  assert.ok(reads(s) <= during + 1, `at most one panel_state after the change: ${reads(s) - during}`);

  clock.advance(FRESH_MS);
  srv.hold.panel_state = 1;
  const before = reads(s);
  en.tick(s);
  await srv.waitForHeld('panel_state', 1);
  assert.equal(reads(s), before + 1, 'set-up: the tick reads panel_state, held');
  en.tick(s);
  clock.advance(20);
  await drainUnheld(s, srv);
  en.tick(s);
  const heldDraw = trackPromise(drawPane(en, s));
  // Let drawPane schedule its LOOK_WAIT_MS timer before advancing fake time.
  await drainUnheld(s, srv);
  clock.advance(40);
  await drainUnheld(s, srv);
  assert.equal(reads(s), before + 1, 'no second panel_state while one is in flight');
  assert.equal(heldDraw.settled, false, 'set-up: drawPane waits on the held read before LOOK_WAIT_MS');
  // Verify the held pane render finishes on fake LOOK_WAIT_MS expiry before releasing.
  clock.advance(LOOK_WAIT_MS - 40);
  await waitForSettled(heldDraw, 'held pane draw at LOOK_WAIT_MS');
  assert.equal(srv.held.length, 1, 'pane draw returned on LOOK_WAIT_MS expiry while panel_state is still held');
  clock.advance(40);
  await drainUnheld(s, srv);
  assert.equal(reads(s), before + 1, 'no second panel_state at or after LOOK_WAIT_MS expiry while one is in flight');
  srv.release('panel_state');
  await drainUnheld(s, srv);
  assert.ok(reads(s) <= before + 2, `no run of reads after it: ${reads(s) - before}`);
});

// ============================================================ 10. another pane

test('10. ui.close of another id passes on unchanged and leaves the timer running', async (t) => {
  const { en, s, srv, clock } = await opened(t);
  s.addPane('other-pane');
  const { e, out } = await en.close(s, 'other-pane', 'user');
  assert.ok(isPassed(out), 'passed on');
  assert.equal(out.e, e, 'with the same e');
  assert.deepEqual(out.e, { id: 'other-pane', origin: 'user' }, 'unchanged');
  assert.ok(!s.panes.some((p) => p.id === 'other-pane'), 'the other pane closed');
  assert.ok(s.panes.some((p) => p.id === PANE), 'the Heyfleet pane is still open');
  assert.equal(s.liveTimers().length, 1, 'the timer runs');
  clock.advance(FRESH_MS);
  const before = reads(s);
  await Promise.allSettled(en.tick(s));
  await drainUnheld(s, srv);
  assert.equal(reads(s), before + 1, 'a tick still reads');
});

// ============================================================ 2 with the real tool server, the switch as shipped

const FAST = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const C1 = '5f0c2a1e-0000-4000-8000-0000000000c1';
const C2 = '5f0c2a1e-0000-4000-8000-0000000000c2';

test('2 with the real tool server, the press switched off as shipped: the rows are text, and after a move a tick shows the new holder with no Link and no press of Refresh', { timeout: 120_000, skip: SKIP }, async (t) => {
  const clock = useClock(t);
  const h = connectHome(t);
  await h.installAll('claude-code', 'codex');
  h.befriend('claude-code', 'codex');
  h.withStore('claude-code', (store) => {
    assert.equal(setChat(store, { chat: C1, bot: 'kq', now: clock.now() - HOUR }).status, 'set');
    writeClaudeChat(store, C1, { pid: 4242, local: 'local_ab12-cd' });
    writeClaudeChat(store, C2, { pid: 4243, local: 'local_ef34-gh' });
  });
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 30_000 });
  const server = await startToolServer({
    harness: 'claude-code', home: h.home, input, output, pubsub: h.mail.client('cc-reread'), tokens: h.tokens, certs,
    mailroom: { ...FAST, onError: () => {} }, submitTimeoutMs: 300, choice: true,
  });
  let closed = false;
  const closeServer = async () => {
    if (closed) return;
    closed = true;
    client.end();
    await within(server.closed, 10_000, 'the claude-code tool server to close');
  };
  // Register on h.s so teardown runs LIFO before h.home is removed even on failure.
  h.s.onCleanup(closeServer);

  const inFlight = new Set();
  let s;
  try {
    await client.initialize();
    const en = await engine({
      answer: async (tool, args, { server: name }) => {
        if (name !== SERVER) throw new Error(`no server ${name}`);
        const call = client.call(tool, args ?? {});
        inFlight.add(call);
        try {
          return await call;
        } finally {
          inFlight.delete(call);
        }
      },
    });
    s = installFakeAfter(en.session({ id: C1 }), clock);
    const band = await drainRealSettled(en, s, inFlight, 'AbovePrompt', BAND);
    assert.ok(buttonsOf(band).heyfleet, `set-up: the button above the prompt: ${JSON.stringify(band).slice(0, 200)}`);
    await buttonsOf(band).heyfleet.onPress({ surface: 'desktop' });
    await drainRealCalls(s, inFlight);
    assert.ok(s.panes.some((p) => p.id === PANE && p.isShown), `set-up: the pane ${PANE} is open: ${JSON.stringify(s.opened)}`);
    const drawn = await drainRealSettled(en, s, inFlight, 'Pane', {}, { requestId: PANE });
    const lines = linesOf(drawn);
    assert.ok(lines.some((l) => l.includes(`kq/home — chat ${C1}`)), `the row names chat 1:\n${lines.join('\n')}`);
    assert.deepEqual(linksOf(drawn), [], 'no Link with the switch off');

    h.withStore('claude-code', (store) => assert.equal(setChat(store, { chat: C2, bot: 'kq', now: clock.now() }).status, 'set'));
    clock.advance(FRESH_MS + 300);
    const before = reads(s);
    await Promise.allSettled(en.tick(s));
    await drainRealCalls(s, inFlight);
    assert.equal(reads(s), before + 1, 'the tick read the panel');
    const after = await drawPane(en, s);
    const now = linesOf(after);
    assert.ok(now.some((l) => l.includes(`kq/home — chat ${C2}`)), `the row names chat 2 with no Refresh:\n${now.join('\n')}`);
    assert.ok(!now.some((l) => l.includes(`kq/home — chat ${C1}`)), 'and no longer chat 1');
    assert.deepEqual(linksOf(after), [], 'still no Link');
  } finally {
    s?.cancelAllAfter();
    await closeServer();
  }
});
