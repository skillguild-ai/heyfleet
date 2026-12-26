// Tests of the mailboxes of an app on this computer: core/mailboxes.js
// listMailboxes and mailboxesText, on a real store.
// Written from the requirement and the public interface, not from the code
// (2026-12-25): spec chat-views "The panel of an app" (which mailboxes are
// listed, each once; a held one by its chat id and when it took the name; one
// that no chat holds says so; scenario "The mailboxes"), harness-plugins "The
// same tools everywhere" (`friends` `mailboxes`, each chat by its id, no
// title); design.md of the change hand-over-jobs-with-trust-per-friend,
// decisions 42 and 43 (a message for a bare name counts as its `home`; only a
// message that a chat could read counts: unread, unexpired, a report of
// Heyfleet or from a friend not removed since it came).
//
// The store is real, under <repo>/.tmp. core/mailboxes.js is loaded in each
// test, so that a missing module fails each test by name.

process.env.TZ = 'UTC'; // localTime gives the local time

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setChat } from '../../core/chats.js';
import { removeFriend, idText } from '../../core/friends.js';
import { localTime } from '../../core/sent.js';
import * as receive from '../../core/receive.js';
import { A, B, C, T0, MINUTE, HOUR, DAY, certs, mid, notice, setup, befriend, fakePubSub } from './helpers/messages.js';

const T = { timeout: 30_000 };
const load = () => import('../../core/mailboxes.js');

// Chat ids as a harness gives them.
const C1 = '019b2e3a-7c41-7d22-9e10-0000000000e1';
const C2 = '019b2e3a-7c41-7d22-9e10-0000000000e2';
const C3 = '019b2e3a-7c41-7d22-9e10-0000000000e3';

// T0 is 2027-01-15 08:00 UTC.
const at = (hh, mm = 0) => T0 + (hh - 8) * HOUR + mm * MINUTE;
const NINE = at(9);
const NOW = at(12);

const HEADER = 'mailboxes of this app on this computer:';
const held = (pair, chat, since) => `${pair} — chat ${chat} since ${localTime(since)}`;
const free = (pair) => `${pair} — held by no chat`;
const FALLBACK = ' — the fallback name';

const row = (bot, name, chat = null, since = null, fallback = false) => ({ bot, name, chat, since, fallback });

function store(t) {
  const ctx = setup(t, { prefix: 'mailboxes-', acquire: false, storeNow: () => T0 });
  befriend(ctx.store, B); // B is a friend since T0 - DAY
  return ctx;
}

function hold(s, chat, bot, name = 'home', now = NINE) {
  assert.equal(setChat(s, { chat, bot, name, now }).status, 'set', `set-up: ${chat} holds ${bot}/${name}`);
}

// One row of `messages`, as the receiver or a report writes it. toChat may be
// '' or null (a row from before chat names).
let n = 0;
function put(s, { kind = 'notice', from = B, toBot, toChat = '', created = at(10), expires = at(10) + DAY, state = 'unread', removed = null } = {}) {
  n += 1;
  const id = kind === 'report' ? `report-${String(n).padStart(32, '0')}` : String(n).padStart(32, '0');
  s.db
    .prepare(
      `INSERT INTO messages (message_id, kind, from_id, from_bot, from_address, to_bot, to_chat, reply_to, body, created, expires, account, outcome, wake, state, removed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'none', 1, ?, ?)`,
    )
    .run(
      id,
      kind,
      kind === 'report' ? null : idText(from.id),
      kind === 'report' ? null : 'kq-b',
      kind === 'report' ? null : 'owner/mac-b/codex/kq-b',
      toBot,
      toChat,
      kind === 'report' ? null : 'owner/mac-b/codex/kq-b/home',
      `a message for ${toBot}`,
      created,
      expires,
      kind === 'report' ? null : 'b-msg@my-gcp-project.iam.gserviceaccount.com',
      state,
      removed,
    );
  return id;
}

const pairs = (rows) => rows.map((r) => `${r.bot}/${r.name}`);

function assertNoTitle(rows, text) {
  for (const r of rows) {
    assert.deepEqual(Object.keys(r).sort(), ['bot', 'chat', 'fallback', 'name', 'since'], `a row has only its fields, no title: ${JSON.stringify(r)}`);
  }
  if (text !== undefined) assert.doesNotMatch(text, /title/i, text);
}

// ============================================================ the spec scenario

test('The mailboxes: kq/home once with chat 1 and 09:00; main/home and qa/review each held by no chat', T, async (t) => {
  const { listMailboxes, mailboxesText } = await load();
  const { store: s } = store(t);
  hold(s, C1, 'kq', 'home', NINE);
  put(s, { toBot: 'kq', toChat: '' }); // no chat name
  put(s, { toBot: 'qa', toChat: 'review' });
  const rows = listMailboxes(s, { fallback: 'main', now: NOW });
  assert.deepEqual(rows, [row('kq', 'home', C1, NINE), row('main', 'home', null, null, true), row('qa', 'review')]);
  const text = mailboxesText(rows);
  assert.equal(text, [HEADER, held('kq/home', C1, NINE), `${free('main/home')}${FALLBACK}`, free('qa/review')].join('\n'));
  assert.ok(text.includes(localTime(NINE)), 'the time chat 1 took the name');
  assertNoTitle(rows, text);
});

// ============================================================ held pairs

test('every pair in chats is listed with its chat id and set_at, sorted by name, then chat name', T, async (t) => {
  const { listMailboxes } = await load();
  const { store: s } = store(t);
  hold(s, C2, 'qa', 'home', at(10, 30));
  hold(s, C1, 'kq', 'review', at(9, 15));
  hold(s, C3, 'kq', 'home', at(11));
  const rows = listMailboxes(s, { fallback: 'main', now: NOW });
  assert.deepEqual(rows, [
    row('kq', 'home', C3, at(11)),
    row('kq', 'review', C1, at(9, 15)),
    row('main', 'home', null, null, true),
    row('qa', 'home', C2, at(10, 30)),
  ]);
  assertNoTitle(rows);
});

test('a pair that moved shows the chat that holds it now, and since when that chat took it', T, async (t) => {
  const { listMailboxes } = await load();
  const { store: s } = store(t);
  hold(s, C1, 'kq', 'home', NINE);
  hold(s, C2, 'kq', 'home', at(11)); // C2 takes kq/home from C1
  const rows = listMailboxes(s, { fallback: 'main', now: NOW });
  assert.deepEqual(rows.find((r) => r.bot === 'kq'), row('kq', 'home', C2, at(11)));
  assert.equal(rows.filter((r) => r.bot === 'kq').length, 1);
});

// ============================================================ the fallback row

test('the fallback name with home is listed when nothing else is, marked fallback and held by no chat', T, async (t) => {
  const { listMailboxes, mailboxesText } = await load();
  const { store: s } = store(t);
  const rows = listMailboxes(s, { fallback: 'main', now: NOW });
  assert.deepEqual(rows, [row('main', 'home', null, null, true)]);
  assert.equal(mailboxesText(rows), [HEADER, `${free('main/home')}${FALLBACK}`].join('\n'));
});

test('the fallback held by a chat is one row, with its chat and time, and still marked fallback', T, async (t) => {
  const { listMailboxes, mailboxesText } = await load();
  const { store: s } = store(t);
  hold(s, C1, 'main', 'home', NINE);
  put(s, { toBot: 'main', toChat: '' });
  const rows = listMailboxes(s, { fallback: 'main', now: NOW });
  assert.deepEqual(rows, [row('main', 'home', C1, NINE, true)]);
  assert.equal(mailboxesText(rows), [HEADER, `${held('main/home', C1, NINE)}${FALLBACK}`].join('\n'));
});

test('the fallback may be given as a function, read at the call; only its home is marked fallback', T, async (t) => {
  const { listMailboxes } = await load();
  const { store: s } = store(t);
  let fallback = 'ops';
  hold(s, C1, 'main', 'home', NINE);
  hold(s, C2, 'ops', 'review', NINE);
  const first = listMailboxes(s, { fallback: () => fallback, now: NOW });
  assert.deepEqual(first, [row('main', 'home', C1, NINE), row('ops', 'home', null, null, true), row('ops', 'review', C2, NINE)]);
  fallback = 'main';
  const second = listMailboxes(s, { fallback: () => fallback, now: NOW });
  assert.deepEqual(second, [row('main', 'home', C1, NINE, true), row('ops', 'review', C2, NINE)]);
});

// ============================================================ pairs that a message waits for

test('a message for a bare name (to_chat empty or NULL) counts as one for its home, and the pair is listed once', T, async (t) => {
  const { listMailboxes } = await load();
  const { store: s } = store(t);
  put(s, { toBot: 'kq', toChat: '' });
  put(s, { toBot: 'kq', toChat: null });
  put(s, { toBot: 'kq', toChat: 'home' });
  put(s, { toBot: 'qa', toChat: null });
  const rows = listMailboxes(s, { fallback: 'main', now: NOW });
  assert.deepEqual(rows, [row('kq', 'home'), row('main', 'home', null, null, true), row('qa', 'home')]);
  assert.ok(!rows.some((r) => r.name === '' || r.name === null), 'no empty chat name beside home');
});

test('a message for a bare name whose home a chat holds adds no second row', T, async (t) => {
  const { listMailboxes } = await load();
  const { store: s } = store(t);
  hold(s, C1, 'kq', 'home', NINE);
  put(s, { toBot: 'kq', toChat: '' });
  put(s, { toBot: 'kq', toChat: null });
  assert.deepEqual(listMailboxes(s, { fallback: 'main', now: NOW }), [row('kq', 'home', C1, NINE), row('main', 'home', null, null, true)]);
});

test('a message for a named pair that no chat holds lists that pair as held by no chat, also when the name\'s home is held', T, async (t) => {
  const { listMailboxes, mailboxesText } = await load();
  const { store: s } = store(t);
  hold(s, C1, 'kq', 'home', NINE);
  put(s, { toBot: 'kq', toChat: 'review' });
  const rows = listMailboxes(s, { fallback: 'main', now: NOW });
  assert.deepEqual(rows, [row('kq', 'home', C1, NINE), row('kq', 'review'), row('main', 'home', null, null, true)]);
  assert.ok(mailboxesText(rows).split('\n').includes(free('kq/review')), mailboxesText(rows));
});

test('a notice stored by the real receiver for a bare name counts as its home', T, async (t) => {
  const { listMailboxes } = await load();
  const ctx = setup(t, { prefix: 'mailboxes-', acquire: true, storeNow: () => T0 });
  befriend(ctx.store, B);
  const m = notice({ n: 1, toBot: 'kq', toChat: '', created: T0, expires: T0 + DAY });
  const out = await receive.receiveBatch({
    lease: ctx.lease,
    pubsub: fakePubSub(),
    subscription: `inbox-${idText(A.id)}`,
    identity: A,
    batch: [m.pulled],
    now: T0 + MINUTE,
    certs,
  });
  assert.deepEqual(out.results.map((r) => r.result), ['stored'], 'set-up: stored');
  assert.deepEqual(listMailboxes(ctx.store, { fallback: 'main', now: T0 + 2 * MINUTE }), [row('kq', 'home'), row('main', 'home', null, null, true)]);
});

test('a report of Heyfleet counts, with no friend behind it', T, async (t) => {
  const { listMailboxes } = await load();
  const { store: s } = store(t);
  put(s, { kind: 'report', toBot: 'ops', toChat: '' });
  put(s, { kind: 'report', toBot: 'qa', toChat: 'review' });
  assert.deepEqual(listMailboxes(s, { fallback: 'main', now: NOW }), [row('main', 'home', null, null, true), row('ops', 'home'), row('qa', 'review')]);
});

test('an end of a job from a friend counts as a notice does', T, async (t) => {
  const { listMailboxes } = await load();
  const { store: s } = store(t);
  put(s, { kind: 'end', toBot: 'qa', toChat: 'review' });
  assert.deepEqual(pairs(listMailboxes(s, { fallback: 'main', now: NOW })), ['main/home', 'qa/review']);
});

// ============================================================ messages that no chat could read

test('an expired message is left out; one that expires later counts', T, async (t) => {
  const { listMailboxes } = await load();
  const { store: s } = store(t);
  put(s, { toBot: 'old', toChat: '', expires: NOW - MINUTE });
  put(s, { toBot: 'edge', toChat: '', expires: NOW }); // expires is not after now
  put(s, { kind: 'report', toBot: 'gone', toChat: '', expires: NOW - 1 });
  put(s, { toBot: 'kq', toChat: '', expires: NOW + MINUTE });
  assert.deepEqual(pairs(listMailboxes(s, { fallback: 'main', now: NOW })), ['kq/home', 'main/home']);
});

test('a read message is left out, a notice and a report alike', T, async (t) => {
  const { listMailboxes } = await load();
  const { store: s } = store(t);
  put(s, { toBot: 'qa', toChat: 'review', state: 'read' });
  put(s, { kind: 'report', toBot: 'ops', toChat: '', state: 'read' });
  assert.deepEqual(pairs(listMailboxes(s, { fallback: 'main', now: NOW })), ['main/home']);
});

test('a notice from a friend that was removed after it came is left out', T, async (t) => {
  const { listMailboxes } = await load();
  const { store: s } = store(t);
  put(s, { toBot: 'qa', toChat: 'review', created: at(10) });
  assert.deepEqual(pairs(listMailboxes(s, { fallback: 'main', now: NOW })), ['main/home', 'qa/review'], 'set-up: it counts while B is a friend');
  assert.equal(removeFriend(s, { peerId: B.id, now: at(11) }).outcome, 'removed');
  assert.deepEqual(pairs(listMailboxes(s, { fallback: 'main', now: NOW })), ['main/home']);
});

test('a notice that came before its friend was removed stays out after the friend is added again; one that came after counts', T, async (t) => {
  const { listMailboxes } = await load();
  const { store: s } = store(t);
  assert.equal(removeFriend(s, { peerId: B.id, now: at(10) }).outcome, 'removed');
  befriend(s, B, { now: at(10, 30), card: false, helloId: mid(0xf2) }); // a friend again
  // Unread and not marked removed, as an older version or a clock ahead can leave it.
  put(s, { toBot: 'qa', toChat: 'review', created: at(9) });
  put(s, { toBot: 'qa', toChat: 'old', created: at(10) - 1, removed: null });
  put(s, { toBot: 'kq', toChat: '', created: at(11) });
  assert.deepEqual(pairs(listMailboxes(s, { fallback: 'main', now: NOW })), ['kq/home', 'main/home']);
});

test('a notice marked removed, or from one who is no friend, is left out', T, async (t) => {
  const { listMailboxes } = await load();
  const { store: s } = store(t);
  put(s, { toBot: 'qa', toChat: 'review', removed: at(10, 30) });
  put(s, { from: C, toBot: 'ops', toChat: '' }); // C was never added
  assert.deepEqual(pairs(listMailboxes(s, { fallback: 'main', now: NOW })), ['main/home']);
});

// ============================================================ all groups at once

test('each pair once across the three groups: held, fallback, and waited for', T, async (t) => {
  const { listMailboxes, mailboxesText } = await load();
  const { store: s } = store(t);
  hold(s, C1, 'kq', 'home', NINE);
  hold(s, C2, 'kq', 'review', at(10));
  put(s, { toBot: 'kq', toChat: '' });
  put(s, { toBot: 'kq', toChat: 'review' });
  put(s, { toBot: 'main', toChat: null });
  put(s, { toBot: 'main', toChat: 'home' });
  put(s, { kind: 'report', toBot: 'kq', toChat: 'review' });
  put(s, { toBot: 'qa', toChat: 'review' });
  put(s, { toBot: 'qa', toChat: 'review' });
  const rows = listMailboxes(s, { fallback: 'main', now: NOW });
  assert.deepEqual(rows, [
    row('kq', 'home', C1, NINE),
    row('kq', 'review', C2, at(10)),
    row('main', 'home', null, null, true),
    row('qa', 'review'),
  ]);
  const text = mailboxesText(rows);
  assert.equal(
    text,
    [HEADER, held('kq/home', C1, NINE), held('kq/review', C2, at(10)), `${free('main/home')}${FALLBACK}`, free('qa/review')].join('\n'),
  );
  assertNoTitle(rows, text);
});

test('now defaults to the time of the call', T, async (t) => {
  const { listMailboxes } = await load();
  const { store: s } = store(t);
  const real = Date.now();
  put(s, { toBot: 'old', toChat: '', created: real - DAY, expires: real - HOUR });
  put(s, { toBot: 'kq', toChat: '', created: real - HOUR, expires: real + DAY });
  assert.deepEqual(pairs(listMailboxes(s, { fallback: 'main' })), ['kq/home', 'main/home']);
});

test('mailboxesText of no rows is the first line alone', async () => {
  const { mailboxesText } = await load();
  assert.equal(mailboxesText([]), HEADER);
});
