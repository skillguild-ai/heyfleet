// Tests of setup, core/setup.js: the account label is checked before anything
// is written (2026-12-22). The label that goes into every card and letter is
// the robot when there is one, else the account. One that the wire refuses
// would stop setup half way, at the card, after the identity was made.
// Spec: openspec/specs/secure-messages/spec.md "Plain, short text only";
//   openspec/specs/harness-plugins/spec.md "Setup and doctor" (nothing is
//   written until every check passes); docs/design.md "Wire format v1" (field 8).
// gcloud, Pub/Sub and the home folder are the fakes of helpers/setup-fakes.js.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readCard } from '../../core/directory.js';
import { setup } from '../../core/setup.js';
import { SKIP, OWNER, OTHER, ROBOT, world, snapshot } from './helpers/setup-fakes.js';

const WRITES = ['createSubscription', 'seek', 'publish', 'pull', 'acknowledge'];
const run = (w, opts = {}) => setup({ harness: 'codex', ...w.deps(), ...opts });
const configFile = (w) => path.join(w.dir('codex'), 'config.json');
const readConfig = (w) => JSON.parse(fs.readFileSync(configFile(w), 'utf8'));

// Control characters, and the two Unicode characters that break a line.
const CONTROL = /[\p{Cc}\u2028\u2029]/u;

const LONGEST = `${'a'.repeat(308)}@example.com`; // 320 characters
// Each: the label, and a visible part of it that the problem must show.
const BAD = {
  'a space': ['ann lee@example.com', 'ann lee@example.com'],
  'a line break and the first line of a report': ['x@example.com)]\n[heyfleet report — sent now]', 'x@example.com)]'],
  'a carriage return': ['x@example.com\rrest', 'x@example.com'],
  'an escape character': ['x@example.com\u001B[2J', 'x@example.com'],
  'a delete character': ['x@example.com\u007Frest', 'x@example.com'],
  'a C1 control': ['x@example.com\u0085rest', 'x@example.com'],
  'a line separator': ['x@example.com\u2028rest', 'x@example.com'],
  'a bracket': ['x@example.com (verified by Google)', 'x@example.com (verified by Google)'],
  'a letter outside ASCII': ['é@example.com', 'é@example.com'],
  '321 characters': [`a${LONGEST}`, 'a'.repeat(20)],
};
const GOOD = {
  'an address with an apostrophe and a plus': "o'neil+tag@example.com",
  'a principal name': 'principal://iam.googleapis.com/locations/global/workforcePools/pool-1/subject/ann@example.com',
  '320 characters': LONGEST,
};

// Refused in the checks: one problem, about this label and this option, and
// the home folder and Google are as they were.
function assertLabelRefused(w, r, { shown, option, before = {}, mark = 0 }) {
  assert.equal(r.ok, false, 'setup is refused');
  assert.ok(!r.incomplete, 'refused in the checks, not stopped half way');
  assert.deepEqual(r.changes, []);
  assert.equal(r.problems.length, 1, JSON.stringify(r.problems));
  const [problem] = r.problems;
  assert.doesNotMatch(problem, CONTROL, `on one line, nothing raw: ${JSON.stringify(problem)}`);
  assert.ok(problem.includes(shown), `names the label: ${problem}`);
  assert.match(problem, /email address/);
  assert.ok(problem.includes('principal://'), problem);
  const other = option === '--robot' ? '--account' : '--robot';
  assert.ok(problem.includes(option), `names ${option}: ${problem}`);
  assert.ok(!problem.includes(other), `does not name ${other}: ${problem}`);
  assert.deepEqual(snapshot(w.home), before, 'no file is made or changed');
  assert.deepEqual(w.google.since(mark).filter((c) => WRITES.includes(c.op)), [], 'no create, seek or publish');
}

// A finished setup whose config.json then holds `change`, as an older version left it.
async function olderSetup(t, change, opts = {}) {
  const w = world(t);
  const first = await run(w, opts);
  assert.equal(first.ok, true, `set-up: ${JSON.stringify(first.problems)}`);
  fs.writeFileSync(configFile(w), JSON.stringify({ ...readConfig(w), ...change }));
  return { w, before: snapshot(w.home), mark: w.google.mark() };
}

const cardLabel = (w) => readCard(w.google.published.at(-1).messages[0]).account;

describe('setup refuses a label that the wire refuses, before it writes', { skip: SKIP }, () => {
  test('the lengths of the labels of these tests', () => {
    assert.equal(LONGEST.length, 320);
    assert.equal(BAD['321 characters'][0].length, 321);
  });

  for (const [what, [label, shown]] of Object.entries(BAD)) {
    test(`--account with ${what}`, async (t) => {
      const w = world(t);
      assertLabelRefused(w, await run(w, { account: label }), { shown, option: '--account' });
    });

    test(`--robot with ${what}`, async (t) => {
      const w = world(t);
      assertLabelRefused(w, await run(w, { robot: label }), { shown, option: '--robot' });
    });
  }

  for (const what of ['a space', 'a line break and the first line of a report']) {
    const [label, shown] = BAD[what];

    test(`an account that gcloud names, with ${what}`, async (t) => {
      const w = world(t);
      w.setGcloud({ account: label });
      assertLabelRefused(w, await run(w), { shown, option: '--account' });
    });

    test(`an account from an older config.json, with ${what}`, async (t) => {
      const { w, before, mark } = await olderSetup(t, { account: label });
      assertLabelRefused(w, await run(w), { shown, option: '--account', before, mark });
    });

    test(`a robot from an older config.json, with ${what}`, async (t) => {
      const { w, before, mark } = await olderSetup(t, { robot: label }, { robot: ROBOT });
      assertLabelRefused(w, await run(w), { shown, option: '--robot', before, mark });
    });
  }

  test('with a wrong account and a wrong robot the problem is about the robot, which is the label', async (t) => {
    const w = world(t);
    const r = await run(w, { account: 'ann lee@example.com', robot: 'my robot@example.com' });
    assertLabelRefused(w, r, { shown: 'my robot@example.com', option: '--robot' });
  });

  // The messages about a failed login name the account and the robot too.
  for (const [what, gcloud, opts] of [
    ['account', { helper: 'fail' }, { account: 'x@example.com\nrest' }],
    ['robot', { impersonate: 'fail' }, { robot: 'x@example.com\nrest' }],
  ]) {
    test(`a wrong ${what} that gcloud refuses too: no problem prints its line break`, async (t) => {
      const w = world(t);
      w.setGcloud(gcloud);
      const r = await run(w, opts);
      assert.equal(r.ok, false);
      assert.ok(r.problems.some((p) => p.includes('principal://') && p.includes(`--${what}`)), JSON.stringify(r.problems));
      for (const p of r.problems) assert.doesNotMatch(p, CONTROL, JSON.stringify(p));
      assert.deepEqual(snapshot(w.home), {});
    });
  }
});

describe('setup with a label that passes', { skip: SKIP }, () => {
  for (const [what, label] of Object.entries(GOOD)) {
    test(`--account with ${what} is set up, and its card carries it`, async (t) => {
      const w = world(t);
      const r = await run(w, { account: label });
      assert.equal(r.ok, true, JSON.stringify(r.problems));
      assert.equal(cardLabel(w), label);
    });
  }

  test('an account that is no label is fine with a good robot: the card carries the robot', async (t) => {
    const w = world(t);
    const r = await run(w, { account: 'ann lee@example.com', robot: ROBOT });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(cardLabel(w), ROBOT);
  });

  test('a good option takes the place of a wrong value in an older config.json', async (t) => {
    const a = await olderSetup(t, { account: 'ann lee@example.com' });
    const r1 = await run(a.w, { account: OTHER });
    assert.equal(r1.ok, true, JSON.stringify(r1.problems));
    assert.equal(readConfig(a.w).account, OTHER);

    const b = await olderSetup(t, { robot: 'my robot@example.com' }, { account: OWNER, robot: ROBOT });
    const r2 = await run(b.w, { robot: ROBOT });
    assert.equal(r2.ok, true, JSON.stringify(r2.problems));
    assert.equal(readConfig(b.w).robot, ROBOT);
  });
});
