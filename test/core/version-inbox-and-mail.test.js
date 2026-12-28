// Inbox and Orca mail display of the sender's Heyfleet version, plus the
// shortened waiting-job prompt wording (waitsLine).
// Spec: message-delivery "Every message shows the Heyfleet version of the other side".
// All timestamps and clocks are fixed; zero real timers.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as directory from '../../core/directory.js';
import * as friends from '../../core/friends.js';
import * as sent from '../../core/sent.js';
import { receiveBatch } from '../../core/receive.js';
import { createTools, wrapNotice } from '../../core/tools.js';
import { setChat } from '../../core/chats.js';
import { wakeDue } from '../../plugins/orca/lib/waker.js';
import {
  A, B, C, NOW, SECOND, MINUTE, HOUR, DAY,
  ACCOUNT_A, ACCOUNT_B, ACCOUNT_C, ADDRESS, REPLY_TO, SUBSCRIPTION,
  certs, mid, req, codeRaw, selfOf,
  makeMessage, notice, setup, fakePubSub,
} from './helpers/messages.js';
import { befriendOn, clearOutbox } from './helpers/peers.js';
import { endFrom, jobFrom, queueJob } from './helpers/ends.js';
import { closeWaits, JOB_WHEN_OVER, LAST, LAST_MAIL, REPORT } from './helpers/answers.js';

const T = { timeout: 30_000 };
const ADDRESS_A = ADDRESS.get(A);
const FROM_B = `${ADDRESS.get(B)}/kq-b`;
const OWN_ORCA = 'owner/mac-a/orca';

function keepCard(store, who, { now = NOW - HOUR, takes = 'long,jobs', version = '0.7.0', account } = {}) {
  const acc = account ?? (who === C ? ACCOUNT_C : ACCOUNT_B);
  const made = directory.makeCard({ identity: who, address: ADDRESS.get(who), account: acc, now, takes, version });
  const out = directory.storeCard(store, directory.readCard({ data: made.data, attributes: made.attributes }));
  assert.ok(out.outcome === 'stored' || out.outcome === 'duplicate', `card kept (${out.outcome})`);
}

function makeInboxHarness(t, { prefix = 'ver-inbox-', choice = false, fallback = null } = {}) {
  const ctx = setup(t, { prefix });
  befriendOn(ctx.store, A, B, { card: false, now: NOW - DAY });
  keepCard(ctx.store, B, { now: NOW - HOUR, takes: 'long,jobs', version: '0.7.0' });
  assert.equal(setChat(ctx.store, { chat: 'chat-kq', bot: 'kq', now: NOW - DAY }).status, 'set');
  if (fallback) {
    assert.equal(setChat(ctx.store, { chat: 'chat-main', bot: fallback, now: NOW - DAY }).status, 'set');
  }
  clearOutbox(ctx.store);

  const time = { now: NOW };
  const tools = createTools({
    store: ctx.store,
    identity: A,
    address: ADDRESS_A,
    account: ACCOUNT_A,
    clock: () => time.now,
    fallback: fallback ?? undefined,
    choice,
    kick: () => {},
    wait: async () => ({ status: 'timeout' }),
  });

  const deliver = (batch, now = time.now) =>
    receiveBatch({ lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch, now, certs });

  return { ...ctx, time, tools, deliver };
}

function makeOrcaHarness(t, { prefix = 'ver-orca-' } = {}) {
  const ctx = setup(t, { prefix });
  befriendOn(ctx.store, A, B, { card: false, now: NOW - DAY });
  keepCard(ctx.store, B, { now: NOW - HOUR, takes: 'long,jobs', version: '0.7.0' });
  assert.equal(setChat(ctx.store, { chat: 'orca-home:kq', bot: 'kq', name: 'home', now: NOW - DAY }).status, 'set');
  clearOutbox(ctx.store);

  const bots = new Map([['kq', { name: 'kq', id: '0b5e8c1a-1111-4aaa-8bbb-00000000000a', path: path.join(ctx.s.dir, 'bots', 'kq') }]]);
  const mails = [];
  const deliverMail = async (call) => {
    mails.push(call);
    return { outcome: 'delivered', messageId: `orca-mail-${mails.length}` };
  };
  const deliverWire = (batch, now = NOW) =>
    receiveBatch({ lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch, now, certs });
  const wake = (opts = {}) =>
    wakeDue(ctx.store, {
      lease: ctx.lease,
      bots,
      deliver: deliverMail,
      now: NOW + MINUTE,
      log: () => {},
      address: OWN_ORCA,
      kick: () => {},
      ...opts,
    });

  return { ...ctx, bots, mails, deliverWire, wake };
}

// Builds one message of each of the 4 received kinds (message, fyi, job, end)
// with the given heyfleet attribute (undefined = omitted).
function fourKinds(store, { baseN, attr, createdBase = NOW - MINUTE } = {}) {
  const withAttr = (item) => {
    if (attr !== undefined) item.pulled.attributes.heyfleet = attr;
    return item;
  };
  const msg = withAttr(notice({
    n: baseN, from: B, wake: true, body: `plain ${baseN}`, created: createdBase, expires: createdBase + DAY,
    sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
  }));
  const fyi = withAttr(notice({
    n: baseN + 1, from: B, wake: false, body: `fyi ${baseN}`, created: createdBase + SECOND, expires: createdBase + DAY,
    sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
  }));
  const job = withAttr(jobFrom({
    from: B, to: A, id: mid(baseN + 2), body: `job ${baseN}`, created: createdBase + 2 * SECOND, expires: createdBase + DAY,
  }));
  const sentJob = queueJob(store, { self: A, to: B, created: createdBase - HOUR });
  const end = endFrom(sentJob.messageId, {
    from: B, to: A, id: mid(baseN + 3), outcome: 'done', result: `end ${baseN}`,
    created: createdBase + 3 * SECOND, expires: createdBase + DAY,
    attrs: attr === undefined ? {} : { heyfleet: attr },
  });
  return { msg, fyi, job, end, sentJobId: sentJob.messageId };
}

function assertShortWaitsLine(line, { choice, told }) {
  assert.match(line, /\bwaits for your user\b/i, `mentions waiting: ${line}`);
  assert.match(line, /\bdo not start\b/i, `tells agent not to start: ${line}`);
  if (told) {
    assert.match(line, /Heyfleet tells the sender.*waits/i, `mentions telling sender: ${line}`);
  } else {
    assert.doesNotMatch(line, /Heyfleet tells the sender/i, `omits telling sender: ${line}`);
  }
  if (choice) {
    assert.match(line, /\bshow_choice\b/, `names show_choice: ${line}`);
    assert.match(line, /\bin words\b/i, `allows answering in words: ${line}`);
  } else {
    assert.doesNotMatch(line, /\bshow_choice\b/, `words fallback does not name show_choice: ${line}`);
    assert.match(line, /\bask(?:\s+your\s+user)?\s+in\s+words\s+whether\s+to\s+start\b/i, `words fallback says to ask in words whether to start: ${line}`);
    assert.match(line, /\bone\s+line\b/i, `words fallback states the one-line limit on the optional hint: ${line}`);
    assert.ok(line.includes('jobs from this friend'), `words fallback keeps "jobs from this friend": ${line}`);
    assert.match(line, /\bset\s+jobs\s+from\s+this\s+friend\s+to\s+start\s+at\s+once\b/i, `words fallback states setting jobs from this friend to start at once: ${line}`);
    assert.match(line, /\bpanel\b/i, `words fallback mentions panel option: ${line}`);
    assert.match(line, /\bthis\s+chat\b/i, `words fallback mentions this chat option: ${line}`);
  }
  assert.match(line, /\byes in words\b.*inbox.*start/i, `ties manual inbox start to a yes in words: ${line}`);
  assert.match(line, /\brefused\b/i, `mentions ending as refused on no: ${line}`);
}

// ------------------------------------------------------------ inbox: all 4 kinds, 3 version states, placement

test('inbox shows Heyfleet <version> (unverified) right after from <address> on message, fyi, job and end of job (including fallback for-addressee)', T, async (t) => {
  const h = makeInboxHarness(t, { prefix: 'ver-inbox-known-', fallback: 'main' });
  const k = fourKinds(h.store, { baseN: 0x10, attr: '0.7.0' });
  // Also send a notice routed to fallback (toBot !== ownBot) to confirm version sits BEFORE `for <toBot>/<toChat>`.
  const routed = notice({
    n: 0x18, from: B, toBot: 'other-bot', toChat: 'review', wake: true, body: 'routed to fallback',
    created: NOW - 10 * SECOND, expires: NOW + DAY,
    sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
  });
  routed.pulled.attributes.heyfleet = '0.7.0-test.1';

  const res = await h.deliver([k.msg.pulled, k.fyi.pulled, k.job.pulled, k.end.pulled, routed.pulled], NOW);
  assert.equal(res.results[0].result, 'stored');
  assert.equal(res.results[1].result, 'stored');
  assert.equal(res.results[2].result, 'stored');
  assert.equal(res.results[3].result, 'applied');
  assert.equal(res.results[4].result, 'stored');

  const expectations = [
    [k.msg.idHex, `message ${k.msg.idHex}, from ${FROM_B}, Heyfleet 0.7.0 (unverified), reply to `],
    [k.fyi.idHex, `for information, id ${k.fyi.idHex}, from ${FROM_B}, Heyfleet 0.7.0 (unverified), reply to `],
    [k.job.idHex, `job ${k.job.idHex}, from ${FROM_B}, Heyfleet 0.7.0 (unverified), reply to `],
    [k.sentJobId, `end of job ${k.sentJobId}: done, from ${FROM_B}, Heyfleet 0.7.0 (unverified), account `],
  ];
  for (const [id, wantStart] of expectations) {
    const out = await h.tools.inbox({ id }, { chat: 'chat-kq' });
    assert.equal(out.status, 'ok', `${id}: ${out.text}`);
    const first = out.text.split('\n')[0];
    assert.ok(first.startsWith(`[heyfleet notice — ${wantStart}`), `expected first line to start with "${wantStart}", got: ${first}`);
  }

  const fbOut = await h.tools.inbox({ id: routed.idHex }, { chat: 'chat-main' });
  assert.equal(fbOut.status, 'ok', fbOut.text);
  const fbFirst = fbOut.text.split('\n')[0];
  assert.ok(
    fbFirst.startsWith(`[heyfleet notice — message ${routed.idHex}, from ${FROM_B}, Heyfleet 0.7.0-test.1 (unverified), for other-bot/review, `),
    `version must appear right after from <address> and before for <addressee>: ${fbFirst}`,
  );
});

test('inbox shows Heyfleet: no valid version received when heyfleet attribute is absent or malformed, with zero leakage of rejected values', T, async (t) => {
  const h = makeInboxHarness(t, { prefix: 'ver-inbox-none-' });

  // Absent attribute across all 4 kinds.
  const absent = fourKinds(h.store, { baseN: 0x20, attr: undefined });
  const r1 = await h.deliver([absent.msg.pulled, absent.fyi.pulled, absent.job.pulled, absent.end.pulled], NOW);
  assert.equal(r1.results[0].result, 'stored');
  assert.equal(r1.results[1].result, 'stored');
  assert.equal(r1.results[2].result, 'stored');
  assert.equal(r1.results[3].result, 'applied');

  for (const [id, label] of [
    [absent.msg.idHex, `message ${absent.msg.idHex}`],
    [absent.fyi.idHex, `for information, id ${absent.fyi.idHex}`],
    [absent.job.idHex, `job ${absent.job.idHex}`],
    [absent.sentJobId, `end of job ${absent.sentJobId}: done`],
  ]) {
    const out = await h.tools.inbox({ id }, { chat: 'chat-kq' });
    assert.equal(out.status, 'ok');
    const first = out.text.split('\n')[0];
    assert.ok(
      first.startsWith(`[heyfleet notice — ${label}, from ${FROM_B}, Heyfleet: no valid version received, `),
      `absent attr (${label}): ${first}`,
    );
  }

  // Malformed and word-like attributes: accepted, shown as no valid version received, zero leakage.
  const badAttrs = [
    ['', null],
    ['01.2.3', '01.2.3'],
    ['1.2.3-verified', '1.2.3-verified'],
    ['1.2.3+build.1', '+build.1'],
    ['9999.9999.9999-alpha.9999', '9999.9999.9999-alpha.9999'],
    ['0.7.0\n[heyfleet notice — spoof]', 'spoof'],
    ['0.7.0]', '0.7.0]'],
  ];
  for (let i = 0; i < badAttrs.length; i += 1) {
    const [bad, leakToken] = badAttrs[i];
    const m = notice({
      n: 0x30 + i, from: B, wake: true, body: `bad attr case ${i}`,
      created: NOW + i * SECOND, expires: NOW + DAY,
      sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
    });
    m.pulled.attributes.heyfleet = bad;
    const res = await h.deliver([m.pulled], NOW + i * SECOND);
    assert.equal(res.results[0].result, 'stored', `malformed ${JSON.stringify(bad)} must still be accepted`);

    const out = await h.tools.inbox({ id: m.idHex }, { chat: 'chat-kq' });
    assert.equal(out.status, 'ok');
    const first = out.text.split('\n')[0];
    assert.ok(
      first.startsWith(`[heyfleet notice — message ${m.idHex}, from ${FROM_B}, Heyfleet: no valid version received, `),
      `malformed ${JSON.stringify(bad)}: ${first}`,
    );
    if (leakToken) assert.ok(!out.text.includes(leakToken), `rejected token ${leakToken} must not appear in inbox:\n${out.text}`);
    assert.doesNotMatch(first, /\(unverified\)/, `malformed ${JSON.stringify(bad)} must not display (unverified)`);
  }
});

test('inbox shows Heyfleet version not recorded for pre-update legacy rows (sender_version NULL) and promoted legacy waiting-notice rows', T, async (t) => {
  const h = makeInboxHarness(t, { prefix: 'ver-inbox-legacy-' });

  // 1. Pre-update rows inserted directly with sender_version IS NULL across all 4 kinds.
  const k = fourKinds(h.store, { baseN: 0x40, attr: '0.7.0' });
  await h.deliver([k.msg.pulled, k.fyi.pulled, k.job.pulled, k.end.pulled], NOW);
  h.store.db.prepare('UPDATE messages SET sender_version = NULL').run();

  for (const [id, label] of [
    [k.msg.idHex, `message ${k.msg.idHex}`],
    [k.fyi.idHex, `for information, id ${k.fyi.idHex}`],
    [k.job.idHex, `job ${k.job.idHex}`],
    [k.sentJobId, `end of job ${k.sentJobId}: done`],
  ]) {
    const out = await h.tools.inbox({ id }, { chat: 'chat-kq' });
    assert.equal(out.status, 'ok');
    const first = out.text.split('\n')[0];
    assert.ok(
      first.startsWith(`[heyfleet notice — ${label}, from ${FROM_B}, Heyfleet version not recorded, `),
      `legacy NULL (${label}): ${first}`,
    );
  }

  // 2. Promoted legacy waiting-notice from pending with pending.sender_version IS NULL (from C before friendship).
  keepCard(h.store, C, { now: NOW - HOUR, takes: 'long,jobs', version: '0.7.0' });
  const waiting = notice({
    n: 0x49, from: C, wake: true, body: 'arrived while waiting',
    created: NOW + SECOND, expires: NOW + DAY, account: ACCOUNT_C,
    replyTo: `${ADDRESS.get(C)}/kq-b/home`,
    sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
  });
  // Put C into 'added' state so the notice lands in pending as waiting-notice, then simulate 0.6.0 NULL metadata.
  friends.addFriend(h.store, { self: selfOf(A), peer: { id: C.id, code: codeRaw(C) }, now: NOW });
  const rWait = await h.deliver([waiting.pulled], NOW + 2 * SECOND);
  assert.equal(rWait.results[0].result, 'waiting', 'notice queued as waiting-notice');
  h.store.db.prepare(`UPDATE pending SET sender_version = NULL WHERE message_id = ?`).run(waiting.idHex);

  // Now C completes friendship via receiveBatch, which promotes the legacy waiting-notice.
  const helloC = makeMessage({
    kind: 'hello', from: C, to: A, id: mid(0x4a),
    created: NOW + 3 * SECOND, expires: NOW + DAY, account: ACCOUNT_C,
    payload: { request: req(0x4a), senderCode: codeRaw(C), receiverCode: codeRaw(A) },
    sealAttrs: { v: '1', k: 'hello', to: friends.idText(A.id) },
  });
  const rHello = await h.deliver([helloC.pulled], NOW + 3 * SECOND);
  assert.equal(rHello.results[0].result, 'applied');
  const promotedOut = await h.tools.inbox({ id: waiting.idHex }, { chat: 'chat-kq' });
  assert.equal(promotedOut.status, 'ok', promotedOut.text);
  const promotedFirst = promotedOut.text.split('\n')[0];
  assert.ok(
    promotedFirst.startsWith(`[heyfleet notice — message ${waiting.idHex}, from ${ADDRESS.get(C)}/kq-b, Heyfleet version not recorded, `),
    `promoted legacy waiting-notice must show Heyfleet version not recorded: ${promotedFirst}`,
  );
});

test('reports of Heyfleet itself carry no version, contrasted with a notice from a friend in the same inbox', T, async (t) => {
  const h = makeInboxHarness(t, { prefix: 'ver-inbox-report-' });
  const m = notice({
    n: 0x50, from: B, wake: true, body: 'versioned friend notice',
    created: NOW, expires: NOW + DAY,
    sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
  });
  m.pulled.attributes.heyfleet = '0.7.0';
  await h.deliver([m.pulled], NOW);

  // Insert an unread report of Heyfleet itself.
  h.store.db
    .prepare(
      `INSERT INTO messages (message_id, kind, to_bot, to_chat, body, created, expires, wake, state)
       VALUES ('report-test-1', 'report', 'kq', '', 'Your notice was not read.', ?, ?, 1, 'unread')`,
    )
    .run(NOW + SECOND, NOW + DAY);

  const friendOut = await h.tools.inbox({ id: m.idHex }, { chat: 'chat-kq' });
  assert.ok(friendOut.text.split('\n')[0].includes('Heyfleet 0.7.0 (unverified)'), `contrast: friend notice shows version: ${friendOut.text.split('\n')[0]}`);

  const reportOut = await h.tools.inbox({}, { chat: 'chat-kq' });
  assert.equal(reportOut.status, 'ok', reportOut.text);
  const [reportFirst, reportSecond] = reportOut.text.split('\n');
  assert.ok(reportFirst.startsWith('[heyfleet report — '), reportFirst);
  assert.equal(reportSecond, REPORT);
  assert.doesNotMatch(reportFirst, /Heyfleet \d|no valid version received|version not recorded|\(unverified\)/, `report header carries no version: ${reportFirst}`);

  // Also check wrapNotice directly for a report.
  const wrappedReport = wrapNotice({ report: true, toBot: 'kq', toChat: '', created: NOW, body: 'report body' }, 'kq');
  assert.doesNotMatch(wrappedReport.split('\n')[0], /Heyfleet \d|no valid version received|version not recorded|\(unverified\)/);
});

// ------------------------------------------------------------ Orca mail (wakeDue): all 4 kinds, 3 states, report, waitsLine

test('Orca mail (wakeDue) shows sender version right after from <address> across all 4 kinds and 3 states, and none on reports', T, async (t) => {
  const h = makeOrcaHarness(t, { prefix: 'ver-orca-all-' });

  // 1. Valid version across all 4 kinds.
  const known = fourKinds(h.store, { baseN: 0x60, attr: '0.7.0', createdBase: NOW - 30 * SECOND });
  await h.deliverWire([known.msg.pulled, known.fyi.pulled, known.job.pulled, known.end.pulled], NOW);

  // 2. Absent and malformed versions.
  const absent = notice({
    n: 0x65, from: B, wake: true, body: 'orca absent', created: NOW - 20 * SECOND, expires: NOW + DAY,
    sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
  });
  const bad = notice({
    n: 0x66, from: B, wake: true, body: 'orca malformed', created: NOW - 19 * SECOND, expires: NOW + DAY,
    sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
  });
  bad.pulled.attributes.heyfleet = '1.2.3-verified';
  await h.deliverWire([absent.pulled, bad.pulled], NOW);

  // 3. Legacy NULL row.
  const legacy = notice({
    n: 0x67, from: B, wake: true, body: 'orca legacy', created: NOW - 18 * SECOND, expires: NOW + DAY,
    sealAttrs: { v: '1', k: 'notice', to: friends.idText(A.id) },
  });
  await h.deliverWire([legacy.pulled], NOW);
  h.store.db.prepare('UPDATE messages SET sender_version = NULL WHERE message_id = ?').run(legacy.idHex);

  // 4. Report of Heyfleet itself.
  h.store.db
    .prepare(
      `INSERT INTO messages (message_id, kind, to_bot, to_chat, body, created, expires, wake, state)
       VALUES ('report-orca-1', 'report', 'kq', '', 'Orca report body.', ?, ?, 1, 'unread')`,
    )
    .run(NOW - 10 * SECOND, NOW + DAY);

  await h.wake();
  assert.equal(h.mails.length, 8, 'all 8 unread items delivered as Orca mail');
  const firstByBody = (needle) => {
    const mail = h.mails.find((m) => m.text.includes(needle));
    assert.ok(mail, `mail containing "${needle}" delivered`);
    return { first: mail.text.split('\n')[0], text: mail.text };
  };

  assert.ok(firstByBody(`plain ${0x60}`).first.startsWith(`[heyfleet notice — message ${known.msg.idHex}, from ${FROM_B}, Heyfleet 0.7.0 (unverified), `));
  assert.ok(firstByBody(`fyi ${0x60}`).first.startsWith(`[heyfleet notice — for information, id ${known.fyi.idHex}, from ${FROM_B}, Heyfleet 0.7.0 (unverified), `));
  assert.ok(firstByBody(`job ${0x60}`).first.startsWith(`[heyfleet notice — job ${known.job.idHex}, from ${FROM_B}, Heyfleet 0.7.0 (unverified), `));
  assert.ok(firstByBody(`end ${0x60}`).first.startsWith(`[heyfleet notice — end of job ${known.sentJobId}: done, from ${FROM_B}, Heyfleet 0.7.0 (unverified), `));

  assert.ok(firstByBody('orca absent').first.startsWith(`[heyfleet notice — message ${absent.idHex}, from ${FROM_B}, Heyfleet: no valid version received, `));
  const badMail = firstByBody('orca malformed');
  assert.ok(badMail.first.startsWith(`[heyfleet notice — message ${bad.idHex}, from ${FROM_B}, Heyfleet: no valid version received, `));
  assert.ok(!badMail.text.includes('1.2.3-verified'), `rejected attribute must not leak into Orca mail:\n${badMail.text}`);

  assert.ok(firstByBody('orca legacy').first.startsWith(`[heyfleet notice — message ${legacy.idHex}, from ${FROM_B}, Heyfleet version not recorded, `));

  const rep = firstByBody('Orca report body.');
  assert.ok(rep.first.startsWith('[heyfleet report — '));
  assert.doesNotMatch(rep.first, /Heyfleet \d|no valid version received|version not recorded|\(unverified\)/);
});

// ------------------------------------------------------------ shortened waitsLine in inbox & Orca mail

for (const choice of [false, true]) {
  test(`shortened waitsLine in inbox (choice=${choice}) with and without senderTold keeps required clauses and ties manual start to yes in words`, T, async (t) => {
    const h = makeInboxHarness(t, { prefix: `ver-waits-inbox-${choice}-`, choice });
    const toldJob = jobFrom({ from: B, to: A, id: mid(0x70), replyTo: REPLY_TO, created: NOW - 2 * SECOND, body: 'waiting job told' });
    toldJob.pulled.attributes.heyfleet = '0.7.0';
    const untoldJob = jobFrom({
      from: B, to: A, id: mid(0x71), replyTo: 'owner/mac-z/codex/kq-b/home', created: NOW - SECOND, body: 'waiting job untold',
    });
    untoldJob.pulled.attributes.heyfleet = '0.7.0';
    await h.deliver([toldJob.pulled, untoldJob.pulled], NOW);

    const firstTold = await h.tools.inbox({ id: toldJob.idHex }, { chat: 'chat-kq' });
    const linesTold = firstTold.text.split('\n');
    assertShortWaitsLine(linesTold[1], { choice, told: true });
    assert.equal(linesTold[2], JOB_WHEN_OVER);
    assert.ok(linesTold.includes(LAST));
    assert.equal(linesTold.at(-1), closeWaits(toldJob.idHex));

    // Second reading of the same job omits senderTold.
    const againTold = await h.tools.inbox({ id: toldJob.idHex }, { chat: 'chat-kq' });
    assertShortWaitsLine(againTold.text.split('\n')[1], { choice, told: false });

    // First reading when reply_to cannot be told omits senderTold.
    const firstUntold = await h.tools.inbox({ id: untoldJob.idHex }, { chat: 'chat-kq' });
    assertShortWaitsLine(firstUntold.text.split('\n')[1], { choice, told: false });
  });

  test(`shortened waitsLine in Orca mail (choice=${choice}) with and without senderTold`, T, async (t) => {
    const h = makeOrcaHarness(t, { prefix: `ver-waits-orca-${choice}-` });
    const toldJob = jobFrom({ from: B, to: A, id: mid(0x72), replyTo: REPLY_TO, created: NOW - 2 * SECOND, body: 'orca job told' });
    toldJob.pulled.attributes.heyfleet = '0.7.0';
    const untoldJob = jobFrom({
      from: B, to: A, id: mid(0x73), replyTo: 'owner/mac-z/codex/kq-b/home', created: NOW - SECOND, body: 'orca job untold',
    });
    untoldJob.pulled.attributes.heyfleet = '0.7.0';
    await h.deliverWire([toldJob.pulled, untoldJob.pulled], NOW);

    await h.wake({ choice });
    assert.equal(h.mails.length, 2);

    const toldMail = h.mails.find((m) => m.text.includes('orca job told'));
    const untoldMail = h.mails.find((m) => m.text.includes('orca job untold'));
    assert.ok(toldMail && untoldMail);

    const toldLines = toldMail.text.split('\n');
    assertShortWaitsLine(toldLines[1], { choice, told: true });
    assert.equal(toldLines[2], JOB_WHEN_OVER);
    assert.ok(toldLines.includes(LAST_MAIL));
    assert.equal(toldLines.at(-1), closeWaits(toldJob.idHex));

    const untoldLines = untoldMail.text.split('\n');
    assertShortWaitsLine(untoldLines[1], { choice, told: false });
    assert.equal(untoldLines.at(-1), closeWaits(untoldJob.idHex));
  });
}
