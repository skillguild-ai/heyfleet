// Round 2 tests for one Orca mail from a terminal (review of PR 53):
// plugins/orca/lib/deliver.js deliverMail.
// Requirement: work/issue-17-orca-plugin/interface-round2.md
//   R4 a result that appears after timeoutMs is uncertain, even when the poll
//      wakes after the deadline and finds a clean success or refusal
//      (timeoutMs 560, pollMs 500, exit file at about 700 ms); delivered needs
//      a messageId non-empty after trimming, refused an error.code non-empty
//      after trimming; a blank one is uncertain.
//   R5 (interface change) openTerminal may resolve { terminalId: null } or
//      with no terminalId: the command was handed to a terminal but no id
//      came back. deliverMail still waits up to timeoutMs, judges the result
//      as usual, and never calls closeTerminal. openTerminal rejecting is
//      still failed. A failure before openTerminal (the mail dir cannot be
//      made or written) is failed, never a throw and never uncertain, and
//      opens no terminal.
// Spec: specs/harness-plugins/spec.md "Orca plugin is Orca's mailroom" (only
//   a confirmed refusal releases; anything else, or nothing in 60 s, keeps
//   the claim).
//
// As in deliver.test.js: a fake orca executable (helpers fakeOrcaBin) and
// terminals that run the real command with /bin/sh -c (helpers terminals).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { deliverMail } from '../../../plugins/orca/lib/deliver.js';
import { scratch } from '../../core/helpers/procs.js';
import { KB_ID, OWN_S, fakeOrcaBin, terminals, listTree } from './helpers.js';

const posixOnly = { skip: process.platform === 'win32' ? 'the fake orca is a shell script' : false, timeout: 30_000 };
const TEXT = 'done, see PR #4';
const OK = (id = 'msg-123') => JSON.stringify({ ok: true, result: { messageId: id } }) + '\n';
const REFUSED = (code = 'runtime_error') => JSON.stringify({ ok: false, error: { code, message: 'kb has no chat' } }) + '\n';
const pick = (r) =>
  Object.fromEntries(['outcome', 'messageId', 'errorCode'].filter((k) => r?.[k] !== undefined).map((k) => [k, r[k]]));

function world(t, orcaOptions = {}, termOptions = {}) {
  // Before scratch: clean-ups run in this order, and a fake orca that still
  // starts (R5, no terminal id) writes in the folder that scratch removes.
  const term = terminals(t, termOptions);
  const s = scratch(t, 'orca-deliver2-');
  const botFolder = path.join(s.dir, 'home', '.orca', 'bots', 'kb');
  fs.mkdirSync(botFolder, { recursive: true });
  const dir = path.join(s.dir, 'mail');
  fs.mkdirSync(dir, { recursive: true });
  const fake = fakeOrcaBin(path.join(s.dir, 'fake-orca'), orcaOptions);
  const send = (opts = {}) =>
    deliverMail({
      orcaBin: fake.bin, botId: KB_ID, chatId: null, text: TEXT, path: botFolder, dir,
      openTerminal: term.openTerminal, closeTerminal: term.closeTerminal, timeoutMs: 10_000, pollMs: 20, ...opts,
    });
  return { s, botFolder, dir, fake, term, send };
}

// ------------------------------------------------------------ R4: the deadline

for (const [what, orcaOptions] of [
  ['a clean success', { stdout: OK('msg-late'), code: 0 }],
  ['a clean refusal', { stdout: REFUSED('runtime_error'), stderr: 'error: kb has no chat\n', code: 1 }],
]) {
  test(`R4 ${what} that appears after timeoutMs, found by a poll that wakes after the deadline, is uncertain`, posixOnly, async (t) => {
    // The send ends at about 700 ms; the polls are at 500 and 1000 ms; the deadline is 560 ms.
    const w = world(t, { ...orcaOptions, sleepSeconds: 0.7 });
    const r = await w.send({ timeoutMs: 560, pollMs: 500 });
    assert.deepEqual(pick(r), { outcome: 'uncertain' });
    assert.deepEqual(w.term.closed, [w.term.opened[0].terminalId], 'the terminal is closed');
  });
}

// R4, an event loop that wakes late: openTerminal runs the command to its end,
// then the clock passes the deadline before it resolves. deliverMail's first
// look at the result comes after the deadline, with a clean success already
// there: it must still be uncertain. The command is a real child, but Date.now()
// is set by the test (issue 100): it stands still while the child runs, so the
// result is written inside timeoutMs however slow the child is, and then jumps
// well past the deadline, as it reads after a loop that was blocked that long.
test('R4 a clean success already written, but first seen after timeoutMs because the event loop woke late, is uncertain', posixOnly, async (t) => {
  const w = world(t, { stdout: OK('msg-seen-late'), code: 0 });
  const timeoutMs = 300;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now); // put back when the test ends
  let started = 0;
  let resultAt = 0;
  let written = [];
  const openTerminal = async ({ path: cwd, command }) => {
    const { spawn } = await import('node:child_process');
    const proc = spawn('/bin/sh', ['-c', command], { cwd, env: { PATH: '/usr/bin:/bin', HOME: cwd }, stdio: 'ignore' });
    await new Promise((resolve) => proc.once('exit', resolve));
    resultAt = Date.now() - started;
    written = listTree(w.dir);
    now = started + timeoutMs + 300; // well past the deadline
    return { terminalId: 'term-late' };
  };
  const closed = [];
  started = Date.now();
  const r = await w.send({ timeoutMs, pollMs: 20, openTerminal, closeTerminal: async (id) => { closed.push(id); } });
  assert.ok(resultAt < timeoutMs, `set-up: the result was written inside timeoutMs (${resultAt} ms)`);
  assert.ok(written.some((f) => f.endsWith('.exit')), `set-up: the exit code file was there before the clock moved (${written})`);
  assert.ok(w.fake.ran(), 'set-up: the send ran');
  assert.deepEqual(pick(r), { outcome: 'uncertain' });
  assert.deepEqual(closed, ['term-late'], 'the terminal it opened is closed');
});

// ------------------------------------------------------------ R4: blank fields

for (const [what, orcaOptions] of [
  ['exit 0 with a messageId of spaces', { stdout: OK('   '), code: 0 }],
  ['exit 0 with a messageId of a tab and a newline', { stdout: OK('\t\n'), code: 0 }],
  ['exit 1 with an error code of spaces', { stdout: REFUSED('  '), code: 1 }],
  ['exit 1 with an error code of a tab', { stdout: REFUSED('\t'), code: 1 }],
]) {
  test(`R4 ${what} is uncertain`, posixOnly, async (t) => {
    const w = world(t, orcaOptions);
    const r = await w.send();
    assert.deepEqual(pick(r), { outcome: 'uncertain' });
    assert.ok(w.fake.ran(), 'the send did run');
  });
}

// ------------------------------------------------------------ R5: no terminal id came back

for (const [label, noId] of [['{ terminalId: null }', true], ['no terminalId', 'missing']]) {
  test(`R5 openTerminal resolves ${label}: the result is still judged (delivered, refused, or uncertain at the deadline), and closeTerminal is never called`, posixOnly, async (t) => {
    await t.test('delivered', async (st) => {
      const w = world(st, { stdout: OK('msg-noid'), code: 0 }, { noId });
      const r = await w.send({ chatId: OWN_S });
      assert.deepEqual(pick(r), { outcome: 'delivered', messageId: 'msg-noid' });
      assert.equal(w.fake.body(), TEXT);
      assert.deepEqual(w.term.closed, [], 'closeTerminal never called');
      assert.deepEqual(listTree(w.dir), [], 'no file left in dir');
    });
    await t.test('refused', async (st) => {
      const w = world(st, { stdout: REFUSED('runtime_error'), stderr: 'error: no chat\n', code: 1 }, { noId });
      const r = await w.send({ chatId: OWN_S });
      assert.deepEqual(pick(r), { outcome: 'refused', errorCode: 'runtime_error' });
      assert.deepEqual(w.term.closed, []);
    });
    await t.test('uncertain at the deadline', async (st) => {
      const w = world(st, { stdout: OK('late'), code: 0, sleepSeconds: 30 }, { noId });
      const started = Date.now();
      const r = await w.send({ timeoutMs: 400, pollMs: 20 });
      assert.deepEqual(pick(r), { outcome: 'uncertain' });
      assert.ok(Date.now() - started >= 300, 'it waited for the result');
      assert.deepEqual(w.term.closed, []);
    });
  });
}

// ------------------------------------------------------------ R5: failures before openTerminal

test('R5 a mail dir that cannot be made or written is failed, not a throw, and opens no terminal', posixOnly, async (t) => {
  const cases = [
    ['a file where the dir should be', (w) => {
      const file = path.join(w.s.dir, 'not-a-dir');
      fs.writeFileSync(file, 'x');
      return file;
    }],
    ['a dir under a file', (w) => {
      const file = path.join(w.s.dir, 'plain-file');
      fs.writeFileSync(file, 'x');
      return path.join(file, 'mail');
    }],
  ];
  for (const [what, makeDir] of cases) {
    await t.test(what, async (st) => {
      const w = world(st, { stdout: OK(), code: 0 });
      const dir = makeDir(w);
      let r;
      try {
        r = await w.send({ dir });
      } catch (error) {
        assert.fail(`deliverMail threw: ${error?.message}`);
      }
      assert.deepEqual(pick(r), { outcome: 'failed' }, what);
      assert.deepEqual(w.term.opened, [], 'no terminal opened');
      assert.equal(w.fake.ran(), false, 'orca not run');
    });
  }
});
