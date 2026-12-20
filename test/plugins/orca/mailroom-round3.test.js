// Round 3 tests for the Orca mailroom (group 29 in PR 53: names and the
// fallback): plugins/orca/bin/mailroom.js startOrcaMailroom.
// Requirement: work/issue-17-orca-plugin/interface-round3.md
//   section 2 "Mailroom": it reads the fallback from
//   ~/.agent-msg/orca/config.json (fallback, else botFather, else main) each
//   time it resolves it, in the waker's claims and in core's mailroom; a
//   change to config.json while it runs takes effect without a restart.
//   Section 3, new test 2 (old and new keys, through the mailroom).
// Spec: tasks.md 29.2 (with fallback triage and an old botFather ops in one
//   config.json, both homes held, the wake goes to triage/home only, also
//   after the value changes while the mailroom runs).
//
// As in mailroom.test.js: the fake Google of test/core/helpers/google.js,
// notices built by test/core/helpers/messages.js for identity A, a stand-in
// orca seam for worktree ps (helpers fakeOrca), a fake orca executable for
// the send (helpers fakeOrcaBin), terminals run with /bin/sh -c.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startOrcaMailroom } from '../../../plugins/orca/bin/mailroom.js';
import { openStore } from '../../../core/store.js';
import { idText } from '../../../core/friends.js';
import { scratch, waitFor } from '../../core/helpers/procs.js';
import { certs, MINUTE } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import {
  A, HOUR, notice, KB_ID, OPS_ID, HOME_S, FAST, TOKENS,
  makeBotFolder, psOf, botHome, ownChat, fakeOrca, fakeOrcaBin, terminals, orcaStore, orcaDir, messageState,
} from './helpers.js';

const posixOnly = { skip: process.platform === 'win32' ? 'the fake orca is a shell script' : false, timeout: 60_000 };
const TRIAGE_ID = '0b5e8c1a-5555-4aaa-8bbb-00000000000e';
const TRIAGE_S = 'c0ffee00-0000-4000-8000-000000000011';
const OPS_S = 'c0ffee00-0000-4000-8000-000000000012';

test('round 3 #2 the mailroom with config.json fallback triage and botFather ops mails a notice for an unknown name to triage\'s Home Chat only; after config.json changes to ops while it runs, the next one goes to ops', posixOnly, async (t) => {
  const s = scratch(t, 'orca-mailroom3-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  ctx.lease.release();
  const configFile = path.join(orcaDir(home), 'config.json');
  const writeConfig = (change) => {
    const config = { ...JSON.parse(fs.readFileSync(configFile, 'utf8')), ...change };
    fs.writeFileSync(configFile, JSON.stringify(config, null, 2) + '\n');
  };
  writeConfig({ fallback: 'triage', botFather: 'ops' });
  const kb = makeBotFolder(home, 'kb', KB_ID);
  const triage = makeBotFolder(home, 'triage', TRIAGE_ID);
  const ops = makeBotFolder(home, 'ops', OPS_ID);
  const fake = fakeOrca({
    ps: psOf([botHome(kb.path, 'kb', [ownChat(HOME_S)]), botHome(triage.path, 'triage', [ownChat(TRIAGE_S)]), botHome(ops.path, 'ops', [ownChat(OPS_S)])]),
  });
  const orcaBin = fakeOrcaBin(path.join(s.dir, 'fake-orca'), { stdout: JSON.stringify({ ok: true, result: { messageId: 'orca-mail' } }) + '\n' });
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
  const publish = async (n, toBot, body) => {
    const now = Date.now();
    const m = notice({ n, toBot, wake: true, body, created: now - 1000, expires: now + HOUR });
    await google.client('sender').publish('messages', [{ data: m.pulled.data, attributes: m.pulled.attributes }]);
    return m;
  };

  const first = await publish(1, 'kx', 'for kx, nobody holds it');
  await waitFor(() => messageState(check, first.idHex) === 'read', { timeoutMs: 15_000, what: 'the first notice to be mailed' });
  assert.equal(term.opened.length, 1);
  assert.equal(term.opened[0].path, triage.path, 'the terminal opens in triage\'s folder');
  const argv = orcaBin.argv();
  assert.deepEqual(argv.slice(2, 4), ['--to', `bot:${TRIAGE_ID}`], 'mailed to triage, not ops');
  assert.ok(!argv.includes('--chat'), 'to triage\'s Home Chat');
  assert.ok(orcaBin.body().includes('for kx'), 'the mail names the original addressee');

  // The owner changes the fallback while the mailroom runs.
  writeConfig({ fallback: 'ops' });
  const second = await publish(2, 'ky', 'for ky, nobody holds it');
  await waitFor(() => messageState(check, second.idHex) === 'read', { timeoutMs: 15_000, what: 'the second notice to be mailed' });
  assert.equal(term.opened.length, 2);
  assert.equal(term.opened[1].path, ops.path, 'the next one opens in ops\'s folder');
  assert.deepEqual(orcaBin.argv().slice(2, 4), ['--to', `bot:${OPS_ID}`]);
});

// Core's mailroom gets the fallback too (interface-round3.md section 2
// "Mailroom"): its audit line for a stored notice no chat is routed to names
// the fallback (design.md "Names, the fallback and the first question":
// "no chat holds <name>/home or <fallback>/home").
test('round 3 #2 the mailroom with config.json fallback triage and no Orca bot triage: a wake-on notice for kx stays unread, and its audit line says no chat holds kx/home or triage/home', posixOnly, async (t) => {
  const s = scratch(t, 'orca-mailroom3-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  ctx.lease.release();
  const configFile = path.join(orcaDir(home), 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(configFile, 'utf8')), fallback: 'triage' }, null, 2) + '\n');
  const kb = makeBotFolder(home, 'kb', KB_ID);
  const fake = fakeOrca({ ps: psOf([botHome(kb.path, 'kb', [ownChat(HOME_S)])]) });
  const orcaBin = fakeOrcaBin(path.join(s.dir, 'fake-orca'), { stdout: JSON.stringify({ ok: true, result: { messageId: 'orca-mail' } }) + '\n' });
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
  const m = notice({ n: 1, toBot: 'kx', wake: true, body: 'for kx, nobody holds it', created: now - 1000, expires: now + HOUR });
  await google.client('sender').publish('messages', [{ data: m.pulled.data, attributes: m.pulled.attributes }]);
  await waitFor(() => messageState(check, m.idHex) !== undefined, { timeoutMs: 15_000, what: 'the notice to be stored' });

  const lines = check.db
    .prepare(`SELECT result FROM audit WHERE direction = 'in' AND id = ? ORDER BY seq`)
    .all(m.idHex)
    .map((r) => r.result);
  assert.ok(lines.length >= 1, `an audit line for the notice: ${JSON.stringify(lines)}`);
  assert.ok(lines.some((l) => l.includes('no chat holds kx/home or triage/home')), `names the fallback triage: ${JSON.stringify(lines)}`);
  assert.ok(!lines.some((l) => l.includes('main/home')), `not main: ${JSON.stringify(lines)}`);
  assert.equal(messageState(check, m.idHex), 'unread');
  assert.deepEqual(term.opened, [], 'mailed to no one');
});
