// Red-first tests for Group 2 of OpenSpec change `free-chat-name` (2026-12-31)
// in Claude Code's mod (`plugins/claude-code/hooks/mod.js`):
//   - Held non-Orca-home mailbox rows render a `Free` button beside the row
//     both when `press: false` and when `press: true` with a `Link`
//   - Unheld rows (`chat: null`) and `homeChat: true` rows render NO `Free`
//     button
//   - Pressing `Free` sends `panel_change` `{ action: 'free', mailbox, chat }`
//     (`asApp: true`), refreshes `panel.state`, and shows the result text in
//     `panel.note`
//   - Non-redacted stale-holder refusal (with `structuredContent`) updates the
//     pane to the new holder and shows the refusal text in `panel.note`
//   - Text-only MCP error copy refusal WITHOUT `structuredContent` (Claude
//     Code model-copy redaction on `isError: true`) still displays the refusal
//     text in `panel.note` AND immediately fetches fresh `panel_state` so the
//     pane repaints with the new holder instead of keeping the stale holder
//     painted (verified against both stand-in server and real `claude-code`
//     `startToolServer` behind `modelCopy`).
//
// Spec: openspec/changes/free-chat-name/specs/chat-views/spec.md,
//   openspec/changes/free-chat-name/design.md (2026-12-31).
//
// Written by a separate test author against the specification and public
// interface before implementation. Zero real-time sleeps or deadlines: fixed
// timestamps, manual `Date` / `$.clock.after` mocking, `setImmediate` turn
// draining, and `timeoutMs: null` on MCP clients.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startToolServer } from '../../core/tool-server.js';
import { setChat } from '../../core/chats.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { connectHome } from '../core/helpers/connect-home.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { certs, HOUR } from '../core/helpers/messages.js';
import {
  engine, elementsOf, allText, linksOf, buttonsOf, result, errorResult,
} from './mod-engine.js';

const TS = { skip: SKIP };
const FAST = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };

const SERVER = 'plugin:heyfleet:heyfleet';
const PANE = 'heyfleet-panel';
const AT_ONCE_LINE =
  'Start at once means that every job from any chat of that app starts at once, without a question. This can be changed back in the panel at any time.';
const CODE_ME = 'A'.repeat(52);
const CODE_F = 'B'.repeat(52);

const C1 = '5f0c2a1e-0000-4000-8000-0000000000c1';
const C2 = '5f0c2a1e-0000-4000-8000-0000000000c2';
const C3 = '5f0c2a1e-0000-4000-8000-0000000000c3';
const LINK_C1 = 'claude://code/continue?session=local_ab12-c1';
const LINK_C2 = 'claude://code/continue?session=local_ab12-c2';

const BASE_TIME = Date.UTC(2027, 0, 15, 10, 0, 0);
const SINCE = BASE_TIME - HOUR;
const BAND = { hasSurvey: false, isWorking: false };
const turn = () => new Promise((resolve) => setImmediate(resolve));

function useClock(t, now = BASE_TIME) {
  let current = now;
  t.mock.timers.enable({ apis: ['Date'], now: current });
  return {
    now: () => current,
    advance(ms) {
      current += ms;
      t.mock.timers.setTime(current);
    },
  };
}

function installFakeAfter(s, clock) {
  const entries = [];
  s.$.clock.after = (ms, fn) => {
    const entry = { at: clock.now() + ms, ms, fn, cancelled: false, fired: false };
    entries.push(entry);
    return { cancel: () => { entry.cancelled = true; } };
  };
  return s;
}

async function drain(s, maxTurns = 40) {
  for (let i = 0; i < maxTurns; i += 1) {
    await turn();
    if (s.pending === 0 && i >= 6) break;
  }
  assert.equal(s.pending, 0, 'all in-flight MCP calls finished');
}

async function drawPane(en, s) {
  await en.render(s, 'AbovePrompt', BAND);
  await drain(s);
  const drawn = await en.render(s, 'Pane', {}, { requestId: PANE });
  await drain(s);
  return en.render(s, 'Pane', {}, { requestId: PANE });
}

async function pressBtn(s, btn) {
  assert.ok(btn && typeof btn.onPress === 'function', 'button has onPress');
  await btn.onPress({ surface: 'desktop' });
  await drain(s);
}

const freeButtonsOf = (tree) =>
  elementsOf(tree)
    .filter((el) => el.type === 'Button' && String(el.props.label).trim() === 'Free')
    .map((el) => el.props);

function stateOf(mailboxes, over = {}) {
  return {
    app: 'claude-code',
    address: 'owner/mac-a/claude-code',
    connected: true,
    problem: null,
    code: CODE_ME,
    codeProblem: null,
    friends: [{ address: 'owner/mac-b/codex', account: 'owner@example.com', code: CODE_F, state: 'friend', jobs: 'ask' }],
    addedYou: [],
    mailboxes,
    atOnceLine: AT_ONCE_LINE,
    pressOn: false,
    ...over,
  };
}

function assertCallsShape(s) {
  for (const c of s.calls) {
    assert.equal(c.server, SERVER, `${c.tool}: plugin server`);
    assert.deepEqual(c.options, { asApp: true }, `${c.tool}: asApp`);
  }
}

// ============================================================ Rendering Free button

test('claude-code mod: held non-Orca-home rows render Free buttons (both press:false and press:true with Link); unheld and homeChat rows render no Free button', async (t) => {
  const clock = useClock(t);
  const initial = stateOf([
    { bot: 'kq', name: 'home', chat: C1, since: SINCE, fallback: false, press: false },
    { bot: 'kq', name: 'review', chat: C2, since: SINCE, fallback: false, press: true, link: LINK_C2 },
    { bot: 'orca-bot', name: 'home', chat: C3, since: null, fallback: false, press: false, homeChat: true },
    { bot: 'main', name: 'home', chat: null, since: null, fallback: true, press: false },
    { bot: 'qa', name: 'review', chat: null, since: null, fallback: false, press: false },
  ], { pressOn: true });

  const changes = [];
  const en = await engine({
    answer: async (tool, args) => {
      if (tool === 'panel_state') return result(initial);
      if (tool === 'panel_change') {
        changes.push(args);
        return { content: [{ type: 'text', text: `Freed ${args.mailbox} from chat ${args.chat}.` }], structuredContent: { result: { status: 'freed', text: `Freed ${args.mailbox} from chat ${args.chat}.` }, state: initial } };
      }
      throw new Error(`unexpected ${tool}`);
    },
  });
  const s = installFakeAfter(en.session({ id: C1 }), clock);
  const drawn = await drawPane(en, s);

  const frees = freeButtonsOf(drawn);
  assert.equal(frees.length, 2, `exactly two Free buttons (kq/home and kq/review, not homeChat or unheld):\n${allText(drawn)}`);
  // Unique keys so both are addressable in buttonsOf.
  assert.notEqual(frees[0].key, frees[1].key, 'each held row Free button has a distinct key');
  // Link on kq/review stays intact inside a Text element.
  const links = linksOf(drawn);
  assert.equal(links.length, 1, `Link preserved beside Free button: ${JSON.stringify(links)}`);
  assert.equal(links[0].href, LINK_C2);
  assert.equal(links[0].inText, true);

  // Pressing each Free button sends the exact { action: 'free', mailbox, chat } for its row.
  await pressBtn(s, frees[0]);
  await pressBtn(s, frees[1]);
  assert.deepEqual(changes, [
    { action: 'free', mailbox: 'kq/home', chat: C1 },
    { action: 'free', mailbox: 'kq/review', chat: C2 },
  ]);
  assertCallsShape(s);
});

test('claude-code mod: pressing Free updates panel.state and displays the result text in panel.note', async (t) => {
  const clock = useClock(t);
  const before = stateOf([
    { bot: 'kq', name: 'home', chat: C1, since: SINCE, fallback: false, press: true, link: LINK_C1 },
    { bot: 'main', name: 'home', chat: null, since: null, fallback: true, press: false },
  ], { pressOn: true });
  const after = stateOf([
    { bot: 'main', name: 'home', chat: null, since: null, fallback: true, press: false },
  ], { pressOn: true });
  const resultText = `Freed kq/home from chat ${C1}.`;

  let current = before;
  const changes = [];
  const en = await engine({
    answer: async (tool, args) => {
      if (tool === 'panel_state') return result(current);
      if (tool === 'panel_change') {
        changes.push(args);
        current = after;
        return { content: [{ type: 'text', text: resultText }], structuredContent: { result: { status: 'freed', text: resultText }, state: after } };
      }
      throw new Error(`unexpected ${tool}`);
    },
  });
  const s = installFakeAfter(en.session({ id: C1 }), clock);
  const drawnBefore = await drawPane(en, s);
  const [freeBtn] = freeButtonsOf(drawnBefore);
  assert.ok(freeBtn, `Free button rendered:\n${allText(drawnBefore)}`);

  await pressBtn(s, freeBtn);
  assert.deepEqual(changes, [{ action: 'free', mailbox: 'kq/home', chat: C1 }]);
  assertCallsShape(s);

  const drawnAfter = await en.render(s, 'Pane', {}, { requestId: PANE });
  const textAfter = allText(drawnAfter);
  assert.ok(textAfter.includes(resultText), `result text shown in pane note:\n${textAfter}`);
  assert.ok(!textAfter.includes(`kq/home — chat ${C1}`), `freed row gone from refreshed pane:\n${textAfter}`);
  assert.deepEqual(freeButtonsOf(drawnAfter), [], 'no Free button left once only unheld fallback remains');
});

// ============================================================ Stale-holder refusals (structured & text-only model copy)

test('claude-code mod: non-redacted stale-holder refusal (isError: true WITH structuredContent) shows refusal note and repaints new holder C2', async (t) => {
  const clock = useClock(t);
  const staleState = stateOf([
    { bot: 'kq', name: 'home', chat: C1, since: SINCE, fallback: false, press: false },
    { bot: 'main', name: 'home', chat: null, since: null, fallback: true, press: false },
  ]);
  const freshState = stateOf([
    { bot: 'kq', name: 'home', chat: C2, since: BASE_TIME, fallback: false, press: false },
    { bot: 'main', name: 'home', chat: null, since: null, fallback: true, press: false },
  ]);
  const refusalText = 'nothing was changed: another chat now holds kq/home; the panel now shows who holds it';

  const en = await engine({
    answer: async (tool) => {
      if (tool === 'panel_state') return result(staleState);
      if (tool === 'panel_change') {
        return {
          content: [{ type: 'text', text: refusalText }],
          structuredContent: { result: { status: 'refused', text: refusalText }, state: freshState },
          isError: true,
        };
      }
      throw new Error(`unexpected ${tool}`);
    },
  });
  const s = installFakeAfter(en.session({ id: C1 }), clock);
  const drawnBefore = await drawPane(en, s);
  const [freeBtn] = freeButtonsOf(drawnBefore);
  assert.ok(freeBtn, 'Free button rendered on stale row');

  await pressBtn(s, freeBtn);
  const drawnAfter = await en.render(s, 'Pane', {}, { requestId: PANE });
  const textAfter = allText(drawnAfter);
  assert.ok(textAfter.includes(refusalText), `refusal text shown in panel.note:\n${textAfter}`);
  assert.ok(textAfter.includes(`chat ${C2}`), `pane repainted with new holder C2:\n${textAfter}`);
  assert.ok(!textAfter.includes(`chat ${C1}`), `stale holder C1 no longer painted:\n${textAfter}`);
});

test('claude-code mod: text-only MCP error copy refusal WITHOUT structuredContent displays refusal note AND fetches fresh panel_state to replace stale C1 with C2', async (t) => {
  const clock = useClock(t);
  const staleState = stateOf([
    { bot: 'kq', name: 'home', chat: C1, since: SINCE, fallback: false, press: false },
    { bot: 'main', name: 'home', chat: null, since: null, fallback: true, press: false },
  ]);
  const freshState = stateOf([
    { bot: 'kq', name: 'home', chat: C2, since: BASE_TIME, fallback: false, press: false },
    { bot: 'main', name: 'home', chat: null, since: null, fallback: true, press: false },
  ]);
  const freedState = stateOf([
    { bot: 'main', name: 'home', chat: null, since: null, fallback: true, press: false },
  ]);
  const refusalText = 'nothing was changed: another chat now holds kq/home; the panel now shows who holds it';
  const freedText = `Freed kq/home from chat ${C2}.`;

  let current = staleState;
  const changes = [];
  const en = await engine({
    answer: async (tool, args) => {
      if (tool === 'panel_state') return result(current);
      if (tool === 'panel_change') {
        changes.push(args);
        if (args.chat === C1) {
          // Behind the scenes, C2 now holds kq/home; Claude Code strips structuredContent on isError: true.
          current = freshState;
          return errorResult(refusalText);
        }
        assert.deepEqual(args, { action: 'free', mailbox: 'kq/home', chat: C2 });
        current = freedState;
        return {
          content: [{ type: 'text', text: freedText }],
          structuredContent: { result: { status: 'freed', text: freedText }, state: freedState },
        };
      }
      throw new Error(`unexpected ${tool}`);
    },
  });
  const s = installFakeAfter(en.session({ id: C1 }), clock);
  const drawnBefore = await drawPane(en, s);
  assert.ok(allText(drawnBefore).includes(`chat ${C1}`), 'set-up: stale C1 painted');
  const [freeBtn] = freeButtonsOf(drawnBefore);
  assert.ok(freeBtn, 'Free button rendered on stale row');

  const stateCallsBefore = s.callsOf('panel_state').length;
  // Do NOT advance clock past FRESH_MS: the refresh must be triggered by the text-only refusal itself, not FRESH_MS!
  await pressBtn(s, freeBtn);

  assert.ok(
    s.callsOf('panel_state').length > stateCallsBefore,
    `mod MUST fetch fresh panel_state after text-only refusal (before=${stateCallsBefore}, after=${s.callsOf('panel_state').length})`,
  );
  const drawnAfter = await en.render(s, 'Pane', {}, { requestId: PANE });
  const textAfter = allText(drawnAfter);
  assert.ok(textAfter.includes(refusalText), `refusal text preserved in panel.note:\n${textAfter}`);
  assert.ok(textAfter.includes(`chat ${C2}`), `pane repainted with fresh holder C2:\n${textAfter}`);
  assert.ok(!textAfter.includes(`chat ${C1}`), `stale holder C1 no longer painted:\n${textAfter}`);
  assert.ok(!Object.keys(buttonsOf(drawnAfter)).some((k) => k.includes(C1)), `stale C1 Free button removed: ${Object.keys(buttonsOf(drawnAfter))}`);
  const refreshedFrees = freeButtonsOf(drawnAfter);
  assert.equal(refreshedFrees.length, 1, `refreshed holder C2 keeps one Free button:\n${textAfter}`);

  // Pressing the refreshed Free button frees C2 and updates the pane.
  await pressBtn(s, refreshedFrees[0]);
  assert.deepEqual(changes, [
    { action: 'free', mailbox: 'kq/home', chat: C1 },
    { action: 'free', mailbox: 'kq/home', chat: C2 },
  ]);
  const drawnFreed = await en.render(s, 'Pane', {}, { requestId: PANE });
  const textFreed = allText(drawnFreed);
  assert.ok(textFreed.includes(freedText), `result text shown after freeing C2:\n${textFreed}`);
  assert.ok(!textFreed.includes(`kq/home — chat ${C2}`), `kq/home row for C2 gone after freeing:\n${textFreed}`);
  assert.deepEqual(freeButtonsOf(drawnFreed), [], 'no Free button left once kq/home is freed');
  assertCallsShape(s);
});

// ============================================================ End-to-end: real claude-code tool server + modelCopy

function modelCopy(answer) {
  const content = Array.isArray(answer?.content) ? answer.content : [];
  if (answer?.isError === true) return { content, isError: true };
  const sc = answer?.structuredContent;
  if (!sc || typeof sc !== 'object') return { content, isError: false };
  return { content: [{ type: 'text', text: JSON.stringify(sc) }], isError: false };
}

test('claude-code mod + real tool server behind modelCopy: stale Free click triggers text-only refusal, keeps C2 in store, refreshes pane to C2, and keeps refusal note', TS, async (t) => {
  const h = connectHome(t);
  await h.install('claude-code');
  const clock = useClock(t);
  h.withStore('claude-code', (store) => {
    assert.equal(setChat(store, { chat: C1, bot: 'kq', name: 'home', now: SINCE }).status, 'set');
  });

  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: null });
  const server = await startToolServer({
    harness: 'claude-code',
    home: h.home,
    input,
    output,
    pubsub: h.mail.client('cc-mod-free'),
    tokens: h.tokens,
    certs,
    mailroom: { ...FAST, onError: () => {} },
    submitTimeoutMs: 300,
    choice: true,
    panelPress: false,
  });
  t.after(async () => {
    client.end();
    await server.closed;
  });
  await client.initialize();

  const en = await engine({
    answer: async (tool, args, { server: srvName }) => {
      assert.equal(srvName, SERVER);
      return modelCopy(await client.call(tool, args ?? {}));
    },
  });
  const s = installFakeAfter(en.session({ id: C1 }), clock);
  const drawnBefore = await drawPane(en, s);
  assert.ok(allText(drawnBefore).includes(`chat ${C1}`), `set-up: C1 painted:\n${allText(drawnBefore)}`);
  const [freeBtn] = freeButtonsOf(drawnBefore);
  assert.ok(freeBtn, `Free button rendered:\n${allText(drawnBefore)}`);

  // Chat C2 takes kq/home behind the panel's back.
  h.withStore('claude-code', (store) => {
    assert.equal(setChat(store, { chat: C2, bot: 'kq', name: 'home', now: BASE_TIME }).status, 'set');
  });

  const stateCallsBefore = s.callsOf('panel_state').length;
  await pressBtn(s, freeBtn);

  // Store still holds C2; mod fetched fresh panel_state after modelCopy stripped structuredContent on isError: true.
  assert.equal(h.dump('claude-code').chats.find((r) => r.bot === 'kq' && r.name === 'home')?.chat_id, C2, 'C2 still holds kq/home in store');
  assert.ok(s.callsOf('panel_state').length > stateCallsBefore, 'fresh panel_state requested after text-only refusal');
  const drawnAfter = await en.render(s, 'Pane', {}, { requestId: PANE });
  const textAfter = allText(drawnAfter);
  assert.match(textAfter, /another chat now holds kq\/home/i, `refusal note shown:\n${textAfter}`);
  assert.ok(textAfter.includes(`chat ${C2}`), `pane repainted with C2:\n${textAfter}`);
  assert.ok(!textAfter.includes(`chat ${C1}`), `stale C1 replaced:\n${textAfter}`);
  assert.ok(!Object.keys(buttonsOf(drawnAfter)).some((k) => k.includes(C1)), `stale C1 Free button removed: ${Object.keys(buttonsOf(drawnAfter))}`);
  const refreshedFrees = freeButtonsOf(drawnAfter);
  assert.equal(refreshedFrees.length, 1, `refreshed holder C2 has one Free button while refusal note is shown:\n${textAfter}`);

  // Pressing the refreshed Free button sends { action: 'free', mailbox: 'kq/home', chat: C2 } and actually frees C2 in store.db.
  await pressBtn(s, refreshedFrees[0]);
  assert.deepEqual(
    s.callsOf('panel_change').map((c) => c.args),
    [
      { action: 'free', mailbox: 'kq/home', chat: C1 },
      { action: 'free', mailbox: 'kq/home', chat: C2 },
    ],
  );
  assert.equal(h.dump('claude-code').chats.find((r) => r.bot === 'kq' && r.name === 'home'), undefined, 'C2 freed in store');
  const drawnFreed = await en.render(s, 'Pane', {}, { requestId: PANE });
  const textFreed = allText(drawnFreed);
  assert.ok(textFreed.includes(`Freed kq/home from chat ${C2}.`), `freed result shown:\n${textFreed}`);
  assert.deepEqual(freeButtonsOf(drawnFreed), [], 'no Free button left after freeing C2');
});
