// Tests that setup and doctor say it when another identity already has the
// same address. Written by another author than the code, from the requirement
// (spec identity-and-friends "An address that another identity has is said")
// and the public interface: setup(), doctor(), main().
//
// Every time is fixed and lies in the past, for two reasons: the days in the
// texts can be written out by hand, and code that reads the real clock in
// place of the given now() sees only expired cards and fails here.
//
// The cards of others are put in the store as the mailroom would put them
// there. A test that expects silence also changes one property of its fixture
// and expects the clash to be found, so that silence cannot come from a card
// that nobody could have seen.

// West of UTC, and the cards are made at 02:30 UTC: a day written in local
// time is the day before, and fails.
process.env.TZ = 'America/Los_Angeles';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setup, doctor } from '../../core/setup.js';
import { main } from '../../core/cli.js';
import { rotate } from '../../core/rotate.js';
import { getCard, makeCard, readCard, storeCard } from '../../core/directory.js';
import { openStore } from '../../core/store.js';
import { loadOrCreateIdentity } from '../../core/identity.js';
import { idText } from '../../core/friends.js';
import { SKIP, OTHER, ROBOT, DAY, HARNESS_NAMES, world, identityFromFile, snapshot, sink } from './helpers/setup-fakes.js';
import { assertNoCliOrder } from './helpers/cli-diagnostics.js';

const HOUR = 3_600_000;
const MINUTE = 60_000;
const STUDIO = 'sam/studio/codex';
const MACBOOK = 'sam/macbook/codex';
const WRITES = ['createSubscription', 'seek', 'publish', 'pull', 'acknowledge'];

// The first setup of this computer.
const FIRST = Date.UTC(2026, 4, 4, 12, 0);
// A card that only another computer can have made: after FIRST.
const RECENT = Date.UTC(2026, 4, 5, 2, 30);
const RECENT_DAY = '2026-05-05';
const RECENT_FREE = '2026-05-07 02:30 UTC';
// A card from before FIRST that is still current: it can be this computer's own old one.
const OLD = Date.UTC(2026, 3, 20, 2, 30);
const OLD_DAY = '2026-04-20';
const OLD_EXPIRES = '2026-05-20';
// When most tests look: less than 2 days after RECENT, before OLD expires.
const LOOK = Date.UTC(2026, 4, 5, 20, 0);

// ------------------------------------------------------------ helpers

const at = (time) => ({ now: () => time });
const configOf = (w, harness = 'codex') => JSON.parse(fs.readFileSync(path.join(w.dir(harness), 'config.json'), 'utf8'));

const run = (w, time, opts = {}) => setup({ harness: 'codex', ...w.deps(at(time)), ...opts });
const look = (w, time, opts = {}) => doctor({ harness: 'codex', ...w.deps(at(time)), ...opts });

// A world where this computer was set up at FIRST.
async function setUp(t, { machine = 'studio', ...opts } = {}) {
  const w = world(t);
  const r = await run(w, FIRST, { person: 'sam', machine, ...opts });
  assert.equal(r.ok, true, `fixture: the first setup works: ${JSON.stringify(r.problems)}`);
  return w;
}

function withStore(w, fn, harness = 'codex') {
  const store = openStore(path.join(w.dir(harness), 'store.db'));
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

// Another identity. Its id is the byte repeated, so a test can choose which of
// two cards comes first in the store.
function other(w, byte = 0x5a) {
  const made = loadOrCreateIdentity(path.join(w.s.dir, `other-${byte}`));
  return { ...made, id: Buffer.alloc(16, byte) };
}

// Puts a card of another identity in the store, as the mailroom does.
function putCard(w, { byte = 0x5a, address = STUDIO, created = RECENT, lifetimeMs, harness = 'codex' } = {}) {
  const { card } = makeCard({
    identity: other(w, byte),
    address,
    account: OTHER,
    now: created,
    ...(lifetimeMs === undefined ? {} : { lifetimeMs }),
  });
  assert.equal(withStore(w, (store) => storeCard(store, card), harness).outcome, 'stored', 'fixture: the card is stored');
  return card;
}

const sameAddress = (d, harness = 'codex') =>
  d.harnesses.find((h) => h.harness === harness).checks.filter((c) => c.name === 'same-address');

function assertNoClash(d, what, harness = 'codex') {
  assert.deepEqual(sameAddress(d, harness), [], `${what}: doctor says nothing about the address`);
}

function assertPieces(text, { address = STUDIO, day }) {
  assert.equal(typeof text, 'string');
  for (const piece of [address, day, 'can reach the other', '--machine']) {
    assert.ok(text.includes(piece), `the text holds "${piece}": ${text}`);
  }
  assert.match(text, /\bask\s+(?:your|their|an?)\s+agent\b/i, `tells the user to ask their agent: ${text}`);
  assert.match(text, /\b(?:another name|different name|new name|rename)\b/i, `says to give this computer another name: ${text}`);
  assertNoCliOrder(text, 'same-address clash');
  assertPrivate(text);
}

function assertRefusedOptionsAdvice(text, givenValues = []) {
  assert.match(
    text,
    /\b(?:none of|no)\b[^.\n]*\b(?:options?|settings?)\b[^.\n]*\bsaved\b|\bnothing\b[^.\n]*\bsaved\b|\bnot saved\b/i,
    `refusal must state that none of the refused run's options were saved: ${text}`,
  );
  assert.match(
    text,
    /\b(?:repeat|keep|include|pass)\b[^.\n]*\b(?:options?|flags?|settings?)\b|\bchanging only\b[^.\n]*--machine|\bsame options\b/i,
    `refusal must state that retrying with another --machine repeats the refused run's original options: ${text}`,
  );
  for (const value of givenValues) {
    assert.ok(text.includes(value), `refusal must preserve explicit option value "${value}": ${text}`);
  }
  assertNoCliOrder(text, 'same-address refusal');
}

// The text names no account and no identity of the other side.
function assertPrivate(text, bytes = [0x5a]) {
  assert.ok(!text.includes(OTHER), `the account of the other card is not told: ${text}`);
  for (const byte of bytes) {
    const id = Buffer.alloc(16, byte);
    const low = text.toLowerCase();
    assert.ok(!low.includes(idText(id)) && !low.includes(id.toString('hex')), `the id of the other card is not told: ${text}`);
  }
}

// In use by another computer: there is something to do.
function assertInUse(text, { day = RECENT_DAY, ...rest } = {}) {
  assertPieces(text, { day, ...rest });
  assert.ok(!text.includes('nothing to do'), `an address in use needs a step: ${text}`);
  // On a refusal this computer did not get the address.
  assert.doesNotMatch(text, /\btoo\b/, 'the text does not say that this computer uses the address as well');
}

// It can be the old card of this same computer.
function assertUnclear(text, { day = OLD_DAY, expires = OLD_EXPIRES, ...rest } = {}) {
  assertPieces(text, { day, ...rest });
  for (const piece of ['~/.heyfleet', 'nothing to do', expires]) assert.ok(text.includes(piece), `the text holds "${piece}": ${text}`);
}

function assertProblem(d, expected) {
  const found = sameAddress(d);
  assert.equal(found.length, 1, `doctor has one same-address check: ${JSON.stringify(d.harnesses[0].checks)}`);
  assert.equal(found[0].ok, false, `it is a problem: ${found[0].text}`);
  assertInUse(found[0].text, expected);
  assert.equal(d.ok, false);
  assert.equal(d.problems.length, 1, `and the only one: ${JSON.stringify(d.problems)}`);
  assert.ok(d.problems[0].includes(found[0].text));
}

function assertHint(d, expected) {
  const found = sameAddress(d);
  assert.equal(found.length, 1, `doctor has one same-address check: ${JSON.stringify(d.harnesses[0].checks)}`);
  assert.equal(found[0].ok, true, `it is no problem: ${found[0].text}`);
  assertUnclear(found[0].text, expected);
  assert.equal(d.ok, true, JSON.stringify(d.problems));
  assert.deepEqual(d.problems, []);
}

// The files of the home folder. A read-only open of the store can leave
// SQLite's side files, so they are left out; a write that is still in the
// side file and not yet in store.db is looked for apart.
function homeState(w) {
  for (const harness of HARNESS_NAMES) {
    const wal = path.join(w.dir(harness), 'store.db-wal');
    if (fs.existsSync(wal)) assert.equal(fs.statSync(wal).size, 0, 'nothing waits to be written into store.db');
  }
  return snapshot(w.home, { skipSqliteSidecars: true });
}

const writesSince = (w, mark) => w.google.since(mark).filter((c) => WRITES.includes(c.op)).map((c) => `${c.op} ${c.name}`);
const publishedAddresses = (w) => w.google.published.flatMap((p) => p.messages.map((m) => readCard(m).address));
const aboutClash = (texts) => texts.filter((text) => text.includes('can reach the other'));

// A tell() that keeps each text with what was written and published by then.
// The caller compares afterwards: an assertion thrown in here could be caught
// by setup and reported as a problem of its own.
function recorder(w) {
  const mark = w.google.mark();
  const told = [];
  const tell = (text) => {
    told.push({ text, home: homeState(w), machine: configOf(w).machine, writes: writesSince(w, mark) });
  };
  return { told, tell };
}

// Setup refused to take the address and left everything as it was.
async function assertRefuses(w, time, { free = RECENT_FREE, opts = {}, ...expected } = {}) {
  const before = homeState(w);
  const mark = w.google.mark();
  const told = [];
  const r = await run(w, time, { machine: 'studio', ...opts, tell: (text) => told.push(text) });
  assert.equal(r.ok, false, 'setup refuses an address in use');
  assert.equal(r.problems.length, 1, JSON.stringify(r.problems));
  assertInUse(r.problems[0], expected);
  assert.ok(r.problems[0].includes(free), `the text says from when the name is free (${free}): ${r.problems[0]}`);
  assertRefusedOptionsAdvice(r.problems[0]);
  assert.deepEqual(r.changes, []);
  assert.deepEqual(told, [], 'a refusal is a problem and not a note');
  assert.deepEqual(homeState(w), before, 'no file is written');
  assert.deepEqual(writesSince(w, mark), [], 'nothing is created, sought back or published');
  return r;
}

async function cli(w, time, argv, extra = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { stdout, stderr, ...w.deps(at(time)), ...extra });
  return { code, out: stdout.text, err: stderr.text, outLines: stdout.lines, errLines: stderr.lines };
}

// A store from before heyfleet recorded when the directory was first sought back.
function dropState(w) {
  const db = new DatabaseSync(path.join(w.dir('codex'), 'store.db'));
  try {
    db.exec('DROP TABLE state');
  } finally {
    db.close();
  }
}

// The row of the own card is there, but its card cannot be read.
function damageOwnCard(w) {
  const { id } = identityFromFile(w.dir('codex'));
  const { changes } = withStore(w, (store) => store.db.prepare('UPDATE cards SET data = ? WHERE id = ?').run(Buffer.from('not a card'), id));
  assert.equal(Number(changes), 1, 'fixture: the own card is in the store');
}

const lastLine = (text) => text.trimEnd().split('\n').at(-1);

// ------------------------------------------------------------ doctor

describe('doctor: another identity has the address', { skip: SKIP }, () => {
  test('made after the first setup and less than 2 days ago: a problem that says what to do', async (t) => {
    const w = await setUp(t);
    assertNoClash(await look(w, LOOK), 'before the other card is there');
    putCard(w);
    assertProblem(await look(w, LOOK));
  });

  test('main doctor: the problem is on its own line, and the exit code is 1', async (t) => {
    const w = await setUp(t);
    putCard(w);
    const r = await cli(w, LOOK, ['doctor', '--harness', 'codex']);
    const lines = r.outLines.filter((l) => l.startsWith('  same-address: '));
    assert.equal(lines.length, 1, r.out);
    assertInUse(lines[0]);
    assert.equal(lastLine(r.out), '1 problem');
    assert.equal(r.code, 1);
  });

  test('older than the first setup: a hint, and doctor is ok', async (t) => {
    const w = await setUp(t);
    putCard(w, { created: OLD });
    assertHint(await look(w, LOOK));
  });

  test('main doctor: with the hint the last line is ok, and the exit code is 0', async (t) => {
    const w = await setUp(t);
    putCard(w, { created: OLD });
    const r = await cli(w, LOOK, ['doctor', '--harness', 'codex']);
    const lines = r.outLines.filter((l) => l.startsWith('  same-address: '));
    assert.equal(lines.length, 1, r.out);
    assertUnclear(lines[0]);
    assert.equal(lastLine(r.out), 'ok');
    assert.equal(r.code, 0);
  });

  test('this computer set up again after ~/.heyfleet was deleted: its own old card is a hint, for doctor and for setup', async (t) => {
    const w = await setUp(t);
    const [oldMessage] = w.google.published[0].messages;
    fs.rmSync(path.join(w.home, '.heyfleet'), { recursive: true });
    const again = FIRST + 3 * DAY;
    assert.equal((await run(w, again, { person: 'sam', machine: 'studio' })).ok, true);
    withStore(w, (store) => storeCard(store, readCard(oldMessage)));

    const expected = { day: '2026-05-04', expires: '2026-06-03' };
    assertHint(await look(w, again + HOUR), expected);
    const told = [];
    const r = await run(w, again + HOUR, { tell: (text) => told.push(text) });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(told.length, 1);
    assertUnclear(told[0], expected);
  });

  test('the 2 days end exactly 2 days after the card was made', async (t) => {
    const w = await setUp(t);
    putCard(w);
    assertProblem(await look(w, RECENT + 2 * DAY - 1));
    const expected = { day: RECENT_DAY, expires: '2026-06-04' };
    assertHint(await look(w, RECENT + 2 * DAY), expected);
    assertHint(await look(w, RECENT + 5 * DAY), expected);
  });

  test('only a card made after the moment of the first setup is in use', async (t) => {
    for (const [label, created, inUse] of [
      ['1 ms before', FIRST - 1, false],
      ['the same ms', FIRST, false],
      ['1 ms after', FIRST + 1, true],
    ]) {
      await t.test(label, async (st) => {
        const w = await setUp(st);
        putCard(w, { created });
        const d = await look(w, FIRST + HOUR);
        if (inUse) assertProblem(d, { day: '2026-05-04' });
        else assertHint(d, { day: '2026-05-04', expires: '2026-06-03' });
      });
    }
  });

  test('a later setup that makes the own card new does not move the moment of the first setup', async (t) => {
    const w = await setUp(t);
    const later = FIRST + 25 * HOUR; // the own card is made new after a day
    const r = await run(w, later);
    assert.equal(r.card, 'published', 'fixture: the own card is now younger than the other one');
    putCard(w);
    assertProblem(await look(w, later + HOUR));
  });

  test('a directory topic with another name changes nothing', async (t) => {
    const w = await setUp(t, { directoryTopic: 'team-directory' });
    putCard(w);
    assertProblem(await look(w, LOOK));
  });

  test('each app is looked up in its own store, and the command names that app', async (t) => {
    const w = await setUp(t);
    assert.equal((await run(w, FIRST, { harness: 'claude-code', person: 'sam', machine: 'studio' })).ok, true);
    putCard(w, { harness: 'claude-code', address: 'sam/studio/claude-code' });
    const d = await doctor(w.deps(at(LOOK)));
    assertNoClash(d, 'codex');
    const found = sameAddress(d, 'claude-code');
    assert.equal(found.length, 1);
    assert.equal(found[0].ok, false);
    assertInUse(found[0].text, { address: 'sam/studio/claude-code' });
  });

  // Without the record nobody can say whether the card is from before the first
  // setup, also when it is young.
  test('an older store without the state table: a hint, whatever the age of the card', async (t) => {
    for (const [label, created, expected] of [
      ['an old card', OLD, {}],
      ['a young card', RECENT, { day: RECENT_DAY, expires: '2026-06-04' }],
    ]) {
      await t.test(label, async (st) => {
        const w = await setUp(st);
        putCard(w, { created });
        dropState(w);
        const found = sameAddress(await look(w, LOOK));
        assert.equal(found.length, 1, 'doctor is not silent about the other card');
        assert.equal(found[0].ok, true, found[0].text);
        assertUnclear(found[0].text, expected);
      });
    }
  });

  test('doctor writes nothing, pulls nothing and only reads its subscriptions', async (t) => {
    for (const [label, created, ok] of [
      ['in use', RECENT, false],
      ['unclear', OLD, true],
    ]) {
      await t.test(label, async (st) => {
        const w = await setUp(st);
        putCard(w, { created });
        const before = homeState(w);
        const mark = w.google.mark();
        const d = await look(w, LOOK);
        assert.deepEqual(homeState(w), before, 'the home folder is unchanged');
        assert.deepEqual([...new Set(w.google.since(mark).map((c) => c.op))], ['getSubscription']);
        assert.deepEqual(sameAddress(d).map((c) => c.ok), [ok], 'and it did find the other card');
      });
    }
  });
});

// ------------------------------------------------------------ several cards

describe('several cards of others with the address', { skip: SKIP }, () => {
  test('one in use decides over old ones, wherever it stands in the store', async (t) => {
    for (const [label, order] of [
      ['in use first', [[0x01, RECENT], [0x80, OLD], [0xfe, OLD + DAY]]],
      ['in use in the middle', [[0x01, OLD], [0x80, RECENT], [0xfe, OLD + DAY]]],
      ['in use last', [[0x01, OLD], [0x80, OLD + DAY], [0xfe, RECENT]]],
    ]) {
      await t.test(label, async (st) => {
        const w = await setUp(st, { machine: 'macbook' });
        for (const [byte, created] of order) putCard(w, { byte, created });
        const r = await assertRefuses(w, LOOK);
        assertPrivate(r.problems[0], [0x01, 0x80, 0xfe]);

        const own = await setUp(st);
        for (const [byte, created] of order) putCard(own, { byte, created });
        const d = await look(own, LOOK);
        assertProblem(d);
        assertPrivate(d.problems[0], [0x01, 0x80, 0xfe]);
      });
    }
  });

  test('two in use: the name is free when the younger card is 2 days old', async (t) => {
    const younger = RECENT + 10 * HOUR;
    for (const [label, order] of [
      ['younger first', [[0x01, younger], [0xfe, RECENT]]],
      ['younger last', [[0x01, RECENT], [0xfe, younger]]],
    ]) {
      await t.test(label, async (st) => {
        const w = await setUp(st, { machine: 'macbook' });
        for (const [byte, created] of order) putCard(w, { byte, created });
        await assertRefuses(w, LOOK, { free: '2026-05-07 12:30 UTC' });
      });
    }
  });

  test('an expired card next to a current one: the current one is told', async (t) => {
    const w = await setUp(t);
    putCard(w, { byte: 0x01, created: RECENT, lifetimeMs: HOUR });
    putCard(w, { byte: 0x80, created: OLD });
    putCard(w, { byte: 0xfe, created: RECENT, lifetimeMs: HOUR });
    assertHint(await look(w, LOOK));
  });
});

// ------------------------------------------------------------ no clash

describe('no clash: doctor and setup say nothing', { skip: SKIP }, () => {
  // Setup takes the address without a word about another identity.
  async function assertSilentSetup(w, time, opts = {}) {
    const told = [];
    const r = await run(w, time, { machine: 'studio', ...opts, tell: (text) => told.push(text) });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.deepEqual(told, []);
    assert.deepEqual(aboutClash(r.notes), []);
    return r;
  }

  test('an expired card, also in the ms in which it expires', async (t) => {
    const w = await setUp(t);
    const card = putCard(w, { lifetimeMs: 6 * HOUR });
    assertNoClash(await look(w, card.expires + HOUR), 'expired an hour ago');
    assertNoClash(await look(w, card.expires), 'expires now');
    assertProblem(await look(w, card.expires - 1));
  });

  test('setup takes an address whose only other card has expired', async (t) => {
    const w = await setUp(t, { machine: 'macbook' });
    const card = putCard(w, { lifetimeMs: 6 * HOUR });
    await assertRefuses(w, card.expires - 1);
    await assertSilentSetup(w, card.expires);
    assert.equal(publishedAddresses(w).at(-1), STUDIO);
  });

  test('the own card', async (t) => {
    const w = await setUp(t);
    const { id } = identityFromFile(w.dir('codex'));
    const own = withStore(w, (store) => getCard(store, { id }, { now: LOOK }));
    assert.equal(own.address, STUDIO, 'fixture: the store holds the own card with this address');
    assert.equal(own.stale, false);
    assertNoClash(await look(w, LOOK), 'own card');
    await assertSilentSetup(w, LOOK);
    putCard(w); // the same address and a current card, of another identity
    assertProblem(await look(w, LOOK));
  });

  test('the own card after rotate', async (t) => {
    const w = await setUp(t);
    const r = await rotate({ harness: 'codex', ...w.deps(at(RECENT)) });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(withStore(w, (store) => getCard(store, { id: r.id }, { now: LOOK })).code, r.code, 'fixture: the new card is in the store');
    assertNoClash(await look(w, LOOK), 'after rotate');
    await assertSilentSetup(w, LOOK);
    putCard(w);
    assertProblem(await look(w, LOOK));
  });

  // The store still holds the card with the old keys, under the same id: a
  // comparison of keys or friend codes would take it for another identity.
  test('the own card with the old keys, when rotate could not publish the new one', async (t) => {
    const w = await setUp(t);
    w.google.fail('publish');
    const r = await rotate({ harness: 'codex', ...w.deps(at(RECENT)) });
    w.google.clearFailures();
    assert.equal(r.rotated, true, JSON.stringify(r.problems));
    assert.equal(
      withStore(w, (store) => getCard(store, { id: r.id }, { now: LOOK })).code,
      r.previousCode,
      'fixture: the store holds the card with the old keys',
    );
    assertNoClash(await look(w, LOOK), 'old keys in the store');
    await assertSilentSetup(w, LOOK);
    putCard(w);
    assertProblem(await look(w, LOOK));
  });

  test('the cards of the other four apps of this machine', async (t) => {
    const w = await setUp(t);
    const others = HARNESS_NAMES.filter((h) => h !== 'codex');
    assert.equal(others.length, 4);
    others.forEach((h, i) => putCard(w, { byte: 0x10 + i, address: `sam/studio/${h}` }));
    assertNoClash(await look(w, LOOK), 'other apps');
    await assertSilentSetup(w, LOOK);
    putCard(w, { byte: 0x20, address: STUDIO });
    assertProblem(await look(w, LOOK));
  });

  test('another machine name and another person', async (t) => {
    const w = await setUp(t);
    putCard(w, { byte: 0x10, address: MACBOOK });
    putCard(w, { byte: 0x11, address: 'owner/studio/codex' });
    assertNoClash(await look(w, LOOK), 'other names');
    await assertSilentSetup(w, LOOK);
    await assertRefuses(w, LOOK, { address: MACBOOK, opts: { machine: 'macbook' } });
  });

  test('the first setup, whose store is empty, says nothing', async (t) => {
    const w = world(t);
    const told = [];
    const r = await run(w, FIRST, { person: 'sam', machine: 'studio', tell: (text) => told.push(text) });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.deepEqual(told, []);
    assert.deepEqual(r.notes, []);
    assert.equal(w.google.ops(w.google.calls, 'pull').length, 0, 'setup does not read the directory');

    // The same first setup on a store that was kept without its identity: the
    // card is found. When this identity first sought the directory back is not
    // recorded yet, so the case is unclear although the card is young.
    const kept = world(t);
    fs.mkdirSync(kept.dir('codex'), { recursive: true });
    putCard(kept, { created: FIRST - HOUR });
    const heard = [];
    const k = await run(kept, FIRST, { person: 'sam', machine: 'studio', tell: (text) => heard.push(text) });
    assert.equal(k.ok, true, JSON.stringify(k.problems));
    assert.equal(heard.length, 1);
    assertUnclear(heard[0], { day: '2026-05-04', expires: '2026-06-03' });
  });
});

// ------------------------------------------------------------ setup

describe('setup takes an address that another identity has', { skip: SKIP }, () => {
  test('in use: it refuses, writes and publishes nothing, and another free name still works', async (t) => {
    const w = await setUp(t, { machine: 'macbook' });
    putCard(w);
    await assertRefuses(w, LOOK);
    assert.equal(configOf(w).machine, 'macbook');

    const told = [];
    const r = await run(w, LOOK + MINUTE, { machine: 'studio-2', tell: (text) => told.push(text) });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.deepEqual(told, []);
    assert.deepEqual(publishedAddresses(w), [MACBOOK, 'sam/studio-2/codex']);
    assert.equal(configOf(w).machine, 'studio-2');
  });

  test('in use, without tell: the refusal is the same', async (t) => {
    const w = await setUp(t, { machine: 'macbook' });
    putCard(w);
    await assertRefuses(w, LOOK, { opts: { tell: undefined } });
    const r = await run(w, LOOK, { machine: 'studio' });
    assert.equal(r.ok, false);
    assert.deepEqual(aboutClash(r.notes ?? []), [], 'the text is told once, as the problem');
  });

  test('in use, with --project: names the selected project and states refused options were not saved, without ordering heyfleet setup', async (t) => {
    const w = await setUp(t, { machine: 'macbook' });
    putCard(w);
    const r = await assertRefuses(w, LOOK, {
      opts: { project: 'example-project' },
    });
    assertRefusedOptionsAdvice(r.problems[0], ['example-project']);
  });

  test('the refusal ends 2 days after the other card was made', async (t) => {
    const w = await setUp(t, { machine: 'macbook' });
    putCard(w);
    await assertRefuses(w, RECENT + 2 * DAY - 1);
    const told = [];
    const r = await run(w, RECENT + 2 * DAY, { machine: 'studio', tell: (text) => told.push(text) });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(told.length, 1, 'the other card is still current, so it is told');
    assertUnclear(told[0], { day: RECENT_DAY, expires: '2026-06-04' });
    assert.equal(publishedAddresses(w).at(-1), STUDIO);
  });

  // The text shows minutes only. A time cut down to the minute would be too
  // early: setup would still refuse at the time that it printed itself.
  test('a card made within a minute: the printed time is the next whole minute, and setup then goes on', async (t) => {
    const w = await setUp(t, { machine: 'macbook' });
    putCard(w, { created: RECENT + 45_000 });
    await assertRefuses(w, LOOK, { free: '2026-05-07 02:31 UTC' });
    const r = await run(w, Date.UTC(2026, 4, 7, 2, 31), { machine: 'studio' });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(publishedAddresses(w).at(-1), STUDIO);
  });

  test('unclear: it tells once, before anything is written or published, and then goes on', async (t) => {
    const w = await setUp(t, { machine: 'macbook' });
    putCard(w, { created: OLD });
    const before = homeState(w);
    const { told, tell } = recorder(w);
    const r = await run(w, LOOK, { machine: 'studio', tell });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(told.length, 1, 'told exactly once');
    assertUnclear(told[0].text);
    assert.equal(told[0].machine, 'macbook', 'config.json still has the old name at that moment');
    assert.deepEqual(told[0].home, before, 'no file is written before it is told');
    assert.deepEqual(told[0].writes, [], 'nothing is created or published before it is told');
    assert.deepEqual(aboutClash(r.notes), [], 'what was told is not a note as well');

    assert.equal(r.address, STUDIO);
    assert.equal(configOf(w).machine, 'studio');
    assert.deepEqual(publishedAddresses(w), [MACBOOK, STUDIO]);
  });

  test('unclear, without tell: the text is in the notes', async (t) => {
    const w = await setUp(t, { machine: 'macbook' });
    putCard(w, { created: OLD });
    const r = await run(w, LOOK, { machine: 'studio' });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    const notes = aboutClash(r.notes);
    assert.equal(notes.length, 1, JSON.stringify(r.notes));
    assertUnclear(notes[0]);
  });

  test('unclear, but setup stops for another reason: it does not go on, so it tells nothing', async (t) => {
    const w = await setUp(t, { machine: 'macbook' });
    putCard(w, { created: OLD });
    const told = [];
    const tell = (text) => told.push(text);
    w.google.missingTopic('messages');
    assert.equal((await run(w, LOOK, { machine: 'studio', tell })).ok, false);
    assert.deepEqual(told, []);
    w.google.addTopic('messages');
    assert.equal((await run(w, LOOK, { machine: 'studio', tell })).ok, true);
    assert.equal(told.length, 1);
  });

  test('the own card already has the address: setup says it and succeeds, also without config.json', async (t) => {
    for (const [label, prepare] of [
      ['config.json is there', () => {}],
      ['config.json was deleted', (w) => fs.rmSync(path.join(w.dir('codex'), 'config.json'))],
    ]) {
      await t.test(label, async (st) => {
        const w = await setUp(st);
        putCard(w);
        prepare(w);
        const told = [];
        const r = await run(w, LOOK, { person: 'sam', machine: 'studio', tell: (text) => told.push(text) });
        assert.equal(r.ok, true, JSON.stringify(r.problems));
        assert.equal(r.address, STUDIO);
        assert.equal(told.length, 1);
        assertInUse(told[0]);
        assert.deepEqual(aboutClash(r.notes), []);
        assert.equal(configOf(w).machine, 'studio');
      });
    }
  });

  test('an address that this identity gave up is taken anew: in use, it is refused', async (t) => {
    const w = await setUp(t);
    assert.equal((await run(w, FIRST + HOUR, { machine: 'macbook' })).ok, true);
    putCard(w);
    await assertRefuses(w, LOOK);
  });

  test('an older store without the state table: it tells the unclear case and goes on', async (t) => {
    for (const [label, created, expected] of [
      ['an old card', OLD, {}],
      ['a young card', RECENT, { day: RECENT_DAY, expires: '2026-06-04' }],
    ]) {
      await t.test(label, async (st) => {
        const w = await setUp(st, { machine: 'macbook' });
        putCard(w, { created });
        dropState(w);
        const told = [];
        const r = await run(w, LOOK, { machine: 'studio', tell: (text) => told.push(text) });
        assert.equal(r.ok, true, JSON.stringify(r.problems));
        assert.equal(told.length, 1, 'setup is not silent about the other card');
        assertUnclear(told[0], expected);
        assert.equal(publishedAddresses(w).at(-1), STUDIO);
      });
    }
  });

  // A mailroom that was killed leaves committed rows in store.db-wal. The last
  // one to close a store that it opened for writing moves them into store.db
  // and deletes the side file, and that is a write.
  test('a refusal leaves store.db and its side file as a killed mailroom left them', async (t) => {
    const w = await setUp(t, { machine: 'macbook' });
    const file = path.join(w.dir('codex'), 'store.db');
    const wal = `${file}-wal`;
    const { card } = makeCard({ identity: other(w), address: STUDIO, account: OTHER, now: RECENT });
    const kept = withStore(w, (store) => {
      store.db.exec('PRAGMA wal_autocheckpoint = 0');
      storeCard(store, card);
      return { db: fs.readFileSync(file), wal: fs.readFileSync(wal) };
    });
    fs.writeFileSync(file, kept.db);
    const alone = path.join(w.s.dir, 'store-without-wal.db');
    fs.writeFileSync(alone, kept.db);
    fs.writeFileSync(wal, kept.wal);
    const bare = openStore(alone);
    try {
      assert.equal(getCard(bare, { id: card.id }), null, 'fixture: the card is in the side file only');
    } finally {
      bare.close();
    }

    const before = snapshot(w.home, { skipSqliteSidecars: true });
    const mark = w.google.mark();
    const r = await run(w, LOOK, { machine: 'studio' });
    assert.equal(r.ok, false, 'the card in the side file was read');
    assert.equal(r.problems.length, 1, JSON.stringify(r.problems));
    assert.ok(r.problems[0].includes(RECENT_FREE), r.problems[0]);
    assert.ok(fs.readFileSync(file).equals(kept.db), 'store.db is unchanged');
    assert.ok(fs.existsSync(wal), 'store.db-wal is still there');
    assert.ok(fs.readFileSync(wal).equals(kept.wal), 'store.db-wal is unchanged');
    assert.deepEqual(snapshot(w.home, { skipSqliteSidecars: true }), before, 'no other file is written');
    assert.deepEqual(writesSince(w, mark), []);
  });

  test('the row of the own card is damaged, and the address is new and in use: it is refused in the checks', async (t) => {
    const w = await setUp(t, { machine: 'macbook' });
    putCard(w);
    damageOwnCard(w);
    await assertRefuses(w, LOOK);
    assert.equal(configOf(w).machine, 'macbook');
    assert.deepEqual(publishedAddresses(w), [MACBOOK]);
  });

  // The record of the last published card still says that the address was its
  // own. Setup may stop later over the damaged row; that is another matter.
  test('the row of the own card is damaged, and the address is the one it had: it is told and not refused', async (t) => {
    const w = await setUp(t);
    putCard(w);
    damageOwnCard(w);
    const told = [];
    const r = await run(w, LOOK, { machine: 'studio', tell: (text) => told.push(text) });
    assert.deepEqual(aboutClash(r.problems), []);
    assert.equal(told.length, 1, `setup tells it: ${JSON.stringify(r.problems)}`);
    assertInUse(told[0]);
  });

  // The second one looked for an identity before the first one had made it.
  test('two first setups at the same time: the card of the one is not another identity to the other', async (t) => {
    // Runs setup, held at its first question for a topic while meanwhile() runs.
    async function heldSetup(w, meanwhile, opts) {
      let arrive;
      let release;
      const arrived = new Promise((resolve) => { arrive = resolve; });
      const released = new Promise((resolve) => { release = resolve; });
      const makePubSub = (args) => {
        const inner = w.google.makePubSub(args);
        return {
          ...inner,
          async getTopic(name) {
            arrive('held');
            await released;
            return inner.getTopic(name);
          },
        };
      };
      const running = run(w, FIRST + MINUTE, { person: 'sam', machine: 'studio', makePubSub, ...opts });
      try {
        assert.equal(await Promise.race([arrived, running.then(() => 'ended')]), 'held', 'fixture: the second setup waits in its checks');
        await meanwhile();
      } finally {
        release();
      }
      return running;
    }

    for (const [label, withOther] of [
      ['only the two', false],
      ['and a card of another identity', true],
    ]) {
      await t.test(label, async (st) => {
        const w = world(st);
        const told = [];
        let first;
        const second = await heldSetup(
          w,
          async () => {
            first = await run(w, FIRST, { person: 'sam', machine: 'studio' });
            assert.equal(first.ok, true, `fixture: the first setup works: ${JSON.stringify(first.problems)}`);
            if (withOther) putCard(w, { created: OLD });
          },
          { tell: (text) => told.push(text) },
        );
        assert.equal(second.ok, true, JSON.stringify(second.problems));
        assert.equal(second.id, first.id);
        assert.deepEqual(aboutClash(second.notes), []);
        if (withOther) {
          assert.equal(told.length, 1);
          assertUnclear(told[0]);
        } else assert.deepEqual(told, []);
      });
    }
  });
});

// ------------------------------------------------------------ main setup

describe('main setup', { skip: SKIP }, () => {
  test('unclear: the note is on stdout once, before the result and before anything is written', async (t) => {
    const w = await setUp(t, { machine: 'macbook' });
    putCard(w, { created: OLD });
    const { told, tell } = recorder(w);
    const before = homeState(w);
    const stdout = sink();
    const spy = {
      write(chunk) {
        if (String(chunk).includes('can reach the other')) tell(String(chunk));
        return stdout.write(chunk);
      },
    };
    const r = await cli(w, LOOK, ['setup', '--harness', 'codex', '--machine', 'studio'], { stdout: spy });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    const lines = stdout.lines;
    const notes = lines.filter((l) => l.includes('can reach the other'));
    assert.equal(notes.length, 1, stdout.text);
    assert.ok(notes[0].startsWith('note: '), notes[0]);
    assertUnclear(notes[0]);
    const result = lines.indexOf('heyfleet setup: codex');
    assert.ok(result >= 0, stdout.text);
    assert.ok(lines.indexOf(notes[0]) < result, 'the note comes before the result');
    assert.equal(told.length, 1);
    assert.deepEqual(told[0].home, before, 'no file is written before the note is out');
    assert.deepEqual(told[0].writes, [], 'nothing is published before the note is out');
    assert.deepEqual(publishedAddresses(w), [MACBOOK, STUDIO]);
  });

  test('unclear, and the publish fails: the note is not said a second time', async (t) => {
    const w = await setUp(t, { machine: 'macbook' });
    putCard(w, { created: OLD });
    w.google.fail('publish');
    const r = await cli(w, LOOK, ['setup', '--harness', 'codex', '--machine', 'studio']);
    assert.equal(r.code, 1);
    assert.equal(aboutClash(r.outLines).length, 1, r.out);
    assert.deepEqual(aboutClash(r.errLines), []);
  });

  test('in use: the refusal is a problem on stderr, and the exit code is 1', async (t) => {
    const w = await setUp(t, { machine: 'macbook' });
    putCard(w);
    const before = homeState(w);
    const mark = w.google.mark();
    const r = await cli(w, LOOK, ['setup', '--harness', 'codex', '--machine', 'studio']);
    assert.equal(r.code, 1, r.out);
    assert.equal(r.out, '');
    const problems = r.errLines.filter((l) => l.startsWith('problem: '));
    assert.equal(problems.length, 1, r.err);
    assertInUse(problems[0]);
    assert.ok(problems[0].includes(RECENT_FREE), problems[0]);
    assert.equal(aboutClash(r.errLines).length, 1, 'said once');
    assert.deepEqual(homeState(w), before);
    assert.deepEqual(writesSince(w, mark), []);
  });

  // A refused run saved none of its options, so the refusal says so plainly
  // and preserves every explicitly given option without ordering heyfleet setup.
  test('in use: states none of the refused run options were saved, names every explicitly given option without ordering heyfleet setup, and retrying with another --machine works', async (t) => {
    const all = {
      person: 'owner',
      account: 'second@example.com',
      robot: ROBOT,
      fallback: 'ops',
      project: 'example-project-2',
      'messages-topic': 'custom-msg',
      'directory-topic': 'custom-dir',
    };
    const cases = [['all of them', all], ...Object.entries(all).map(([name, value]) => [`--${name} alone`, { [name]: value }])];
    const configKey = (name) =>
      name === 'messages-topic' ? 'messagesTopic' : name === 'directory-topic' ? 'directoryTopic' : name;
    for (const [label, given] of cases) {
      await t.test(label, async (st) => {
        const initTopics = {
          ...(given['messages-topic'] ? { messagesTopic: given['messages-topic'] } : {}),
          ...(given['directory-topic'] ? { directoryTopic: given['directory-topic'] } : {}),
        };
        const w = await setUp(st, { machine: 'macbook', ...initTopics });
        putCard(w, { address: `${given.person ?? 'sam'}/studio/codex` });
        const flags = Object.entries(given).flatMap(([name, value]) => [`--${name}`, value]);
        const refused = await cli(w, LOOK, ['setup', '--harness', 'codex', '--machine', 'studio', ...flags]);
        assert.equal(refused.code, 1, refused.out);
        assert.equal(refused.out, '');

        const problemLines = refused.errLines.filter((l) => l.startsWith('problem: '));
        assert.equal(problemLines.length, 1, refused.err);
        assertInUse(problemLines[0], { address: `${given.person ?? 'sam'}/studio/codex` });
        assertRefusedOptionsAdvice(problemLines[0], Object.values(given));

        // Ensure ungiven option values are not falsely named in the refusal.
        for (const [name, value] of Object.entries(all)) {
          if (!(name in given)) {
            assert.ok(!problemLines[0].includes(value), `refusal must not mention ungiven --${name} value ${value}: ${problemLines[0]}`);
          }
        }

        // Retrying with the original options and changing only --machine succeeds and saves them all.
        const before = configOf(w);
        const r = await cli(w, LOOK + MINUTE, ['setup', '--harness', 'codex', '--machine', 'studio-2', ...flags]);
        assert.equal(r.code, 0, r.err);
        const expectedConfig = { ...before, machine: 'studio-2' };
        for (const [name, value] of Object.entries(given)) expectedConfig[configKey(name)] = value;
        assert.deepEqual(configOf(w), expectedConfig);
      });
    }
  });
});

// ------------------------------------------------------------ damaged rows

describe('a damaged card row of another identity counts as no card', { skip: SKIP }, () => {
  // The columns say current and young; only the card itself cannot be read.
  function damage(w) {
    withStore(w, (store) => {
      const insert = store.db.prepare('INSERT INTO cards (id, created, expires, data) VALUES (?, ?, ?, ?)');
      const good = makeCard({ identity: other(w, 0x31), address: STUDIO, account: OTHER, now: RECENT }).card;
      for (const [byte, data] of [
        [0x30, Buffer.from('not a card')],
        [0x31, good.data.subarray(0, good.data.length - 100)],
        [0x32, Buffer.alloc(0)],
        [0xff, null],
      ]) {
        insert.run(idText(Buffer.alloc(16, byte)), RECENT, RECENT + 30 * DAY, data);
      }
    });
  }

  test('doctor stays ok and says nothing, and still finds a card that can be read', async (t) => {
    const w = await setUp(t);
    damage(w);
    const d = await look(w, LOOK);
    assertNoClash(d, 'damaged rows');
    assert.equal(d.ok, true, JSON.stringify(d.problems));
    putCard(w);
    assertProblem(await look(w, LOOK));
  });

  test('setup goes on and says nothing, and still refuses for a card that can be read', async (t) => {
    const w = await setUp(t, { machine: 'macbook' });
    damage(w);
    const told = [];
    const r = await run(w, LOOK, { machine: 'studio', tell: (text) => told.push(text) });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.deepEqual(told, []);
    assert.deepEqual(aboutClash(r.notes), []);

    putCard(w, { address: MACBOOK });
    await assertRefuses(w, LOOK, { address: MACBOOK, opts: { machine: 'macbook' } });
  });
});
