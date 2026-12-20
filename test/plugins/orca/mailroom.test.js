// Tests for the Orca mailroom process (issue 17.1): plugins/orca/bin/mailroom.js
// startOrcaMailroom({ home, orcaBin, orca, openTerminal, closeTerminal,
// pubsub, tokens, certs, mailroom, wakeEveryMs, botsEveryMs, log }).
// Requirement: work/issue-17-orca-plugin/interface.md
//   AC13 it runs core's mailroom for the orca identity and the waker: a
//      wake-on notice received from Google for an Orca bot is delivered by
//      openTerminal/closeTerminal and then reads as read; stop() releases the
//      lease. Delivery dir: <home>/.agent-msg/orca/mail/.
//   (with AC1, AC7 and D1/D2 for what the mail carries and where it goes.)
// Spec: specs/harness-plugins/spec.md "Orca plugin is Orca's mailroom"
//   (scenario "Notice to an Orca bot"); design.md the Orca row of the wake
//   table.
//
// Google is the in-memory fake of test/core/helpers/google.js; the notice is
// built by test/core/helpers/messages.js (sealed for identity A, which the
// home holds) and published into it. The orca CLI is a stand-in for
// `worktree ps` (helpers fakeOrca) and a fake executable for the send
// (helpers fakeOrcaBin); openTerminal runs the command with /bin/sh -c.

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
import {
  A, HOUR, notice, KB_ID, BF_ID, HOME_S, BF_S, FAST, TOKENS, WRAP,
  makeBotFolder, psOf, botHome, ownChat, fakeOrca, fakeOrcaBin, terminals, orcaStore, orcaDir,
  messageState, leaseHolder, listTree, within,
} from './helpers.js';

const posixOnly = { skip: process.platform === 'win32' ? 'the fake orca is a shell script' : false, timeout: 60_000 };

test('AC13 a wake-on notice from Google for kb is mailed to kb\'s Home Chat through a terminal, then reads as read; stop() releases the lease', posixOnly, async (t) => {
  const s = scratch(t, 'orca-mailroom-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true }); // identity A, B a friend
  ctx.lease.release();
  const kb = makeBotFolder(home, 'kb', KB_ID);
  const bf = makeBotFolder(home, 'bot-father', BF_ID);
  const fake = fakeOrca({ ps: psOf([botHome(kb.path, 'kb', [ownChat(HOME_S)]), botHome(bf.path, 'Bot Father', [ownChat(BF_S)])]) });
  const orcaBin = fakeOrcaBin(path.join(s.dir, 'fake-orca'), { stdout: JSON.stringify({ ok: true, result: { messageId: 'orca-mail-1' } }) + '\n', code: 0 });
  const term = terminals(t);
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
  let stopped = false;
  t.after(async () => {
    if (!stopped) await running.stop();
  });
  assert.ok(running.mailroom, 'a core mailroom');

  const check = openStore(ctx.file);
  s.onCleanup(() => check.close());
  await waitFor(() => leaseHolder(check) !== null, { timeoutMs: 5000, what: 'the mailroom to take the lease' });

  const now = Date.now();
  const body = 'tests pass, see PR #4';
  const m = notice({ n: 1, toBot: 'kb', wake: true, body, created: now - 1000, expires: now + HOUR });
  await google.client('sender').publish('messages', [{ data: m.pulled.data, attributes: m.pulled.attributes }]);

  await waitFor(() => messageState(check, m.idHex) === 'read', { timeoutMs: 15_000, what: 'the notice to read as read after its mail' });

  assert.ok(orcaBin.ran(), 'the send ran');
  const argv = orcaBin.argv();
  assert.deepEqual(argv.slice(0, 4), ['orchestration', 'send', '--to', `bot:${KB_ID}`]);
  assert.ok(!argv.includes('--chat'), 'to the Home Chat: no --chat');
  const text = orcaBin.body();
  assert.ok(text.startsWith('[agent-msg notice — from '), text);
  assert.ok(text.includes(WRAP), 'wrapped as outside information');
  assert.ok(text.endsWith(body), 'the exact body');

  assert.equal(term.opened.length, 1, 'one terminal');
  assert.equal(term.opened[0].path, kb.path, 'opened in kb\'s folder');
  assert.ok(!term.opened[0].command.includes(body), 'no notice text on the command line');
  assert.deepEqual(term.closed, [term.opened[0].terminalId], 'closed it');
  assert.ok(argv[argv.indexOf('--body-file') + 1].startsWith(path.join(orcaDir(home), 'mail') + path.sep), 'the body file is in the mail folder');
  assert.deepEqual(listTree(path.join(orcaDir(home), 'mail')), [], 'no file left in the mail folder');

  await within(running.stop(), 10_000, 'stop()');
  stopped = true;
  assert.equal(leaseHolder(check), null, 'stop() released the lease');
  assert.deepEqual(errors.map((e) => e.message), [], 'no mailroom errors');
});

test('AC13 a wake-off notice from Google is stored unread and mailed to no one', posixOnly, async (t) => {
  const s = scratch(t, 'orca-mailroom-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  ctx.lease.release();
  const kb = makeBotFolder(home, 'kb', KB_ID);
  const fake = fakeOrca({ ps: psOf([botHome(kb.path, 'kb', [ownChat(HOME_S)])]) });
  const orcaBin = fakeOrcaBin(path.join(s.dir, 'fake-orca'), { stdout: JSON.stringify({ ok: true, result: { messageId: 'x' } }) + '\n' });
  const term = terminals(t);
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${idText(A.id)}`);
  google.addSubscription(`dir-${idText(A.id)}`);
  const running = await startOrcaMailroom({
    home, orcaBin: orcaBin.bin, orca: fake.orca, openTerminal: term.openTerminal, closeTerminal: term.closeTerminal,
    pubsub: google.client('orca'), tokens: TOKENS, certs, mailroom: FAST, wakeEveryMs: 20, botsEveryMs: 50, log: () => {},
  });
  t.after(() => running.stop());
  const check = openStore(ctx.file);
  s.onCleanup(() => check.close());

  const now = Date.now();
  const off = notice({ n: 1, toBot: 'kb', wake: false, body: 'fyi, no rush', created: now - 1000, expires: now + HOUR });
  const on = notice({ n: 2, toBot: 'kb', wake: true, body: 'please look', created: now - 500, expires: now + HOUR });
  await google.client('sender').publish('messages', [{ data: off.pulled.data, attributes: off.pulled.attributes }]);
  await waitFor(() => messageState(check, off.idHex) === 'unread', { timeoutMs: 15_000, what: 'the wake-off notice to be stored' });
  // The wake-on notice published after it: once it is mailed, rounds have run past the wake-off one.
  await google.client('sender').publish('messages', [{ data: on.pulled.data, attributes: on.pulled.attributes }]);
  await waitFor(() => messageState(check, on.idHex) === 'read', { timeoutMs: 15_000, what: 'the wake-on notice to be mailed' });
  assert.equal(term.opened.length, 1, 'one mail only, for the wake-on notice');
  assert.ok(orcaBin.body().endsWith('please look'));
  assert.equal(messageState(check, off.idHex), 'unread', 'the wake-off notice stays unread');
});
