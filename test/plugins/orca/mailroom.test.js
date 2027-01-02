// Tests for the Orca mailroom process: plugins/orca/bin/mailroom.js
// startOrcaMailroom({ home, orcaBin, orca, openTerminal, closeTerminal,
// pubsub, tokens, certs, mailroom, wakeEveryMs, botsEveryMs, log }).
// Requirement:
//   it runs core's mailroom for the orca identity and the waker: a
//      notice received from Google for an Orca bot is delivered by
//      openTerminal/closeTerminal and then reads as read; stop() releases the
//      lease. Delivery dir: <home>/.heyfleet/orca/mail/.
//   (And what the mail carries and where it goes.)
// Spec: openspec/specs/harness-plugins/spec.md "Orca plugin is Orca's mailroom"
//   (scenario "Notice to an Orca bot"); docs/design.md the Orca row of the wake
//   table.
//
// Google is the in-memory fake of test/core/helpers/google.js; the notice is
// built by test/core/helpers/messages.js (sealed for identity A, which the
// home holds) and published into it. The orca CLI is a stand-in for
// `worktree ps` (helpers fakeOrca) and a fake executable for the send
// (helpers fakeOrcaBin); openTerminal runs the send line in a real shell, its
// values as positional parameters of a fixed script (helpers terminals), and
// refuses any other line (2027-01-02).

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { startOrcaMailroom } from '../../../plugins/orca/bin/mailroom.js';
import { openStore } from '../../../core/store.js';
import { idText } from '../../../core/friends.js';
import { scratch, waitFor } from '../../core/helpers/procs.js';
import { certs, MINUTE } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { LAST_MAIL, CLOSE } from '../../core/helpers/answers.js';
import { FORBIDDEN_CLI } from '../../core/helpers/not-set-up.js';
import {
  A, HOUR, notice, KQ_ID, HELPER_ID, HOME_S, HELPER_S, FAST, TOKENS, WRAP,
  makeBotFolder, psOf, botHome, ownChat, fakeOrca, fakeOrcaBin, terminals, orcaStore, orcaDir,
  messageState, leaseHolder, listTree, within,
} from './helpers.js';

const posixOnly = { skip: process.platform === 'win32' ? 'the fake orca is a shell script' : false, timeout: 60_000 };

test('a notice from Google for kq is mailed to kq\'s Home Chat through a terminal, then reads as read; stop() releases the lease', posixOnly, async (t) => {
  const s = scratch(t, 'orca-mailroom-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true }); // identity A, B a friend
  ctx.lease.release();
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  const helper = makeBotFolder(home, 'shop-helper', HELPER_ID);
  const fake = fakeOrca({ ps: psOf([botHome(kq.path, 'kq', [ownChat(HOME_S)]), botHome(helper.path, 'Shop Helper', [ownChat(HELPER_S)])]) });
  const orcaBin = fakeOrcaBin(path.join(s.dir, 'fake-orca'), { stdout: JSON.stringify({ ok: true, result: { messageId: 'orca-mail-1' } }) + '\n', code: 0 });
  const term = terminals(s);
  const check = openStore(ctx.file);
  s.onCleanup(() => check.close());
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${idText(A.id)}`);
  google.addSubscription(`dir-${idText(A.id)}`);
  const errors = [];
  const logged = [];

  const running = await startOrcaMailroom({
    home,
    orcaBin: orcaBin.bin,
    orca: fake.orca,
    openTerminal: term.openTerminal,
    closeTerminal: term.closeTerminal,
    pubsub: google.client('orca'),
    tokens: TOKENS,
    certs,
    mailroom: { ...FAST, onError: (e) => errors.push(e) },
    wakeEveryMs: 20,
    botsEveryMs: 50,
    log: (...a) => logged.push(a),
  });
  s.onCleanup(() => running.stop());
  assert.ok(running.mailroom, 'a core mailroom');

  await waitFor(() => leaseHolder(check) !== null, { timeoutMs: 5000, what: 'the mailroom to take the lease' });

  const now = Date.now();
  const body = 'tests pass, see PR #4';
  const m = notice({ n: 1, toBot: 'kq', wake: true, body, created: now - 1000, expires: now + HOUR });
  await google.client('sender').publish('messages', [{ data: m.pulled.data, attributes: m.pulled.attributes }]);

  await waitFor(() => messageState(check, m.idHex) === 'read', { timeoutMs: 15_000, what: 'the notice to read as read after its mail' });

  assert.ok(orcaBin.ran(), 'the send ran');
  const argv = orcaBin.argv();
  assert.deepEqual(argv.slice(0, 4), ['orchestration', 'send', '--to', `bot:${KQ_ID}`]);
  assert.ok(!argv.includes('--chat'), 'to the Home Chat: no --chat');
  const text = orcaBin.body();
  assert.ok(text.startsWith(`[heyfleet notice — message ${m.idHex}, from `), text);
  assert.ok(text.includes(WRAP), 'wrapped as outside information');
  assert.ok(text.endsWith(`\n${LAST_MAIL}\n${body}\n${CLOSE}`), 'the exact body, then the closing line of Heyfleet');

  assert.equal(term.opened.length, 1, 'one terminal');
  assert.equal(term.opened[0].path, kq.path, 'opened in kq\'s folder');
  assert.ok(!term.opened[0].command.includes(body), 'no notice text on the command line');
  assert.deepEqual(term.closed, [term.opened[0].terminalId], 'closed it');
  assert.ok(argv[argv.indexOf('--body-file') + 1].startsWith(path.join(orcaDir(home), 'mail') + path.sep), 'the body file is in the mail folder');
  assert.deepEqual(listTree(path.join(orcaDir(home), 'mail')), [], 'no file left in the mail folder');

  await within(running.stop(), 10_000, 'stop()');
  assert.equal(leaseHolder(check), null, 'stop() released the lease');
  assert.deepEqual(errors.map((e) => e.message), [], 'no mailroom errors');
});

test('a notice for information from Google is mailed to its bot\'s Home Chat too, with the line that nothing is expected, then reads as read', posixOnly, async (t) => {
  const s = scratch(t, 'orca-mailroom-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  ctx.lease.release();
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  const fake = fakeOrca({ ps: psOf([botHome(kq.path, 'kq', [ownChat(HOME_S)])]) });
  const orcaBin = fakeOrcaBin(path.join(s.dir, 'fake-orca'), { stdout: JSON.stringify({ ok: true, result: { messageId: 'x' } }) + '\n' });
  const term = terminals(s);
  const check = openStore(ctx.file);
  s.onCleanup(() => check.close());
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${idText(A.id)}`);
  google.addSubscription(`dir-${idText(A.id)}`);
  const running = await startOrcaMailroom({
    home, orcaBin: orcaBin.bin, orca: fake.orca, openTerminal: term.openTerminal, closeTerminal: term.closeTerminal,
    pubsub: google.client('orca'), tokens: TOKENS, certs, mailroom: FAST, wakeEveryMs: 20, botsEveryMs: 50, log: () => {},
  });
  s.onCleanup(() => running.stop());

  const now = Date.now();
  const info = notice({ n: 1, toBot: 'kq', wake: false, body: 'the build is done', created: now - 1000, expires: now + HOUR });
  await google.client('sender').publish('messages', [{ data: info.pulled.data, attributes: info.pulled.attributes }]);
  await waitFor(() => messageState(check, info.idHex) === 'read', { timeoutMs: 15_000, what: 'the notice to read as read after its mail' });
  assert.equal(term.opened.length, 1, 'one mail');
  assert.deepEqual(orcaBin.argv().slice(0, 4), ['orchestration', 'send', '--to', `bot:${KQ_ID}`]);
  const [head, ...rest] = orcaBin.body().split('\n');
  assert.ok(head.startsWith(`[heyfleet notice — for information, id ${info.idHex}, from `), head);
  assert.deepEqual(rest, [
    'For your information: the sender expects nothing back, so do not answer. If you waited for this, go on with your work.',
    WRAP,
    LAST_MAIL,
    'the build is done',
    CLOSE,
  ]);
});

test('on a home that is not set up the mailroom does not start, and its error says plain not set up with no CLI command', async (t) => {
  const s = scratch(t, 'orca-room-bare-');
  await assert.rejects(startOrcaMailroom({ home: s.dir, certs, log: () => {} }), (error) => {
    assert.match(error.message, /\bnot set up\b/i, error.message);
    assert.doesNotMatch(error.message, FORBIDDEN_CLI, error.message);
    return true;
  });
});
