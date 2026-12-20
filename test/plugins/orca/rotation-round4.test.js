// Round 4 tests for the Orca plugin: a key rotation is picked up without a
// restart (review of PR 53, d06a6e6).
// Requirement: work/issue-17-orca-plugin/interface-round4.md
//   1. With the Orca tool server running, rotate the orca identity: the next
//      whoami gives the new friend code, without a restart.
//   2. With startOrcaMailroom running and holding the lease, rotate the orca
//      identity: a notice from a friend sealed to the new keys (after that
//      friend confirmed the new code) is stored and can be read, not refused
//      as cannot-open; a notice sealed to the old keys that arrives just after
//      the rotation still opens (the `previous` key).
// Spec: design.md "On each machine" (identity.json, `previous` after a
// rotation, reload without a restart); identity-and-friends "New keys keep the
// same inbox", scenario "Reply after confirmed rotation".
//
// The rotation is core's own (core/rotate.js rotate, harness orca), driven
// with fakes as test/core/rotate-cmd.test.js does: tokens given (no gcloud),
// the fake Google of test/core/helpers/google.js. Expected friend codes come
// from core (friendCode, cardKeys, readIdentity) and from rotate's answer.
//
// B's confirm of A's new code happens on B's machine and changes nothing in
// A's store; what A then receives is a notice from B sealed to A's new public
// key. The test builds that notice with test/core/helpers/messages.js
// makeMessage (signed by B, sealed for the rotated identity read back from
// identity.json) and publishes it to A's inbox in the fake Google.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { startOrcaToolServer } from '../../../plugins/orca/bin/server.js';
import { startOrcaMailroom } from '../../../plugins/orca/bin/mailroom.js';
import { rotate } from '../../../core/rotate.js';
import { readIdentity } from '../../../core/identity.js';
import { cardKeys, readCard } from '../../../core/directory.js';
import { friendCode } from '../../../core/friend-code.js';
import { idText } from '../../../core/friends.js';
import { listUnread } from '../../../core/notices.js';
import { openStore } from '../../../core/store.js';
import { scratch, waitFor } from '../../core/helpers/procs.js';
import { certs, makeMessage, MINUTE } from '../../core/helpers/messages.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import {
  A, B, HOUR, mid, KB_ID, HOME_S, FAST, TOKENS,
  makeBotFolder, psOf, chatsOf, botHome, ownChat, fakeOrca, fakeOrcaBin, terminals,
  orcaStore, orcaDir, holdHome, leaseHolder, messageState, within,
} from './helpers.js';

const posixOnly = { skip: process.platform === 'win32' ? 'the fake orca is a shell script' : false, timeout: 60_000 };

// Tokens for core's rotate: a signed-in account (its login check passes), no robot.
const ROTATE_TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests');
  },
  async accessToken() {
    return 'fake-round4-token';
  },
};

const codeOf = (identity) => friendCode({ id: identity.id, ...cardKeys(identity) });
const textOf = (result) => result.content.map((c) => c.text).join('');

const rotateOrca = (home, google, extra = {}) =>
  rotate({
    harness: 'orca',
    home,
    nodeVersion: '26.11.1',
    tokens: ROTATE_TOKENS,
    makePubSub: () => google.client('rotate'),
    leaseWaitMs: 10_000,
    leasePollMs: 30,
    ...extra,
  });

// ------------------------------------------------------------ 1. the tool server

test('round 4 #1 the Orca tool server: after a rotation of the orca identity, the next whoami gives the new friend code, without a restart', posixOnly, async (t) => {
  const s = scratch(t, 'orca-rot4-srv-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  const kb = makeBotFolder(home, 'kb', KB_ID);
  holdHome(ctx.store, 'kb');
  ctx.lease.release();
  const kbChats = chatsOf('kb', [{ id: HOME_S, home: true }]);
  const fake = fakeOrca({ ps: psOf([botHome(kb.path, 'kb', [ownChat(HOME_S)])]), chats: { [KB_ID]: kbChats, kb: kbChats } });

  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 15_000 });
  const server = await startOrcaToolServer({
    home, env: { PATH: '/usr/bin:/bin', ORCA_AGENT_SESSION_ID: HOME_S }, orca: fake.orca, input, output, submitTimeoutMs: 300,
  });
  t.after(async () => {
    client.end();
    await within(server.closed, 5000, 'the tool server to close');
  });
  await client.initialize();

  const oldCode = codeOf(A);
  const before = await client.call('whoami', {});
  assert.notEqual(before.isError, true, `whoami before: ${textOf(before)}`);
  assert.ok(textOf(before).includes(oldCode), `whoami before the rotation gives A's code ${oldCode}: ${textOf(before)}`);

  const google = fakeGoogle({ emptyWaitMs: 20 });
  const res = await rotateOrca(home, google);
  assert.equal(res.rotated, true, `rotate: ${JSON.stringify(res)}`);
  const rotated = readIdentity(orcaDir(home));
  assert.equal(idText(rotated.id), idText(A.id), 'set-up: a rotation keeps the id');
  const newCode = codeOf(rotated);
  assert.equal(res.code, newCode, 'set-up: rotate reports the code of the new identity.json');
  assert.notEqual(newCode, oldCode, 'set-up: the code changed');

  const after = await client.call('whoami', {});
  assert.notEqual(after.isError, true, `whoami after: ${textOf(after)}`);
  assert.ok(textOf(after).includes(newCode), `whoami after the rotation gives the new code ${newCode}: ${textOf(after)}`);
  assert.ok(!textOf(after).includes(oldCode), `whoami after the rotation no longer gives the old code ${oldCode}: ${textOf(after)}`);
});

// ------------------------------------------------------------ 2. the mailroom

// A home with identity A (B and C friends), kb an Orca bot whose Home Chat
// row exists, and startOrcaMailroom running on the fake Google; resolves once
// the mailroom holds the lease.
async function mailroomWorld(t, prefix) {
  const s = scratch(t, prefix);
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  const kb = makeBotFolder(home, 'kb', KB_ID);
  holdHome(ctx.store, 'kb');
  ctx.lease.release();
  const fake = fakeOrca({ ps: psOf([botHome(kb.path, 'kb', [ownChat(HOME_S)])]) });
  const orcaBin = fakeOrcaBin(path.join(s.dir, 'fake-orca'), { stdout: JSON.stringify({ ok: true, result: { messageId: 'orca-mail-1' } }) + '\n' });
  const term = terminals(t);
  const logs = [];
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${idText(A.id)}`);
  google.addSubscription(`dir-${idText(A.id)}`);
  const running = await startOrcaMailroom({
    home, orcaBin: orcaBin.bin, orca: fake.orca, openTerminal: term.openTerminal, closeTerminal: term.closeTerminal,
    pubsub: google.client('orca'), tokens: TOKENS, certs, mailroom: FAST, wakeEveryMs: 20, botsEveryMs: 50,
    log: (...a) => logs.push(a.map(String).join(' ')),
  });
  t.after(() => running.stop());
  const check = openStore(ctx.file);
  s.onCleanup(() => check.close());
  await waitFor(() => {
    const holder = leaseHolder(check);
    return Boolean(holder) && holder !== 'seed';
  }, { timeoutMs: 10_000, what: 'the Orca mailroom to hold the lease' });
  const diag = () =>
    `\naudit: ${JSON.stringify(check.db.prepare('SELECT direction, id, result FROM audit ORDER BY seq').all())}` +
    `\nlease: ${leaseHolder(check)}\nlog: ${JSON.stringify(logs.slice(-20))}`;
  return { home, google, check, diag };
}

// Refusal lines of received messages. A message that cannot be opened has no
// readable id, so its line has id null: these are counted, not matched by id.
const refusedIn = (store) =>
  store.db.prepare(`SELECT id, result FROM audit WHERE direction = 'in' AND result LIKE 'refused%' ORDER BY seq`).all().map((r) => ({ ...r }));

test('round 4 #2 the Orca mailroom holding the lease: after a rotation, a notice from a friend sealed to the new keys is stored and readable, and one sealed to the old keys still opens', posixOnly, async (t) => {
  const w = await mailroomWorld(t, 'orca-rot4-room-');
  const { check } = w;

  // A rotates (agent-msg rotate --harness orca) while the mailroom runs.
  const res = await rotateOrca(w.home, w.google);
  assert.equal(res.rotated, true, `rotate: ${JSON.stringify(res)}`);
  const rotated = readIdentity(orcaDir(w.home));
  assert.equal(idText(rotated.id), idText(A.id), 'set-up: a rotation keeps the id, so the inbox is the same');
  assert.notEqual(codeOf(rotated), codeOf(A), 'set-up: the keys changed');

  // B confirmed A's new code and replies: B's notice is sealed to A's new key.
  // Just after the rotation, a notice B sent before it learned of the
  // rotation arrives too, sealed to A's old key.
  const refusedBefore = refusedIn(check);
  const now = Date.now();
  const fresh = makeMessage({
    kind: 'notice', from: B, to: A, sealFor: rotated, id: mid(0x41), ackId: 'ack-new', created: now - 1000, expires: now + HOUR,
    payload: { fromBot: 'kb-b', toBot: 'kb', toChat: '', wake: false, body: 'reply after confirmed rotation' },
  });
  const inFlight = makeMessage({
    kind: 'notice', from: B, to: A, id: mid(0x42), ackId: 'ack-old', created: now - 2000, expires: now + HOUR,
    payload: { fromBot: 'kb-b', toBot: 'kb', toChat: '', wake: false, body: 'sent before the rotation' },
  });
  await w.google.client('b').publish('messages', [
    { data: fresh.pulled.data, attributes: fresh.pulled.attributes },
    { data: inFlight.pulled.data, attributes: inFlight.pulled.attributes },
  ]);

  // Wait until the mailroom has dealt with both: each stored, or a new refusal line.
  const stored = (m) => messageState(check, m.idHex) !== undefined;
  const newRefusals = () => refusedIn(check).slice(refusedBefore.length);
  await waitFor(() => (stored(fresh) && stored(inFlight)) || newRefusals().length > 0, {
    timeoutMs: 15_000, what: 'the mailroom to receive both notices',
  }).catch((e) => {
    e.message += `\nrotate: ${JSON.stringify(res)}${w.diag()}`;
    throw e;
  });

  assert.deepEqual(newRefusals(), [], `no notice is refused after the rotation${w.diag()}`);
  await waitFor(() => stored(fresh) && stored(inFlight), { timeoutMs: 15_000, what: `both notices to be stored${w.diag()}` });

  // Readable: kb's Home Chat lists both as unread, with their texts.
  const unread = listUnread(check, { chat: 'orca-home:kb' });
  const byId = new Map(unread.map((r) => [r.messageId, r]));
  assert.ok(byId.has(fresh.idHex), `kb/home can read the new-key notice: ${JSON.stringify(unread)}`);
  assert.ok(JSON.stringify(byId.get(fresh.idHex)).includes('reply after confirmed rotation'));
  assert.ok(byId.has(inFlight.idHex), `kb/home can read the old-key notice: ${JSON.stringify(unread)}`);
  assert.ok(JSON.stringify(byId.get(inFlight.idHex)).includes('sent before the rotation'));
});

// Core's rotate, with a running mailroom holding the lease, leaves the new
// card to that mailroom and waits for it (core/rotate.js; the same check as
// test/core/rotate-cmd.test.js "rotate while a live mailroom holds the
// lease"). Added beyond the note's list: the Orca mailroom is that running
// mailroom for harness orca.
test('round 4 #2b rotate while the Orca mailroom holds the lease: the mailroom publishes the new card, and rotate reports it so', posixOnly, async (t) => {
  const w = await mailroomWorld(t, 'orca-rot4-card-');
  const rotatePubSub = w.google.client('rotate');
  const res = await rotateOrca(w.home, w.google, { makePubSub: () => rotatePubSub });
  assert.equal(res.rotated, true, `rotate: ${JSON.stringify(res)}`);
  assert.equal(res.code, codeOf(readIdentity(orcaDir(w.home))), 'set-up: rotate reports the code of the new identity.json');
  assert.equal(rotatePubSub.publishes.length, 0, 'rotate did not publish itself while the mailroom held the lease');
  assert.ok(
    w.google.published.some((p) => p.topic === 'directory' && readCard(p.message).code === res.code),
    `the Orca mailroom published the card with the new code${w.diag()}`,
  );
  assert.equal(res.card, 'mailroom', `rotate saw the mailroom publish the card: ${JSON.stringify(res)}`);
  assert.equal(res.ok, true, JSON.stringify(res.problems));
});
