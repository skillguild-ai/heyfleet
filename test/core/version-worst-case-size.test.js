// Worst-case UTF-8 byte size check (< 10,240 bytes) for inbox and Orca mail
// with a full 24-character sender version (9999.9999.9999-alpha.999) +
// (unverified), 7,500-byte 441-quoted-line bodies, 32-char address parts,
// 320-char account with "token did not match", failed Google login banner, and
// 9,999 waiting unread messages + 9,999 other open jobs (4-digit counts).
// Spec: message-delivery "Every message shows the Heyfleet version of the other side".
// Fixed timestamps and clocks only; zero real timers.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as directory from '../../core/directory.js';
import { idText } from '../../core/friends.js';
import { signBoth } from '../../core/signature.js';
import { seal } from '../../core/seal.js';
import { receiveBatch } from '../../core/receive.js';
import { createTools } from '../../core/tools.js';
import { setChat } from '../../core/chats.js';
import { inTransaction } from '../../core/store.js';
import { wakeDue } from '../../plugins/orca/lib/waker.js';
import { A, NOW, SECOND, MINUTE, HOUR, DAY, frame, hex, notice, seedsOf, xwingPublic, SUBSCRIPTION, certs, setup, fakePubSub } from './helpers/messages.js';
import { peer, befriendOn, clearOutbox } from './helpers/peers.js';
import { rawSigned } from './helpers/ends.js';
import { freshId } from './helpers/read-report.js';
import { PROBLEM, writeKey } from './helpers/login-issue173.js';
import {
  FYI, LOOKS_FIRST, MAX_ANSWER_BYTES, CLOSE_ASK, LAST, LAST_MAIL, closeWaits, bytes, split, assertOnlyQuoted,
} from './helpers/answers.js';

const T = { timeout: 60_000 };
const long = (c) => c.repeat(32);
const ACCOUNT = `${'a'.repeat(308)}@example.com`; // 320 bytes
const TOKEN = 'not.a.token'; // produces longest accountOutcome: "token did not match"
const MAX_VERSION = '9999.9999.9999-alpha.999'; // 24 ASCII characters (maximum valid version)
// 440 * 17 + 20 = 7,500 bytes, 441 lines, each prefixed with "> " (+882 bytes).
const WORST_NOTICE = `${'<heyfleet notice\n'.repeat(440)}<heyfleet notice    `;
const WORST_REPORT = `${'<heyfleet report\n'.repeat(440)}<heyfleet report    `;

assert.equal(bytes(ACCOUNT), 320);
assert.equal(MAX_VERSION.length, 24);
assert.equal(bytes(WORST_NOTICE), 7500);
assert.equal(bytes(WORST_REPORT), 7500);

function jobWithTokenAndVersion({ from, id = freshId(), fromBot, toBot, toChat, replyTo, body, created, expires, version = MAX_VERSION }) {
  const signed = rawSigned({
    kind: 'notice', from: from.id, to: A.id, id, created, expires, account: ACCOUNT,
    payload: { fromBot, toBot, toChat, replyTo, wakeByte: 2, body },
  });
  const sig = signBoth(signed, seedsOf(from));
  const sealAttrs = { v: '1', k: 'notice', to: idText(A.id) };
  const attributes = version === null ? sealAttrs : { ...sealAttrs, heyfleet: version };
  const data = seal(xwingPublic(A), sealAttrs, frame(signed, sig.ed25519, sig.mldsa, Buffer.from(TOKEN, 'utf8')));
  const ackId = `ack-${hex(id)}`;
  return { pulled: { ackId, messageId: `pubsub-${ackId}`, data, attributes }, idHex: hex(id) };
}

function fyiWithTokenAndVersion({ from, n, fromBot, toBot, toChat, replyTo, body, created, expires, version = MAX_VERSION }) {
  const m = notice({
    n, from, fromBot, toBot, toChat, replyTo, account: ACCOUNT, body, wake: false, created, expires, token: TOKEN,
    sealAttrs: { v: '1', k: 'notice', to: idText(A.id) },
  });
  if (version !== null) m.pulled.attributes.heyfleet = version;
  return m;
}

// Fast bulk SQL insert of 9,999 unread messages + 9,999 read open jobs routed to
// the fallback chat, producing 4-digit counts without sealing 20,000 messages.
function seedFourDigitCounts(store, senderId, { toBot, toChat, fromAddr, replyTo, count = 9999 }) {
  inTransaction(store, () => {
    const insertUnread = store.db.prepare(
      `INSERT INTO messages (message_id, kind, from_id, from_bot, from_address, to_bot, to_chat, reply_to, body, created, expires, account, outcome, wake, state, sender_version)
       VALUES (?, 'notice', ?, ?, ?, ?, ?, ?, 'u', ?, ?, ?, 'token did not match', 1, 'unread', ?)`,
    );
    const insertOpenJob = store.db.prepare(
      `INSERT INTO messages (message_id, kind, from_id, from_bot, from_address, to_bot, to_chat, reply_to, body, created, expires, account, outcome, wake, state, read_at, sender_version)
       VALUES (?, 'notice', ?, ?, ?, ?, ?, ?, 'o', ?, ?, ?, 'token did not match', 2, 'read', ?, ?)`,
    );
    for (let i = 0; i < count; i += 1) {
      const hexUnread = `aa${i.toString(16).padStart(30, '0')}`;
      insertUnread.run(hexUnread, senderId, long('b'), fromAddr, toBot, toChat, replyTo, NOW + MINUTE, NOW + DAY, ACCOUNT, MAX_VERSION);
      const hexOpen = `bb${i.toString(16).padStart(30, '0')}`;
      insertOpenJob.run(hexOpen, senderId, long('b'), fromAddr, toBot, toChat, replyTo, NOW - HOUR, NOW + DAY, ACCOUNT, NOW - MINUTE, MAX_VERSION);
    }
  });
}

function setupWorstCaseStore(t, { prefix, ownHarness = 'claude-code', fallbackBot = 'main', orcaBot = null, senderHarness = long('h') } = {}) {
  const senderPrefix = `${long('p')}/${long('m')}/${senderHarness}`;
  const sender = peer(0x75, senderPrefix, ACCOUNT);
  const ctx = setup(t, { prefix });
  befriendOn(ctx.store, A, sender, { card: false, now: NOW - DAY });
  const made = directory.makeCard({ identity: sender, address: senderPrefix, account: ACCOUNT, now: NOW - HOUR, takes: 'long,jobs', version: MAX_VERSION });
  directory.storeCard(ctx.store, directory.readCard({ data: made.data, attributes: made.attributes }));
  if (orcaBot) {
    assert.equal(setChat(ctx.store, { chat: `orca-home:${orcaBot}`, bot: orcaBot, name: 'home', now: NOW - DAY }).status, 'set');
  } else {
    assert.equal(setChat(ctx.store, { chat: 'chat-main', bot: fallbackBot, now: NOW - DAY }).status, 'set');
  }
  clearOutbox(ctx.store);

  const ownAddress = `${long('o')}/${long('d')}/${ownHarness}`;
  const base = {
    from: sender,
    fromBot: long('b'),
    toBot: long('t'),
    toChat: long('c'),
    replyTo: `${senderPrefix}/${long('r')}/${long('k')}`,
    created: NOW,
    expires: NOW + DAY,
  };
  const deliverWire = (batch, now = NOW + 2 * MINUTE) =>
    receiveBatch({ lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch, now, certs });

  return { ...ctx, sender, senderPrefix, ownAddress, base, deliverWire };
}

test('worst-case inbox answers (waiting job words fallback, waiting job show_choice, fyi from ask sender) with 24-char version and exact 9,999 counts stay strictly under 10,240 bytes', T, async (t) => {
  const setupSingleTarget = async (targetPrefix, makeTarget, choice) => {
    const h = setupWorstCaseStore(t, { prefix: targetPrefix });
    writeKey(h.store); // activates failed Google login banner (PROBLEM)
    const senderId = idText(h.sender.id);
    const fromAddr = `${h.senderPrefix}/${long('b')}`;
    const target = makeTarget(h);
    const received = await h.deliverWire([target.pulled], NOW + 2 * MINUTE);
    assert.equal(received.results[0].result, 'stored', `${targetPrefix}: target message stored`);
    // Seed exact 9,999 other waiting unread messages and 9,999 other open jobs.
    seedFourDigitCounts(h.store, senderId, { toBot: h.base.toBot, toChat: h.base.toChat, fromAddr, replyTo: h.base.replyTo });
    const tools = createTools({
      store: h.store,
      identity: A,
      address: h.ownAddress,
      account: ACCOUNT,
      clock: () => NOW + 3 * MINUTE,
      fallback: 'main',
      choice,
      kick: () => {},
      wait: async () => ({ status: 'timeout' }),
    });
    return { h, fromAddr, target, tools };
  };

  for (const [label, body] of [['WORST_NOTICE (441 lines)', WORST_NOTICE], ['WORST_REPORT (441 lines)', WORST_REPORT]]) {
    // 1. Waiting job — words fallback (choice: false), isolated store for exact 9,999 / 9,999 counts.
    {
      const { fromAddr, target: jobWords, tools } = await setupSingleTarget(
        'ver-worst-words-',
        (h) => jobWithTokenAndVersion({ ...h.base, body, created: NOW + SECOND }),
        false,
      );
      const wordsAns = await tools.inbox({ id: jobWords.idHex }, { chat: 'chat-main' });
      assert.equal(wordsAns.status, 'ok', `${label} words: ${wordsAns.text.slice(0, 200)}`);
      assert.ok(wordsAns.text.startsWith(`${PROBLEM}\n\n`), 'failed login banner included');
      const wordsBody = wordsAns.text.slice(PROBLEM.length + 2);
      const wordsFirst = wordsBody.split('\n')[0];
      assert.ok(wordsFirst.includes(`from ${fromAddr}, Heyfleet ${MAX_VERSION} (unverified), for ${long('t')}/${long('c')}, `), `first line: ${wordsFirst}`);
      assert.ok(wordsFirst.includes(`account ${ACCOUNT} (token did not match)`), '320-char account + longest outcome');
      assert.match(wordsBody, /\n9999 more unread messages wait: /, 'exact 9,999 waiting count');
      assert.match(wordsBody, /\n9999 other open jobs; /, 'exact 9,999 open jobs count');
      const wordsSize = bytes(wordsAns.text);
      assert.ok(wordsSize < MAX_ANSWER_BYTES, `${label} words fallback must be < ${MAX_ANSWER_BYTES} bytes, got ${wordsSize}`);
      const wordsLine = wordsBody.split('\n')[1];
      assert.match(wordsLine, /\bask(?:\s+your\s+user)?\s+in\s+words\s+whether\s+to\s+start\b/i, `words fallback says ask in words: ${wordsLine}`);
      assert.match(wordsLine, /\bone\s+line\b/i, `words fallback states one-line limit: ${wordsLine}`);
      assert.match(wordsLine, /\bset\s+jobs\s+from\s+this\s+friend\s+to\s+start\s+at\s+once\b/i, `words fallback names setting: ${wordsLine}`);
      assert.match(wordsLine, /\bpanel\b/i, `words fallback keeps panel option: ${wordsLine}`);
      assert.match(wordsLine, /\byes in words\b.*inbox.*start/i, `words fallback ties inbox start to yes in words: ${wordsLine}`);
      assert.match(wordsLine, /\bdo not start\b/i, `words fallback keeps wait instruction: ${wordsLine}`);
      assert.ok(wordsFirst.includes(`job ${jobWords.idHex}`), 'job id present');
      const splitWords = split(wordsBody, LAST, closeWaits(jobWords.idHex));
      assert.equal(bytes(splitWords.text), 7500 + 441 * 2, 'all 441 lines quoted');
      assert.doesNotMatch(splitWords.text, LOOKS_FIRST);
      assertOnlyQuoted(splitWords.text, body);
    }

    // 2. Waiting job — show_choice (choice: true), isolated store for exact 9,999 / 9,999 counts.
    {
      const { target: jobChoice, tools } = await setupSingleTarget(
        'ver-worst-choice-',
        (h) => jobWithTokenAndVersion({ ...h.base, body, created: NOW + 2 * SECOND }),
        true,
      );
      const choiceAns = await tools.inbox({ id: jobChoice.idHex }, { chat: 'chat-main' });
      assert.equal(choiceAns.status, 'ok');
      assert.ok(choiceAns.text.startsWith(`${PROBLEM}\n\n`));
      const choiceBody = choiceAns.text.slice(PROBLEM.length + 2);
      assert.ok(choiceBody.split('\n')[0].includes(`Heyfleet ${MAX_VERSION} (unverified)`));
      assert.match(choiceBody, /\n9999 more unread messages wait: /, 'exact 9,999 waiting count');
      assert.match(choiceBody, /\n9999 other open jobs; /, 'exact 9,999 open jobs count');
      const choiceSize = bytes(choiceAns.text);
      assert.ok(choiceSize < MAX_ANSWER_BYTES, `${label} show_choice must be < ${MAX_ANSWER_BYTES} bytes, got ${choiceSize}`);
      assert.match(choiceBody.split('\n')[1], /\bshow_choice\b/);
      assert.match(choiceBody.split('\n')[1], /\byes in words\b.*inbox.*start/i);
      assert.equal(choiceBody.split('\n').at(-1), closeWaits(jobChoice.idHex));
    }

    // 3. FYI message from an ask sender, isolated store for exact 9,999 / 9,999 counts.
    {
      const { target: fyiMsg, tools } = await setupSingleTarget(
        'ver-worst-fyi-',
        (h) => fyiWithTokenAndVersion({ ...h.base, n: 0x11, body, created: NOW + 3 * SECOND }),
        false,
      );
      const fyiAns = await tools.inbox({ id: fyiMsg.idHex }, { chat: 'chat-main' });
      assert.equal(fyiAns.status, 'ok');
      assert.ok(fyiAns.text.startsWith(`${PROBLEM}\n\n`));
      const fyiBody = fyiAns.text.slice(PROBLEM.length + 2);
      assert.ok(fyiBody.split('\n')[0].includes(`Heyfleet ${MAX_VERSION} (unverified)`));
      assert.ok(fyiBody.includes(FYI), 'FYI line included');
      assert.equal(fyiBody.split('\n').at(-1), CLOSE_ASK, 'CLOSE_ASK closing line');
      assert.match(fyiBody, /\n9999 more unread messages wait: /, 'exact 9,999 waiting count');
      assert.match(fyiBody, /\n9999 other open jobs; /, 'exact 9,999 open jobs count');
      const fyiSize = bytes(fyiAns.text);
      assert.ok(fyiSize < MAX_ANSWER_BYTES, `${label} fyi must be < ${MAX_ANSWER_BYTES} bytes, got ${fyiSize}`);
    }
  }
});

test('worst-case Orca mail waiting job (both words fallback and show_choice) with 24-char version stays strictly under 10,240 bytes', T, async (t) => {
  for (const choice of [false, true]) {
    const h = setupWorstCaseStore(t, { prefix: `ver-worst-orca-${choice}-`, ownHarness: 'orca', orcaBot: 'main' });
    const job = jobWithTokenAndVersion({ ...h.base, body: WORST_NOTICE, created: NOW + SECOND });
    const received = await h.deliverWire([job.pulled], NOW + 2 * MINUTE);
    assert.equal(received.results[0].result, 'stored');

    const bots = new Map([['main', { name: 'main', id: '0b5e8c1a-1111-4aaa-8bbb-00000000000a', path: path.join(h.s.dir, 'bots', 'main') }]]);
    const mails = [];
    await wakeDue(h.store, {
      lease: h.lease,
      bots,
      deliver: async (call) => {
        mails.push(call);
        return { outcome: 'delivered', messageId: 'orca-mail-1' };
      },
      fallback: 'main',
      address: h.ownAddress,
      now: NOW + 3 * MINUTE,
      log: () => {},
      kick: () => {},
      choice,
    });
    assert.equal(mails.length, 1);
    const mail = mails[0].text;
    const size = bytes(mail);
    assert.ok(size < MAX_ANSWER_BYTES, `Orca mail (choice=${choice}) must be < ${MAX_ANSWER_BYTES} bytes, got ${size}`);
    const first = mail.split('\n')[0];
    const fromAddr = `${h.senderPrefix}/${long('b')}`;
    assert.ok(first.includes(`from ${fromAddr}, Heyfleet ${MAX_VERSION} (unverified), for ${long('t')}/${long('c')}, `), `first line: ${first}`);
    assert.ok(first.includes(`account ${ACCOUNT} (token did not match)`));
    const waits = mail.split('\n')[1];
    assert.match(waits, /\byes in words\b.*inbox.*start/i, `Orca mail waitsLine: ${waits}`);
    if (choice) assert.match(waits, /\bshow_choice\b/);
    else assert.ok(waits.includes('jobs from this friend'));
    const parsed = split(mail, LAST_MAIL, closeWaits(job.idHex));
    assert.equal(bytes(parsed.text), 7500 + 441 * 2, 'all 441 lines quoted');
    assertOnlyQuoted(parsed.text, WORST_NOTICE);
  }
});

// Orca's inbox carries a line of its own for a waiting job with the choice on
// (2026-12-28), so the worst case is checked with Orca as the receiver too:
// the Home Chat of the fallback bot holds the job (its home key), everything
// else as above (review of 2026-12-28, which measured 10,321, 10,285 and 10,273
// bytes for the three cases below).
async function orcaInboxWorstCase(t, { prefix, senderHarness, count }) {
  const h = setupWorstCaseStore(t, { prefix, ownHarness: 'orca', orcaBot: 'main', ...(senderHarness ? { senderHarness } : {}) });
  writeKey(h.store); // activates failed Google login banner (PROBLEM)
  const fromAddr = `${h.senderPrefix}/${long('b')}`;
  const job = jobWithTokenAndVersion({ ...h.base, body: WORST_NOTICE, created: NOW + SECOND });
  const received = await h.deliverWire([job.pulled], NOW + 2 * MINUTE);
  assert.equal(received.results[0].result, 'stored', `${prefix}: the job is stored`);
  seedFourDigitCounts(h.store, idText(h.sender.id), { toBot: h.base.toBot, toChat: h.base.toChat, fromAddr, replyTo: h.base.replyTo, count });
  const tools = createTools({
    store: h.store,
    identity: A,
    address: h.ownAddress,
    account: ACCOUNT,
    clock: () => NOW + 3 * MINUTE,
    fallback: 'main',
    choice: true,
    kick: () => {},
    wait: async () => ({ status: 'timeout' }),
  });
  const read = (args) => tools.inbox(args, { chat: 'orca-home:main' });
  return { h, job, fromAddr, read, tools };
}

// The checks of a waiting job's answer in Orca, its size last.
function assertOrcaChoiceAnswer(answer, { what, job, fromAddr, count }) {
  assert.equal(answer.status, 'ok', `${what}: ${answer.text.slice(0, 300)}`);
  assert.ok(answer.text.startsWith(`${PROBLEM}\n\n`), `${what}: failed login banner included`);
  const body = answer.text.slice(PROBLEM.length + 2);
  const first = body.split('\n')[0];
  assert.ok(first.includes(`job ${job.idHex}`), `${what}: the answer is the job: ${first}`);
  assert.ok(first.includes(`from ${fromAddr}, Heyfleet ${MAX_VERSION} (unverified), `), `${what}: first line: ${first}`);
  assert.ok(first.includes(`account ${ACCOUNT} (token did not match)`), `${what}: 320-char account + longest outcome`);
  if (count !== undefined) {
    assert.match(body, new RegExp(`\\n${count} more unread messages wait: `), `${what}: ${count} waiting`);
    assert.match(body, new RegExp(`\\n${count} other open jobs; `), `${what}: ${count} open jobs`);
  }
  const waits = body.split('\n').find((l) => /^Job waits for your user\b/.test(l));
  assert.ok(waits, `${what}: the line of a waiting job: ${body.slice(0, 2000)}`);
  assert.match(waits, /\bshow_choice\b/, `${what}: ${waits}`);
  assert.match(waits, /\bvisible line\b/, `${what}: Orca's line keeps the visible line: ${waits}`);
  assert.match(waits, /NO_REPLY/, `${what}: Orca's line keeps NO_REPLY: ${waits}`);
  assert.match(waits, /\byes in words\b.*inbox.*start/i, `${what}: ${waits}`);
  assert.equal(body.split('\n').at(-1), closeWaits(job.idHex), `${what}: the closing line stays last`);
  const parsed = split(body, LAST, closeWaits(job.idHex));
  assert.equal(bytes(parsed.text), 7500 + 441 * 2, `${what}: all 441 lines quoted`);
  assertOnlyQuoted(parsed.text, WORST_NOTICE);
  const size = bytes(answer.text);
  assert.ok(size < MAX_ANSWER_BYTES, `${what} must be < ${MAX_ANSWER_BYTES} bytes, got ${size}`);
}

test('worst-case Orca inbox, waiting job with show_choice, 24-char version and 9,999 counts: the first read and the read again by id stay strictly under 10,240 bytes', T, async (t) => {
  const { job, fromAddr, read } = await orcaInboxWorstCase(t, { prefix: 'ver-worst-orca-inbox-', count: 9999 });
  const first = await read({ id: job.idHex });
  const again = await read({ id: job.idHex });
  const sizes = { first: bytes(first.text), again: bytes(again.text) };
  assertOrcaChoiceAnswer(first, { what: `Orca inbox first read (sizes ${JSON.stringify(sizes)})`, job, fromAddr, count: 9999 });
  assertOrcaChoiceAnswer(again, { what: `Orca inbox read again by id (sizes ${JSON.stringify(sizes)})`, job, fromAddr });
});

test('Orca inbox, waiting job with show_choice from a Claude Code sender, two other unread messages and two open jobs, first read without an id: strictly under 10,240 bytes', T, async (t) => {
  const { job, fromAddr, read } = await orcaInboxWorstCase(t, { prefix: 'ver-mild-orca-inbox-', senderHarness: 'claude-code', count: 2 });
  const first = await read({});
  assertOrcaChoiceAnswer(first, { what: 'Orca inbox, first read without an id', job, fromAddr, count: 2 });
});

// In Orca, a chat whose agent Orca draws no page for, such as Antigravity,
// counts as an app that does not draw the choice (2027-01-02: the maintainer
// decided that such a chat asks in words). Orca's switch of the choice stays
// on; the Orca tool server tells inbox that the calling chat draws no choice
// (drawsChoice: false), and the line of a waiting job is then the words line.
// That answer is checked in the same worst case as Orca's choice line above.
function assertOrcaWordsAnswer(answer, { what, job, fromAddr, count }) {
  assert.equal(answer.status, 'ok', `${what}: ${answer.text.slice(0, 300)}`);
  assert.ok(answer.text.startsWith(`${PROBLEM}\n\n`), `${what}: failed login banner included`);
  const body = answer.text.slice(PROBLEM.length + 2);
  const first = body.split('\n')[0];
  assert.ok(first.includes(`job ${job.idHex}`), `${what}: the answer is the job: ${first}`);
  assert.ok(first.includes(`from ${fromAddr}, Heyfleet ${MAX_VERSION} (unverified), `), `${what}: first line: ${first}`);
  assert.ok(first.includes(`account ${ACCOUNT} (token did not match)`), `${what}: 320-char account + longest outcome`);
  if (count !== undefined) {
    assert.match(body, new RegExp(`\\n${count} more unread messages wait: `), `${what}: ${count} waiting`);
    assert.match(body, new RegExp(`\\n${count} other open jobs; `), `${what}: ${count} open jobs`);
  }
  const waits = body.split('\n').find((l) => /^Job waits for your user\b/.test(l));
  assert.ok(waits, `${what}: the line of a waiting job: ${body.slice(0, 2000)}`);
  assert.doesNotMatch(waits, /\bshow_choice\b/, `${what}: a chat that draws no choice hears of no show_choice: ${waits}`);
  assert.doesNotMatch(waits, /\bbelow\b/i, `${what}: no choice below the call: ${waits}`);
  assert.match(waits, /\bask(?:\s+your\s+user)?\s+in\s+words\s+whether\s+to\s+start\b/i, `${what}: asks in words: ${waits}`);
  assert.match(waits, /\bone\s+line\b/i, `${what}: states the one-line limit: ${waits}`);
  assert.match(waits, /\bset\s+jobs\s+from\s+this\s+friend\s+to\s+start\s+at\s+once\b/i, `${what}: names the setting: ${waits}`);
  assert.match(waits, /\bpanel\b/i, `${what}: keeps the panel: ${waits}`);
  assert.match(waits, /\byes in words\b.*inbox.*start/i, `${what}: ties inbox start to a yes in words: ${waits}`);
  assert.match(waits, /\bdo not start\b/i, `${what}: keeps the wait instruction: ${waits}`);
  assert.equal(body.split('\n').at(-1), closeWaits(job.idHex), `${what}: the closing line stays last`);
  const parsed = split(body, LAST, closeWaits(job.idHex));
  assert.equal(bytes(parsed.text), 7500 + 441 * 2, `${what}: all 441 lines quoted`);
  assertOnlyQuoted(parsed.text, WORST_NOTICE);
  const size = bytes(answer.text);
  assert.ok(size < MAX_ANSWER_BYTES, `${what} must be < ${MAX_ANSWER_BYTES} bytes, got ${size}`);
}

test('worst-case Orca inbox in a chat that draws no choice (drawsChoice false), waiting job, 24-char version and 9,999 counts: the first read and the read again by id ask in words, name no show_choice, and stay strictly under 10,240 bytes', T, async (t) => {
  const { job, fromAddr, tools } = await orcaInboxWorstCase(t, { prefix: 'ver-worst-orca-words-', count: 9999 });
  const read = (args) => tools.inbox(args, { chat: 'orca-home:main', drawsChoice: false });
  const first = await read({ id: job.idHex });
  const again = await read({ id: job.idHex });
  const sizes = { first: bytes(first.text), again: bytes(again.text) };
  assertOrcaWordsAnswer(first, { what: `Orca inbox in a chat that draws no choice, first read (sizes ${JSON.stringify(sizes)})`, job, fromAddr, count: 9999 });
  assertOrcaWordsAnswer(again, { what: `Orca inbox in a chat that draws no choice, read again by id (sizes ${JSON.stringify(sizes)})`, job, fromAddr });
});
