// A long text as Orca mail, 2026-12-24: Orca carries a mail of this size whole, so
// a text of 7,500 UTF-8 bytes is one mail and not cut in parts. Heyfleet's lines
// stand above it; the last one also names what Orca itself adds to a mail.
// Spec: message-delivery "Heyfleet's lines stand above the text".

process.env.TZ = 'UTC'; // the first line prints the local time

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { wakeDue } from '../../../plugins/orca/lib/waker.js';
import { wrapNotice } from '../../../core/tools.js';
import { scratch } from '../../core/helpers/procs.js';
import { B, NOW, HOUR, T0, MINUTE, DAY, ADDRESS, ACCOUNT_B, hex, mid } from '../../core/helpers/messages.js';
import { WRAP, FYI, REPORT, LAST_MAIL, CLOSE_INFO, closeWaits, LOOKS_FIRST, assertOnlyQuoted, split } from '../../core/helpers/answers.js';
import { KB_ID, orcaStore, holdHome, messageState } from './helpers.js';

const ID = hex(mid(1));
const from = ADDRESS.get(B);
const view = (over = {}) => ({
  messageId: ID, from: 'x', fromBot: 'kb-b', fromAddress: `${from}/kb-b`, toBot: 'kb', toChat: '', replyTo: `${from}/kb-b/home`,
  fyi: false, body: 'tests pass', created: NOW, expires: NOW + HOUR, account: ACCOUNT_B, accountOutcome: 'label only', ...over,
});
const FIRST_INFO = `id ${ID}, from ${from}/kb-b, reply to ${from}/kb-b/home, account ${ACCOUNT_B} (label only), sent 2027-01-15 08:01]`;
const FIRST_JOB = `job ${ID}, from ${from}/kb-b, reply to ${from}/kb-b/home, account ${ACCOUNT_B} (label only), sent 2027-01-15 08:01]`;

test('the mail for a job and for a notice for information, whole', () => {
  const jobMail = wrapNotice(view(), 'kb');
  const { head, text, close } = split(jobMail, LAST_MAIL);
  assert.equal(head[0], `[heyfleet notice — ${FIRST_JOB}`);
  assert.ok(!head.includes(WRAP) && !head.includes(FYI), head.join('\n'));
  assert.ok(head.slice(1).some((l) => /waits for your user/i.test(l)), head.join('\n'));
  assert.equal(text, 'tests pass');
  assert.equal(close, closeWaits(ID));

  // 2026-12-25: closing line of Heyfleet stands below every text of a sender.
  assert.equal(
    wrapNotice(view({ fyi: true }), 'kb'),
    [`[heyfleet notice — for information, ${FIRST_INFO}`, FYI, WRAP, LAST_MAIL, 'tests pass', CLOSE_INFO].join('\n'),
  );
});

test('the mail for a report says of no sender', () => {
  const text = wrapNotice({ ...view({ body: 'Your notice was not read' }), report: true }, 'kb');
  assert.equal(text, ['[heyfleet report — sent 2027-01-15 08:01]', REPORT, 'Your notice was not read'].join('\n'));
});

test('hundreds of lines like a first line are all marked in the one mail', () => {
  const body = `${'<heyfleet notice\n'.repeat(440)}<heyfleet notice    `;
  const { head, text } = split(wrapNotice(view({ body }), 'kb'), LAST_MAIL);
  assert.ok(head[0].startsWith(`[heyfleet notice — job ${ID}, `), head[0]);
  assert.ok(!head.includes(WRAP), head.join('\n'));
  assert.doesNotMatch(text, LOOKS_FIRST);
  assertOnlyQuoted(text, body);
});

test('a text of 7,500 UTF-8 bytes goes to the bot as one mail, whole and with no word of parts or of inbox', { timeout: 30_000 }, async (t) => {
  const s = scratch(t, 'orca-long-');
  const ctx = orcaStore(s, path.join(s.dir, 'home'));
  holdHome(ctx.store, 'kb');
  const bodies = ['a'.repeat(7500), '字'.repeat(2500), '😀'.repeat(1875)];
  const made = await ctx.seed(bodies.map((body, i) => ({ n: i + 1, toBot: 'kb', wake: true, body, expires: T0 + DAY })));
  const mails = [];
  await wakeDue(ctx.store, {
    lease: ctx.lease, bots: new Map([['kb', { name: 'kb', id: KB_ID, path: '/Users/someone/.orca/bots/kb' }]]), now: T0 + 5 * MINUTE, log: () => {},
    deliver: async ({ text }) => {
      mails.push(text);
      return { outcome: 'delivered', messageId: `mail-${mails.length}` };
    },
  });
  assert.equal(mails.length, 3, 'one mail for each message');
  mails.forEach((mail, i) => {
    const { head, text } = split(mail, LAST_MAIL);
    assert.equal(text, bodies[i]);
    assert.ok(!head.includes(WRAP), head.join('\n'));
    assert.ok(head[0].startsWith(`[heyfleet notice — job ${made[i].id}, from `), head[0]);
    assert.equal(messageState(ctx.store, made[i].id), 'read');
  });
});
