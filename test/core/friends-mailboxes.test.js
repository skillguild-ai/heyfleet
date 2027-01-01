// Tests of the tool `friends` with the action `mailboxes` (core/tools.js,
// createTools), and of the action in the definition of `friends`
// (core/tool-server.js TOOL_DEFINITIONS).
// Written from the requirement and the public interface, not from the code
// (2026-12-25): spec harness-plugins "The same tools everywhere" (`friends`
// `mailboxes`, with no other parameter, lists the mailboxes of this app on
// this computer as the panel shows them, each chat by its id and with no
// title); chat-views "The panel of an app" and "Where each app shows the
// choice and the panel"; design.md of the change
// hand-over-jobs-with-trust-per-friend, decisions 42, 43 and 45.
//
// The store is real, under <repo>/.tmp. core/mailboxes.js is loaded in each
// test that needs it, so that a missing module fails each test by name.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTools } from '../../core/tools.js';
import { TOOL_DEFINITIONS } from '../../core/tool-server.js';
import { setChat } from '../../core/chats.js';
import { idText } from '../../core/friends.js';
import { localTime } from '../../core/sent.js';
import { A, B, MINUTE, HOUR, DAY, ACCOUNT_A, setup, befriend } from './helpers/messages.js';

const T = { timeout: 30_000 };
const load = () => import('../../core/mailboxes.js');
const ADDRESS_A = 'owner/mac-a/codex';

// Times around the real clock, so that "expired" holds by any clock.
const NOW = Date.now();
const SINCE = NOW - 3 * HOUR;
const SINCE2 = NOW - 2 * HOUR;
const C1 = '019b2e3a-7c41-7d22-9e10-0000000000f1';
const C2 = '019b2e3a-7c41-7d22-9e10-0000000000f2';

const HEADER = 'mailboxes of this app on this computer:';
// Updated 2026-12-31 for the approved free-chat-name spec: friends adds action `free`.
const REFUSAL = 'action must be list, add, remove, confirm, jobs, connect, mailboxes or free';

function home(t, over = {}) {
  const ctx = setup(t, { prefix: 'friends-mailboxes-', acquire: false, storeNow: () => NOW });
  befriend(ctx.store, B, { now: NOW - DAY });
  const tools = createTools({
    store: ctx.store,
    identity: A,
    address: ADDRESS_A,
    account: ACCOUNT_A,
    robot: null,
    submitTimeoutMs: 200,
    pollMs: 10,
    kick: () => {},
    clock: () => NOW,
    fallback: 'main',
    ...over,
  });
  return { ...ctx, tools };
}

let n = 0;
function put(s, { kind = 'notice', toBot, toChat = '', created = NOW - HOUR, expires = NOW + DAY, state = 'unread' }) {
  n += 1;
  s.db
    .prepare(
      `INSERT INTO messages (message_id, kind, from_id, from_bot, from_address, to_bot, to_chat, reply_to, body, created, expires, account, outcome, wake, state)
       VALUES (?, ?, ?, 'kq-b', 'owner/mac-b/codex/kq-b', ?, ?, 'owner/mac-b/codex/kq-b/home', 'a message', ?, ?, 'b-msg@my-gcp-project.iam.gserviceaccount.com', 'none', 1, ?)`,
    )
    .run(`${kind}-${String(n).padStart(28, '0')}`, kind, kind === 'report' ? null : idText(B.id), toBot, toChat, created, expires, state);
}

// The world of most tests: chat 1 holds kq/home, chat 2 kq/review; messages
// wait for kq (no chat name), qa/review and ops (a report); one expired and
// one read message are left out.
function world(s) {
  assert.equal(setChat(s, { chat: C1, bot: 'kq', now: SINCE }).status, 'set');
  assert.equal(setChat(s, { chat: C2, bot: 'kq', name: 'review', now: SINCE2 }).status, 'set');
  put(s, { toBot: 'kq', toChat: '' });
  put(s, { toBot: 'qa', toChat: 'review' });
  put(s, { kind: 'report', toBot: 'ops', toChat: null });
  put(s, { toBot: 'old', toChat: '', expires: NOW - MINUTE });
  put(s, { toBot: 'zz', toChat: '', state: 'read' });
}

const EXPECTED_ROWS = [
  { bot: 'kq', name: 'home', chat: C1, since: SINCE, fallback: false },
  { bot: 'kq', name: 'review', chat: C2, since: SINCE2, fallback: false },
  { bot: 'main', name: 'home', chat: null, since: null, fallback: true },
  { bot: 'ops', name: 'home', chat: null, since: null, fallback: false },
  { bot: 'qa', name: 'review', chat: null, since: null, fallback: false },
];
const EXPECTED_TEXT = [
  HEADER,
  `kq/home — chat ${C1} since ${localTime(SINCE)}`,
  `kq/review — chat ${C2} since ${localTime(SINCE2)}`,
  'main/home — held by no chat — the fallback name',
  'ops/home — held by no chat',
  'qa/review — held by no chat',
].join('\n');

// ============================================================ the definition

// Updated 2026-12-31 for the approved free-chat-name spec: friends adds action `free`.
test('TOOL_DEFINITIONS: the action of friends offers mailboxes beside the others', () => {
  const friends = TOOL_DEFINITIONS.find((d) => d.name === 'friends');
  assert.deepEqual([...friends.inputSchema.properties.action.enum].sort(), ['add', 'confirm', 'connect', 'free', 'jobs', 'list', 'mailboxes', 'remove']);
});

// ============================================================ the action

test('friends mailboxes answers ok with the rows of listMailboxes and their text', T, async (t) => {
  const { listMailboxes, mailboxesText } = await load();
  const { store, tools } = home(t);
  world(store);
  const out = await tools.friends({ action: 'mailboxes' });
  assert.deepEqual(out, { status: 'ok', mailboxes: EXPECTED_ROWS, text: EXPECTED_TEXT });
  const rows = listMailboxes(store, { fallback: 'main', now: NOW });
  assert.deepEqual(out.mailboxes, rows, 'the same list as listMailboxes');
  assert.equal(out.text, mailboxesText(rows), 'the same text as mailboxesText');
});

test('friends mailboxes carries no title, in the rows or the text', T, async (t) => {
  const { store, tools } = home(t);
  world(store);
  const out = await tools.friends({ action: 'mailboxes' });
  for (const r of out.mailboxes ?? []) assert.ok(!Object.hasOwn(r, 'title'), JSON.stringify(r));
  assert.ok(Array.isArray(out.mailboxes) && out.mailboxes.length > 0, 'rows are listed');
  assert.doesNotMatch(out.text, /title/i, out.text);
});

test('friends mailboxes ignores the other parameters', T, async (t) => {
  const { store, tools } = home(t);
  world(store);
  const plain = await tools.friends({ action: 'mailboxes' });
  const extra = await tools.friends({ action: 'mailboxes', code: 'X'.repeat(52), address: 'owner/mac-b/codex', start: 'at-once' });
  assert.deepEqual(extra, plain);
  assert.equal(extra.status, 'ok');
});

test('friends mailboxes changes nothing in the store', T, async (t) => {
  const { store, tools } = home(t);
  world(store);
  const tables = ['chats', 'messages', 'friends', 'outbox', 'audit', 'announced'];
  const dump = () => Object.fromEntries(tables.map((name) => [name, store.db.prepare(`SELECT * FROM ${name}`).all().map((r) => ({ ...r }))]));
  const before = dump();
  const out = await tools.friends({ action: 'mailboxes' });
  assert.equal(out.status, 'ok', out.text);
  assert.deepEqual(dump(), before);
});

test('friends mailboxes takes the fallback as the tools have it, also as a function', T, async (t) => {
  const { store, tools } = home(t, { fallback: () => 'ops' });
  world(store);
  const out = await tools.friends({ action: 'mailboxes' });
  assert.equal(out.status, 'ok');
  assert.deepEqual(
    out.mailboxes.map((r) => [`${r.bot}/${r.name}`, r.fallback]),
    [['kq/home', false], ['kq/review', false], ['ops/home', true], ['qa/review', false]],
  );
  assert.ok(out.text.split('\n').includes('ops/home — held by no chat — the fallback name'), out.text);
});

test('friends mailboxes from a chat with a name and from none gives the same list', T, async (t) => {
  const { store, tools } = home(t);
  world(store);
  const none = await tools.friends({ action: 'mailboxes' });
  assert.deepEqual(none.mailboxes, EXPECTED_ROWS, none.text);
  const fromC1 = await tools.friends({ action: 'mailboxes' }, { chat: C1 });
  const fromOther = await tools.friends({ action: 'mailboxes' }, { chat: '019b2e3a-7c41-7d22-9e10-0000000000f9' });
  assert.deepEqual(fromC1, none);
  assert.deepEqual(fromOther, none);
});

// ============================================================ the refusal

for (const action of ['mailbox', 'move', 'whoami', 'MAILBOXES']) {
  test(`friends with the unknown action ${action} is refused with the list of actions, mailboxes among them`, T, async (t) => {
    const { tools } = home(t);
    const out = await tools.friends({ action });
    assert.deepEqual(out, { status: 'refused', text: REFUSAL });
  });
}
