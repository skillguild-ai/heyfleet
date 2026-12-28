// In Orca, a turn that shows a job's choice ends with one visible line, never
// silently (2026-12-28). Orca lets a bot end a turn that mail started with a
// final message of only NO_REPLY when it thinks that nobody waits, and Orca
// does not draw such a silent turn: the page of the choice below the
// show_choice step was never seen, and the user never learnt that a job waited.
// With a visible last line, the page is drawn (live check of 2026-12-28).
//
// So wherever Orca's job-waits text names show_choice (the Orca mail of the
// waker, and inbox of the Orca tool server), it also tells the agent to end the
// turn with one visible line that a job waits for the user, and never silently,
// not with NO_REPLY. The Orca skill says the same. The other four apps stay as
// they are.
//
// Written from the requirement and the public interface, not from the code:
// plugins/orca/README.md (Jobs: "the bot's chat shows its choice below the
// agent's step"); spec chat-views (the chat that got the job SHALL show the user
// the choice); message-delivery "Reading a notice" (Orca mail carries the same
// text as inbox). The texts are checked by meaning, so that any faithful
// wording passes; the checker itself is tested on good and bad wordings below.
//
// The world of the Orca mail and the Orca inbox is that of choice-mail.test.js;
// the other apps' inbox is read through createTools with their address, as in
// test/core/choice-tools.test.js.

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { wakeDue } from '../../../plugins/orca/lib/waker.js';
import { startOrcaToolServer } from '../../../plugins/orca/bin/server.js';
import { receiveBatch } from '../../../core/receive.js';
import { scratch, repoRoot } from '../../core/helpers/procs.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { A, B, T0, SECOND, MINUTE, DAY, SUBSCRIPTION, certs, fakePubSub } from '../../core/helpers/messages.js';
import { jobFrom, jobsCard, messageRow } from '../../core/helpers/ends.js';
import { closeWaits } from '../../core/helpers/answers.js';
import { world as coreWorld, KQ_HOME } from '../../core/helpers/read-report.js';
import { KQ_ID, HOME_S, makeBotFolder, psOf, chatsOf, botHome, ownChat, fakeOrca, orcaStore, holdHome, within } from './helpers.js';

const T = { timeout: 30_000 };
const OWN = 'owner/mac-a/orca';
const ARRIVED = T0 + MINUTE;
const NOW = T0 + 5 * MINUTE;
const BODY = 'run the tests and send me the result';
const OTHER_APPS = ['claude-code', 'codex', 'antigravity', 'copilot'];
const CANNOT_BE_TOLD = 'owner/mac-z/codex/kq-b/home';

// ------------------------------------------------------------ the checker

// Sentences: each line, and inside a line each part after . ! or ?.
const sentencesOf = (text) =>
  text
    .split(/\n|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

// A line that the user sees: "one visible line", "a line your user can see",
// "a line shown to your user".
const VISIBLE_LINE =
  /\bvisible\s+(?:\w+\s+){0,3}?line\b|\bline\b[^.;]*\b(?:your|the)\s+user\s+(?:can\s+|will\s+)?sees?\b|\bline\b[^.;]*\b(?:visible|shown)\s+to\b/i;
// The turn ends with it: "end the turn with", "your turn ends with", "your last
// message", "the final reply".
const ENDS_TURN = /\bend(?:s|ing)?\b[^.]*\bturn\b|\bturn\b[^.]*\bends?\b|\b(?:last|final)\s+(?:message|line|reply)\b/i;
// What the line says: that a job waits, for the user.
const JOB_WAITS_FOR_USER = /\bjob\b[^.]*\b(?:waits?|waiting)\b/i;
const NAMES_USER = /\b(?:user|them|they)\b/i;
// Silence is ruled out: "never ... silently", "not with NO_REPLY", "no
// NO_REPLY", "without ... NO_REPLY", a negation at most six words before.
const NOT_SILENT = /\b(?:never|not|no|don't|nor|without)\s+(?:[\w,]+\s+){0,6}?(?:silent(?:ly)?\b|`?NO_REPLY\b)/i;

// What a text lacks of the instruction: a list of problems, empty when it
// carries it.
function visibleEndProblems(text) {
  const problems = [];
  const sentences = sentencesOf(text);
  const at = sentences.findIndex((s) => VISIBLE_LINE.test(s) && ENDS_TURN.test(s));
  if (at < 0) {
    problems.push('says to end the turn with one visible line');
  } else {
    const said = sentences.slice(at, at + 2).join(' ');
    if (!(JOB_WAITS_FOR_USER.test(said) && NAMES_USER.test(said))) problems.push('that line tells the user that a job waits for them');
  }
  if (!sentences.some((s) => NOT_SILENT.test(s))) problems.push('says never to end the turn silently, not with NO_REPLY');
  return problems;
}

// The lines of Heyfleet in a text of a job: every line but the sender's text.
const heyfleetLines = (text) =>
  text
    .split('\n')
    .filter((l) => l !== BODY)
    .join('\n');

// What was there before still is: the sender's text, do not start it, call
// show_choice with this id, then wait.
function assertKept(text, what) {
  const lines = heyfleetLines(text);
  assert.ok(text.includes(BODY), `${what}: the sender's text is there: ${text}`);
  assert.match(lines, /\bdo not start it\b/i, `${what}: still says not to start the job: ${text}`);
  assert.match(lines, /\bshow_choice\b[^.]*\b(?:this|its|the job's)\s+id\b/i, `${what}: still says to call show_choice with this id: ${text}`);
  assert.match(lines, /\bshow_choice\b[^.]*\bwait\b/i, `${what}: still says to wait after show_choice: ${text}`);
}

// The instruction is in Heyfleet's lines.
function assertInstruction(text, what) {
  assert.deepEqual(visibleEndProblems(heyfleetLines(text)), [], `${what}: ${text}`);
}

describe('the checker of the instruction to end the turn with a visible line', () => {
  test('accepts faithful wordings', () => {
    const good = [
      'Call show_choice with this id, then wait. After show_choice, end the turn with one visible line telling your user that a job waits for them (above); never end it silently, not with NO_REPLY.',
      'Then end your turn with one line your user can see, saying a job waits for them above. Never end this turn silently or with only `NO_REPLY`.',
      'Your last message must be one visible line that a job waits for your user above, not `NO_REPLY`.',
      "After you show a job's choice, end the turn with one visible line telling your user that a job waits for them; never end it silently.",
      'End the turn with one visible line. Say in it that a job waits for your user above; do not end with NO_REPLY.',
    ];
    for (const text of good) assert.deepEqual(visibleEndProblems(text), [], text);
  });

  test('catches a missing or reversed part', () => {
    const bad = [
      ['Call show_choice with this id, then wait.', /visible line/],
      ['After show_choice, end the turn with one visible line that a job waits for your user.', /silently/],
      ['After show_choice, end the turn with one visible line that a job waits for your user, or with NO_REPLY.', /silently/],
      ['After show_choice, end the turn silently with NO_REPLY.', /visible line/],
      ['After show_choice, tell your user that a job waits; never end silently.', /visible line/],
      ['End the turn with one visible line; never end it silently.', /a job waits/],
    ];
    for (const [text, expected] of bad) {
      const found = visibleEndProblems(text);
      assert.ok(found.some((p) => expected.test(p)), `expected ${expected} in ${JSON.stringify(found)} for: ${text}`);
    }
  });
});

// ------------------------------------------------------------ Orca mail

function mailWorld(t) {
  const s = scratch(t, 'orca-visible-end-');
  const ctx = orcaStore(s, path.join(s.dir, 'home'));
  holdHome(ctx.store, 'kq');
  const bots = new Map([['kq', { name: 'kq', id: KQ_ID, path: path.join(s.dir, 'bots', 'kq') }]]);
  const mails = [];
  const w = { s, ctx, store: ctx.store, bots, mails };
  w.deliver = async (call) => {
    mails.push(call);
    return { outcome: 'delivered', messageId: `orca-mail-${mails.length}` };
  };
  w.wake = (opts = {}) =>
    wakeDue(ctx.store, { lease: ctx.lease, bots, deliver: w.deliver, now: NOW, log: () => {}, address: OWN, kick: () => {}, ...opts });
  w.arrive = async (opts = {}) => {
    const job = jobFrom({ created: ARRIVED - SECOND, body: BODY, ...opts });
    const out = await receiveBatch({ lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch: [job.pulled], now: ARRIVED, certs });
    assert.equal(out.results[0].result, 'stored', `set-up: stored (${out.results[0].reason})`);
    return job.idHex;
  };
  return w;
}

for (const [what, opts] of [
  ['choice left out (the default)', {}],
  ['choice true', { choice: true }],
]) {
  for (const [who, arrive] of [
    ['a sender that Heyfleet tells', {}],
    ['a reply-to that cannot be told', { replyTo: CANNOT_BE_TOLD }],
  ]) {
    test(`Orca mail of a job that waits, ${what}, ${who}: after show_choice the turn ends with one visible line that a job waits for the user, never silently, not with NO_REPLY`, T, async (t) => {
      const w = mailWorld(t);
      const id = await w.arrive(arrive);
      await w.wake(opts);
      assert.equal(w.mails.length, 1, 'one mail');
      const { text } = w.mails[0];
      assertKept(text, `mail, ${what}, ${who}`);
      assert.equal(text.split('\n').at(-1), closeWaits(id), 'the closing line stays last');
      assertInstruction(text, `mail, ${what}, ${who}`);
    });
  }
}

test('Orca mail with choice off: the job is still mailed, asks in words and names no show_choice (whether it carries the line is left open)', T, async (t) => {
  const w = mailWorld(t);
  const id = await w.arrive();
  await w.wake({ choice: false });
  assert.equal(w.mails.length, 1, 'one mail');
  const { text } = w.mails[0];
  assert.ok(text.includes(BODY), text);
  assert.doesNotMatch(text, /\bshow_choice\b/, text);
  assert.match(heyfleetLines(text), /\bask\b[^.]*\bin\s+words\b[^.]*\bwhether\s+to\s+start\b/i, text);
  assert.match(heyfleetLines(text), /\bdo not start it\b/i, text);
  assert.equal(text.split('\n').at(-1), closeWaits(id), 'the closing line stays last');
});

// ------------------------------------------------------------ Orca inbox

// Reads one waiting job twice through the Orca tool server: the first read and
// a read again.
async function orcaInboxReads(t, extra = {}) {
  const s = scratch(t, 'orca-visible-end-inbox-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  holdHome(ctx.store, 'kq');
  const job = jobFrom({ created: base, expires: base + DAY, body: BODY });
  const out = await receiveBatch({ lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch: [job.pulled], now: base + SECOND, certs });
  assert.equal(out.results[0].result, 'stored', 'set-up: stored');
  ctx.lease.release();
  const kqChats = chatsOf('kq', [{ id: HOME_S, home: true }]);
  const fake = fakeOrca({ ps: psOf([botHome(kq.path, 'kq', [ownChat(HOME_S)])]), chats: { [KQ_ID]: kqChats, kq: kqChats } });
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 15_000 });
  const server = await startOrcaToolServer({
    home, env: { PATH: '/usr/bin:/bin', ORCA_AGENT_SESSION_ID: HOME_S }, orca: fake.orca, input, output, submitTimeoutMs: 300, ...extra,
  });
  try {
    await client.initialize();
    const first = await client.text('inbox', { id: job.idHex });
    const again = await client.text('inbox', { id: job.idHex });
    return { id: job.idHex, first, again };
  } finally {
    client.end();
    await within(server.closed, 5000, 'server closed');
  }
}

test('Orca inbox of a job that waits, choice left out (the default): the first read and a read again say that after show_choice the turn ends with one visible line that a job waits for the user, never silently, not with NO_REPLY', T, async (t) => {
  const { id, first, again } = await orcaInboxReads(t);
  const reads = [['inbox, first read', first], ['inbox, read again', again]];
  for (const [what, text] of reads) {
    assertKept(text, what);
    assert.equal(text.split('\n').at(-1), closeWaits(id), `${what}: the closing line stays last`);
  }
  const problems = reads.map(([what, text]) => [what, visibleEndProblems(heyfleetLines(text)), text]).filter(([, p]) => p.length > 0);
  assert.deepEqual(problems, [], 'both reads carry the instruction');
});

test('Orca inbox with choice off: the job is still read, asks in words and names no show_choice (whether it carries the line is left open)', T, async (t) => {
  const { id, first, again } = await orcaInboxReads(t, { choice: false });
  for (const [what, text] of [['first read', first], ['read again', again]]) {
    assert.ok(text.includes(BODY), `${what}: ${text}`);
    assert.doesNotMatch(text, /\bshow_choice\b/, `${what}: ${text}`);
    assert.match(heyfleetLines(text), /\bask\b[^.]*\bin\s+words\b[^.]*\bwhether\s+to\s+start\b/i, `${what}: ${text}`);
    assert.equal(text.split('\n').at(-1), closeWaits(id), `${what}: the closing line stays last`);
  }
});

// ------------------------------------------------------------ the other apps

for (const harness of OTHER_APPS) {
  test(`${harness}: inbox of a job that waits, with the choice on, names show_choice but carries no NO_REPLY and no instruction about ending silently`, T, async (t) => {
    const w = await coreWorld(t, { friends: [B], holds: [[KQ_HOME, 'kq']] });
    jobsCard(w.store, B);
    w.mailroom = false;
    const tools = w.toolsWith({ address: `owner/mac-a/${harness}`, choice: true, kick: () => {} });
    const job = jobFrom({ body: BODY });
    const [stored] = await w.receive([job]);
    assert.equal(stored.result, 'stored', `set-up: the job is stored (${stored.reason})`);
    for (const what of ['first read', 'read again']) {
      const out = await tools.inbox({ id: job.idHex }, { chat: KQ_HOME });
      assert.equal(out.status, 'ok', `${what}: ${out.text}`);
      assert.equal(messageRow(w.store, job.idHex).start, null, `set-up, ${what}: the job waits`);
      assert.match(out.text, /\bshow_choice\b/, `set-up, ${what}: the choice is on: ${out.text}`);
      assert.doesNotMatch(out.text, /NO_REPLY/, `${harness}, ${what}: ${out.text}`);
      assert.doesNotMatch(out.text, NOT_SILENT, `${harness}, ${what}: ${out.text}`);
    }
  });
}

// ------------------------------------------------------------ the skills

const skillOf = (harness) => fs.readFileSync(path.join(repoRoot, 'plugins', harness, 'skills', 'heyfleet', 'SKILL.md'), 'utf8');

// The body after the front matter, each paragraph and each list item as one
// block (as in test/plugins/skills-jobs.test.js).
function blocksOf(text) {
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
  const out = [];
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') {
      out.push('');
      continue;
    }
    const starts = /^(?:#+[ \t]|[-*+][ \t]|\d+\.[ \t]|>|\|)/.test(line);
    if (out.length > 0 && out.at(-1) !== '' && !starts && !/^#+[ \t]|^\|/.test(out.at(-1))) out[out.length - 1] += ` ${line}`;
    else out.push(line);
  }
  return out.filter(Boolean);
}

test('the Orca skill says that after a job\'s choice is shown the turn ends with one visible line that a job waits for the user, never silently, not with NO_REPLY', () => {
  const blocks = blocksOf(skillOf('orca'));
  const carrying = blocks.filter((b) => /\bchoice\b/i.test(b) && visibleEndProblems(b).length === 0);
  const near = blocks.filter((b) => /\bchoice\b/i.test(b)).map((b) => ({ block: b, problems: visibleEndProblems(b) }));
  assert.ok(carrying.length > 0, `one block of the Orca skill on a job's choice carries the instruction: ${JSON.stringify(near, null, 1)}`);
});

for (const harness of OTHER_APPS) {
  test(`${harness}: the skill does not mention NO_REPLY`, () => {
    assert.doesNotMatch(skillOf(harness), /NO_REPLY/, harness);
  });
}
