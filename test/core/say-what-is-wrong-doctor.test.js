// Tests that each problem of setup and doctor names a step that helps.
//
// Written by another author than the code, from the requirement (spec
// harness-plugins "Each problem of setup and doctor names a step") and the
// public interface: setup() and doctor() of core/setup.js, and rotate() of
// core/rotate.js for identity.json.
//
// Where the text tells the user to delete something, a test does what it says
// and looks whether doctor is then content. The texts are matched on what the
// user needs from them (a command, a path, a warning), not word by word.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setup, doctor } from '../../core/setup.js';
import { rotate } from '../../core/rotate.js';
import { openStore } from '../../core/store.js';
import { readCard } from '../../core/directory.js';
import { setChat } from '../../core/chats.js';
import { listUnread } from '../../core/notices.js';
import { SKIP, DAY, OWNER, PROJECT, ROBOT, world, identityFromFile, assertNoSecrets } from './helpers/setup-fakes.js';
import { B, ACCOUNT_B, REPLY_TO, befriend, storeCardOf, hex, mid } from './helpers/messages.js';
import { idText } from './helpers/peers.js';
import { MISSING } from './helpers/damaged-config.js';
import { assertNoCliOrder, hasServiceToken, PLAIN_SETUP_RETRY } from './helpers/cli-diagnostics.js';
import { withoutCheckoutPath } from './helpers/checkout-path.js';

const T = { timeout: 60_000 };
const NO_ROOT = process.platform === 'win32' || process.getuid?.() === 0 ? 'needs a user whom file modes bind' : false;

const run = (w, opts = {}) => setup({ harness: 'codex', ...w.deps(), ...opts });
const look = (w, opts = {}) => doctor({ harness: 'codex', ...w.deps(), ...opts });
const check = (d, name) => d.harnesses[0].checks.find((c) => c.name === name);

async function setUp(t, opts = {}) {
  const w = world(t);
  const r = await run(w, opts);
  assert.equal(r.ok, true, `fixture: setup works: ${JSON.stringify(r.problems)}`);
  const dir = w.dir('codex');
  return { w, r, dir, identity: path.join(dir, 'identity.json'), store: path.join(dir, 'store.db'), code: identityFromFile(dir).code };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The words stand in the text, in this order.
function assertInOrder(text, words) {
  let from = 0;
  for (const word of words) {
    const found = text.slice(from).search(word);
    assert.ok(found >= 0, `holds ${word} after "${text.slice(0, from)}": ${text}`);
    from += found + 1;
  }
}

function assertDeletesNothing(text) {
  assert.doesNotMatch(withoutCheckoutPath(text), /delet|remov|\brm\b|erase/i, `tells nobody to delete anything: ${text}`);
}

function assertSetUpAgain(text, label = 'setup-again advice') {
  assert.match(text, PLAIN_SETUP_RETRY, `${label}: says to set up again in plain words: ${text}`);
  assertNoCliOrder(text, label);
}

// The folder of this app, not only a file in it.
const folderOf = (h) => new RegExp(`(${escapeRe(h.dir)}|~/\\.heyfleet/codex)(?!/?[\\w.-]*\\w)`);

// setup and doctor give the one problem that the damage makes. `name` is the
// check of doctor that must fail, where the requirement leaves no choice.
const BOTH = [
  ['doctor', async (w, name) => {
    const d = await look(w);
    assert.equal(d.ok, false);
    assert.equal(d.problems.length, 1, `one problem: ${JSON.stringify(d.problems)}`);
    if (name !== undefined) assert.equal(check(d, name)?.ok, false, `the check ${name} fails: ${JSON.stringify(d.harnesses[0].checks)}`);
    return d.problems[0];
  }],
  ['setup', async (w) => {
    const r = await run(w);
    assert.equal(r.ok, false);
    assert.equal(r.problems.length, 1, `one problem: ${JSON.stringify(r.problems)}`);
    return r.problems[0];
  }],
];

async function assertHealthy(w, what) {
  const d = await look(w);
  assert.equal(d.ok, true, `${what}: doctor is content: ${JSON.stringify(d.problems)}`);
}

// ------------------------------------------------------------ identity.json

describe('a damaged identity.json', { skip: SKIP }, () => {
  function assertIdentityAdvice(text, h) {
    assert.ok(text.includes('identity.json'), text);
    // A backup first; else quit agent apps, have the user delete the folder, and set up again (no CLI command).
    assertInOrder(text, [/backup/i, /\bquit\b/i, /\bdelet/i, PLAIN_SETUP_RETRY]);
    assertNoCliOrder(text, 'damaged identity.json');
    assert.match(text, folderOf(h), `names the folder to delete: ${text}`);
    assert.match(text, /\b(?:user|you|yourself|Finder|Trash)\b/i, `leaves deletion to the user: ${text}`);
    assert.doesNotMatch(text, /\b(?:ask|have|let)\s+(?:your|the|an?)\s+agent\s+(?:to\s+)?delete\b/i, `never has an agent delete the folder: ${text}`);
    // The folder holds the store too.
    for (const lost of [/\bfriends\b/i, /\bchat names\b/i, /\bunread notices\b/i, /\blost\b|\blose\b/i, /\bnew friend code\b/i]) {
      assert.match(text, lost, `warns of what is lost: ${text}`);
    }
    // This app its friends, and each friend this app.
    assert.match(text, /\bboth\b|\beach other\b/i, `says that it is for both sides: ${text}`);
    assert.match(text, /\badd\b[^.]*\bagain\b/i, `to add again: ${text}`);
  }

  for (const [who, problemOf] of BOTH) {
    for (const [what, spoil] of [
      ['no valid JSON', (text) => text.slice(0, -10)],
      ['no object', () => '[]\n'],
      ['a key is missing', (text) => {
        const { mldsaSeed, ...rest } = JSON.parse(text);
        return JSON.stringify(rest);
      }],
      ['a key is too short', (text) => {
        const json = JSON.parse(text);
        return JSON.stringify({ ...json, xwingSeed: json.xwingSeed.slice(2) });
      }],
    ]) {
      test(`${who}, ${what}: backup, else the folder and setup, and what is lost`, T, async (t) => {
        const h = await setUp(t);
        const { seedForms } = identityFromFile(h.dir);
        fs.writeFileSync(h.identity, spoil(fs.readFileSync(h.identity, 'utf8')));
        const text = await problemOf(h.w, 'identity');
        assertIdentityAdvice(text, h);
        assertNoSecrets(text, who, seedForms);
      });
    }

    test(`${who}: each of the two steps gives a healthy set-up, the backup with the old code, the new start with a new one`, T, async (t) => {
      const h = await setUp(t);
      const backup = fs.readFileSync(h.identity);
      fs.writeFileSync(h.identity, '{');
      assertIdentityAdvice(await problemOf(h.w, 'identity'), h);

      fs.writeFileSync(h.identity, backup);
      await assertHealthy(h.w, 'after the backup');
      assert.equal(identityFromFile(h.dir).code, h.code);

      fs.writeFileSync(h.identity, '{');
      fs.rmSync(h.dir, { recursive: true });
      const again = await run(h.w);
      assert.equal(again.ok, true, JSON.stringify(again.problems));
      await assertHealthy(h.w, 'after a new start');
      assert.notEqual(again.code, h.code, 'the new friend code of which the text warns');
    });
  }
});

// ------------------------------------------------------------ store.db

const CARD = { v: '1', k: 'card' };
const cardRow = (store, id) => store.db.prepare('SELECT * FROM cards WHERE id = ?').get(id);

// Runs fn on the store of the set-up, and closes it again.
function withStore(h, fn) {
  const store = openStore(h.store);
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

// Changes the row of the own card with `change(data, at)`, and makes sure of
// the kind of damage: reading the row gives the error `code`. The row is
// bytes signed ‖ bytes Ed25519 signature ‖ bytes ML-DSA-65 signature; `at`
// tells where three signed fields begin (docs/design.md "Signed bytes").
function damageCard(h, code, change) {
  withStore(h, (store) => {
    const row = cardRow(store, h.r.id);
    assert.ok(row, 'fixture: the own card is in the store');
    const data = Buffer.from(row.data);
    const card = readCard({ data, attributes: CARD });
    const skip = (at) => at + 4 + data.readUInt32BE(at);
    // The length of the signed bytes, magic, kind, from, to, message id.
    const created = skip(skip(skip(skip(4) + 1)));
    const at = { created, expires: created + 8, account: created + 16 + 4 };
    assert.equal(Number(data.readBigUInt64BE(at.created)), card.created, 'fixture: created is where the layout says');
    assert.equal(Number(data.readBigUInt64BE(at.expires)), card.expires, 'fixture: expires is where the layout says');
    assert.equal(data.toString('utf8', at.account, at.account + card.account.length), card.account, 'fixture: so is the account');

    const damaged = change(data, at);
    assert.throws(() => readCard({ data: damaged, attributes: CARD }), { code }, 'fixture: the damage is of this kind');
    store.db.prepare('UPDATE cards SET data = ? WHERE id = ?').run(damaged, h.r.id);
  });
}

const DAMAGED_STORE = [
  ['store.db is no database', (h) => {
    fs.writeFileSync(h.store, 'this is no database, and it is longer than the header of one: '.repeat(40));
  }],
  ['pages of store.db are damaged', (h) => {
    const bytes = fs.readFileSync(h.store);
    assert.ok(bytes.length > 8192, 'fixture: there are pages after the first');
    fs.writeFileSync(h.store, bytes.fill(0xaa, 4096));
  }],
  // These three still have the form of a card, so no new card takes their place.
  ['a signature of the own card does not verify', (h) => damageCard(h, 'HEYFLEET_SIGNATURE', (data) => {
    data[data.length - 1] ^= 0xff;
    return data;
  })],
  ['a text in the own card is no UTF-8', (h) => damageCard(h, 'HEYFLEET_UTF8', (data, at) => {
    data[at.account] = 0xff;
    return data;
  })],
  ['the lifetime of the own card is out of bounds', (h) => damageCard(h, 'HEYFLEET_LIFETIME', (data, at) => {
    data.writeBigUInt64BE(data.readBigUInt64BE(at.created) + BigInt(31 * DAY), at.expires);
    return data;
  })],
];

describe('a store.db that is damaged', { skip: SKIP }, () => {
  function assertStoreAdvice(text) {
    assert.ok(text.includes('store.db'), `names the store: ${text}`);
    // The harmless step first, and user deletion only if the problem stays.
    assertInOrder(text, [/\bquit\b/i, /\bagain\b/i, /\bdelet/i, PLAIN_SETUP_RETRY]);
    assert.match(
      text,
      /\bonly if\b[^.;\n]*(?:stays?|persists?|remains?|still)|\bif (?:the problem|it) (?:stays?|persists?|remains?)/i,
      `deletion must be conditional on the problem staying: ${text}`,
    );
    assert.match(text, /\bstore\.db-wal\b/, `names store.db-wal: ${text}`);
    assert.match(text, /\bstore\.db-shm\b/, `names store.db-shm: ${text}`);
    assert.match(text, /\b(?:user|you|yourself|Finder|Trash)\b/i, `leaves deletion to the user: ${text}`);
    assert.doesNotMatch(text, /\b(?:ask|have|let)\s+(?:your|the|an?)\s+agent\s+(?:to\s+)?delete\b/i, `never has an agent delete the store: ${text}`);
    assertNoCliOrder(text, 'damaged store.db');
    for (const lost of [/\bfriends\b/i, /\bchat names\b/i, /\bunread notices\b/i, /\blost\b|\blose\b/i]) {
      assert.match(text, lost, `warns of what is lost: ${text}`);
    }
    assert.doesNotMatch(text, /new friend code/i, `the friend code stays: ${text}`);
  }

  for (const [who, problemOf] of BOTH) {
    for (const [what, damage] of DAMAGED_STORE) {
      test(`${who}, ${what}: quit and try again, else delete the store and run setup; that gives a healthy set-up with the same code`, T, async (t) => {
        const h = await setUp(t);
        damage(h);
        assertStoreAdvice(await problemOf(h.w, 'card'));

        for (const side of ['', '-wal', '-shm']) fs.rmSync(`${h.store}${side}`, { force: true });
        const again = await run(h.w);
        assert.equal(again.ok, true, JSON.stringify(again.problems));
        assert.equal(again.code, h.code, 'the same friend code');
        await assertHealthy(h.w, 'after the steps');
        assert.equal(identityFromFile(h.dir).code, h.code);
      });
    }
  }
});

// Since 2026-12-22 a stored card that is not in the form of a card counts as
// no card, and the next good card of that identity takes its place. So setup
// repairs it by itself, and deleting the store would lose its content for
// nothing.
describe('an own card in store.db that is no longer in the form of a card', { skip: SKIP }, () => {
  const CHAT = 'chat-1';
  // A friend, a chat name and an unread notice.
  function fill(h) {
    withStore(h, (store) => {
      storeCardOf(store, B, { now: h.w.T - DAY });
      befriend(store, B, { now: h.w.T - DAY, card: false });
      setChat(store, { chat: CHAT, bot: 'kq', now: h.w.T - DAY });
      store.db.prepare(
        `INSERT INTO messages (message_id, kind, from_id, from_bot, from_address, to_bot, to_chat, reply_to, body, created, expires, account, outcome)
         VALUES (?, 'notice', ?, 'kq-b', 'owner/mac-b/codex/kq-b', 'kq', '', ?, 'still here', ?, ?, ?, 'label only')`,
      ).run(hex(mid(1)), idText(B.id), REPLY_TO, h.w.T - 1000, h.w.T + DAY, ACCOUNT_B);
    });
  }
  const content = (h) => withStore(h, (store) => ({
    friends: store.db.prepare('SELECT * FROM friends ORDER BY id').all().map((r) => ({ ...r })),
    chats: store.db.prepare('SELECT * FROM chats ORDER BY chat_id').all().map((r) => ({ ...r })),
    unread: listUnread(store, { chat: CHAT, now: h.w.T }),
    cardOfFriend: hex(cardRow(store, idText(B.id)).data),
  }));

  for (const [what, change] of [
    ['not a card at all', () => Buffer.from('not a card')],
    ['a row that was cut', (data) => data.subarray(0, data.length - 100)],
  ]) {
    test(`doctor, ${what}: no card is published, set up again in plain words, and nothing to delete or lost`, T, async (t) => {
      const h = await setUp(t);
      damageCard(h, 'HEYFLEET_FORMAT', change);
      const [, problemOf] = BOTH[0];
      const text = await problemOf(h.w, 'card');
      assert.match(text, /\bno card\b[^.;]*\bpublished\b|\bcard\b[^.;]*\bnot published\b/i, `says that no card is published: ${text}`);
      assertSetUpAgain(text, 'doctor malformed own card');
      assertDeletesNothing(text);
      assert.doesNotMatch(text, /\blost\b|\blose\b|damaged/i, `nothing is lost: ${text}`);
    });

    test(`setup, ${what}: publishes the card anew by itself, and the store keeps its content`, T, async (t) => {
      const h = await setUp(t);
      fill(h);
      const before = content(h);
      assert.equal(before.friends.length, 1, 'fixture: a friend');
      assert.equal(before.friends[0].state, 'friend');
      assert.deepEqual(before.chats.map((c) => `${c.bot}/${c.name}`), ['kq/home'], 'fixture: a chat name');
      assert.deepEqual(before.unread.map((n) => n.body), ['still here'], 'fixture: an unread notice');
      damageCard(h, 'HEYFLEET_FORMAT', change);
      const published = h.w.google.published.length;

      const again = await run(h.w);
      assert.equal(again.ok, true, JSON.stringify(again.problems));
      assert.deepEqual(again.problems, []);
      assert.equal(again.code, h.code, 'the same friend code');

      const sent = h.w.google.published.slice(published).flatMap((p) => p.messages);
      assert.equal(sent.length, 1, 'the card went out once more');
      const card = readCard(sent[0]);
      assert.equal(card.code, h.code);
      assert.equal(hex(withStore(h, (store) => cardRow(store, h.r.id).data)), hex(card.data), 'and the store holds it');

      await assertHealthy(h.w, 'after setup');
      assert.equal(identityFromFile(h.dir).code, h.code);
      assert.deepEqual(content(h), before, 'the friends, chat names and unread notices are still there');
    });
  }
});

// Since 2026-12-23 rotate says the same: it said only that it does not replace
// the identity, and no step.
describe('rotate and an identity.json that it cannot use', { skip: SKIP }, () => {
  for (const [what, spoil, skip] of [
    ['is damaged', (h) => fs.writeFileSync(h.identity, fs.readFileSync(h.identity, 'utf8').slice(0, -10)), false],
    ['may not be read', (h) => fs.chmodSync(h.identity, 0o000), NO_ROOT],
  ]) {
    test(`it ${what}: the words of doctor, and nothing is written`, { ...T, skip }, async (t) => {
      const h = await setUp(t);
      spoil(h);
      const before = fs.readdirSync(h.dir).sort();
      const r = await rotate({ harness: 'codex', ...h.w.deps() });
      assert.deepEqual([r.ok, r.rotated], [false, false]);
      assert.deepEqual(r.problems, [check(await look(h.w), 'identity').text]);
      assertNoCliOrder(r.problems[0], `rotate identity ${what}`);
      assert.deepEqual(fs.readdirSync(h.dir).sort(), before);
    });
  }
});

// ------------------------------------------------------------ config.json without a value

test('doctor: a config.json that lacks the project, the account, the person or the machine is a problem that names it and plain setup-again advice', { ...T, skip: SKIP }, async (t) => {
  const h = await setUp(t);
  const file = path.join(h.dir, 'config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const name of MISSING) {
    for (const value of [undefined, '']) {
      fs.writeFileSync(file, JSON.stringify({ ...config, [name]: value }));
      const d = await look(h.w);
      const found = check(d, 'config');
      assert.equal(found?.ok, false, `${name}: ${JSON.stringify(found)}`);
      for (const word of ['config.json', name]) assert.ok(found.text.includes(word), `${name}, ${word}: ${found.text}`);
      assertSetUpAgain(found.text, `doctor config missing ${name}`);
      assertDeletesNothing(found.text);
      assert.equal(d.ok, false);
    }
  }
});

// ------------------------------------------------------------ a missing right

const FAMILY = ['identity.json', 'store.db', 'store.db-wal', 'store.db-shm'];
// The file by its own name: store.db is not named by store.db-wal.
const named = (name) => new RegExp(`(?<![\\w.-])${escapeRe(name)}(?![\\w-])`);

// Closing the last connection takes the side files away, so an empty one
// stands in for the one that a mailroom left; SQLite wants to open it too.
const side = (name) => (h) => {
  const file = path.join(h.dir, name);
  fs.writeFileSync(file, '', { mode: 0o600 });
  return file;
};

describe('a file that is whole, but that the user has no right to use', { skip: SKIP || NO_ROOT }, () => {
  const [byDoctor] = BOTH;
  for (const [what, fileOf, mode, whos] of [
    ['identity.json may not be read', (h) => h.identity, 0o000, BOTH],
    ['store.db may not be read', (h) => h.store, 0o000, BOTH],
    // doctor could read it, but nothing can be written into it.
    ['store.db may only be read', (h) => h.store, 0o400, BOTH],
    ['store.db-wal may not be read', side('store.db-wal'), 0o000, BOTH],
    ['store.db-shm may not be read', side('store.db-shm'), 0o000, BOTH],
    ['store.db-wal may only be read', side('store.db-wal'), 0o400, [byDoctor]],
    ['store.db-shm may only be read', side('store.db-shm'), 0o400, [byDoctor]],
    ['the folder may not be written', (h) => h.dir, 0o500, BOTH],
    ['the folder may not be read', (h) => h.dir, 0o000, BOTH],
  ]) {
    for (const [who, problemOf] of whos) {
      test(`${who}, ${what}: names it and the right to repair, tells nobody to delete anything, and the step helps`, T, async (t) => {
        const h = await setUp(t);
        const file = fileOf(h);
        h.w.s.onCleanup(() => fs.chmodSync(h.dir, 0o700)); // or the scratch folder stays
        fs.chmodSync(file, mode);
        const text = await problemOf(h.w);
        assertDeletesNothing(text);
        assert.doesNotMatch(text, /damaged|not valid JSON|not a database/i, `the file is whole: ${text}`);
        assert.doesNotMatch(text, /friends|\blost\b|backup/i, `nothing is lost: ${text}`);
        assert.doesNotMatch(text, /not set up/i, `it is set up: ${text}`);

        const about = text.split(/; |\. |: /).filter((part) => /\brights?\b|\bpermissions?\b|not allowed/i.test(part));
        assert.ok(about.length > 0, `says that a right is missing: ${text}`);
        if (file === h.dir) assert.match(text, folderOf(h), `names the folder: ${text}`);
        else {
          const name = path.basename(file);
          assert.ok(about.some((part) => named(name).test(part)), `says it of ${name}: ${text}`);
          for (const other of FAMILY) {
            if (other !== name) assert.ok(!about.some((part) => named(other).test(part)), `and not of ${other}: ${text}`);
          }
        }

        assertNoCliOrder(text, `${who} ${what}`);
        assert.match(text, /\bowner[-\s]*only\b|\bonly\s+(?:the\s+)?(?:owner|you)\b/i, `names owner-only permissions: ${text}`);
        const expectedMode = file === h.dir ? '700' : '600';
        const modeMatch = new RegExp(`\\b0?(${expectedMode})\\b`).exec(text);
        assert.ok(modeMatch, `gives mode ${expectedMode} without ordering chmod: ${text}`);
        fs.chmodSync(file, parseInt(modeMatch[1], 8));
        assert.equal(fs.statSync(file).mode & 0o077, 0, `the repair opens it to nobody else: ${text}`);
        await assertHealthy(h.w, 'after the step');
        assert.equal(identityFromFile(h.dir).code, h.code);
      });
    }
  }

  test('doctor, identity.json readable by others (0644): names identity.json, owner-only 600 without chmod, nothing to delete, and applying 600 makes doctor healthy', T, async (t) => {
    const h = await setUp(t);
    fs.chmodSync(h.identity, 0o644);
    const text = await byDoctor[1](h.w, 'identity');
    assertDeletesNothing(text);
    assert.doesNotMatch(text, /damaged|not valid JSON/i, `the file is whole: ${text}`);
    assert.ok(named('identity.json').test(text), `names identity.json: ${text}`);
    assert.match(text, /read(?:able)? by others/i, `says readable by others: ${text}`);
    assert.match(text, /\bowner[-\s]*only\b|\bonly\s+(?:the\s+)?(?:owner|you)\b/i, `names owner-only permissions: ${text}`);
    assertNoCliOrder(text, 'doctor 0644 identity.json');
    const modeMatch = /\b0?(600)\b/.exec(text);
    assert.ok(modeMatch, `gives mode 600 without ordering chmod: ${text}`);
    fs.chmodSync(h.identity, parseInt(modeMatch[1], 8));
    assert.equal(fs.statSync(h.identity).mode & 0o077, 0);
    await assertHealthy(h.w, 'after applying mode 600');
    assert.equal(identityFromFile(h.dir).code, h.code);
  });

  test('a set-up whose rights are as setup made them, side files included, is healthy', T, async (t) => {
    const h = await setUp(t);
    side('store.db-wal')(h);
    side('store.db-shm')(h);
    await assertHealthy(h.w, 'nothing is wrong');
    assert.equal((await run(h.w)).ok, true);
  });
});

// ------------------------------------------------------------ a busy store

describe('a store.db that another program keeps locked', { skip: SKIP }, () => {
  // Setup waits for its own 5 seconds; no option makes that shorter.
  test('setup: quit the agent apps and try again, and nothing to delete; that helps', T, async (t) => {
    const h = await setUp(t);
    const other = new DatabaseSync(h.store);
    h.w.s.onCleanup(() => { if (other.isOpen) other.close(); });
    other.exec('BEGIN IMMEDIATE');
    const r = await run(h.w, { machine: 'new-name' });
    assert.equal(r.ok, false);
    assert.equal(r.problems.length, 1, JSON.stringify(r.problems));
    const [text] = r.problems;
    assertInOrder(text, [/\bquit\b/i, /\bagain\b/i]);
    assertDeletesNothing(text);
    assertNoCliOrder(text, 'busy store');
    assert.doesNotMatch(text, /damaged|chat names|\blost\b/i, `the store is whole: ${text}`);
    assert.match(text, /\bdisk\b/i, `names the other cause, a full disk: ${text}`);

    other.exec('ROLLBACK');
    other.close();
    const again = await run(h.w, { machine: 'new-name' });
    assert.equal(again.ok, true, JSON.stringify(again.problems));
    await assertHealthy(h.w, 'after the step');
  });
});

// ------------------------------------------------------------ the subscriptions

const LOGIN = 'run: gcloud auth login';

// What the step must be for each answer of Google, and what it must not be.
function assertGoogleAdvice(text, kind, project = PROJECT) {
  const holds = {
    refused:
      /\benable\b/i.test(text) &&
      hasServiceToken(text, 'pubsub.googleapis.com') &&
      text.includes(project) &&
      text.includes('Pub/Sub Editor') &&
      text.includes('roles/pubsub.editor'),
    login: text.includes(LOGIN),
    rest: /internet connection/i.test(text),
  };
  assert.ok(holds[kind], `the step for "${kind}" in project ${project}: ${text}`);
  if (kind !== 'refused') assert.doesNotMatch(text, /pubsub\.googleapis\.com|services enable|Pub\/Sub Editor|roles\/pubsub\.editor/, `no role is missing: ${text}`);
  if (kind !== 'login') assert.ok(!text.includes('gcloud auth login'), `the login works: ${text}`);
  if (kind !== 'rest') assert.doesNotMatch(text, /internet connection/i, `Google did answer: ${text}`);
  assertDeletesNothing(text);
  assertNoCliOrder(text, `google advice (${kind})`);
}

const ANSWERS = [
  ['PERMISSION_DENIED', 'refused'],
  ['UNAUTHENTICATED', 'login'],
  ['UNAVAILABLE', 'rest'],
  ['TIMEOUT', 'rest'],
  ['NETWORK', 'rest'],
];

describe('a subscription that cannot be read', { skip: SKIP }, () => {
  for (const [code, kind] of ANSWERS) {
    test(`doctor, ${code}: both checks say the step that fits`, T, async (t) => {
      const { w } = await setUp(t);
      w.google.fail('getSubscription', { code });
      const d = await look(w);
      assert.equal(d.ok, false);
      for (const name of ['inbox', 'directory']) {
        assert.equal(check(d, name).ok, false);
        assertGoogleAdvice(check(d, name).text, kind);
        assert.ok(check(d, name).text.includes(code), `and what Google answered: ${check(d, name).text}`);
      }
      w.google.clearFailures();
      await assertHealthy(w, 'when Google answers again');
    });

    test(`setup, ${code}: the first run and a later one say the step that fits`, T, async (t) => {
      const w = world(t);
      const assertProblem = (r) => {
        assert.equal(r.ok, false);
        assert.equal(r.problems.length, 1, JSON.stringify(r.problems));
        assert.ok(r.problems[0].includes('did not answer as it should ('), r.problems[0]);
        assertGoogleAdvice(r.problems[0], kind);
      };
      w.google.fail('getSubscription', { code });
      assertProblem(await run(w));
      w.google.clearFailures();
      assert.equal((await run(w)).ok, true);
      w.google.fail('getSubscription', { code });
      assertProblem(await run(w));
    });
  }

  test('the command names the project that was asked, not the one of gcloud', T, async (t) => {
    const project = 'example-project-2';
    const w = world(t);
    w.google.fail('getSubscription', { code: 'PERMISSION_DENIED', times: 1 });
    const refused = await run(w, { project });
    assert.equal(refused.ok, false);
    assertGoogleAdvice(refused.problems[0], 'refused', project);
    assert.equal((await run(w, { project })).ok, true);
    w.google.fail('getSubscription', { code: 'PERMISSION_DENIED' });
    const d = await look(w);
    for (const name of ['inbox', 'directory']) assertGoogleAdvice(check(d, name).text, 'refused', project);
  });

  // Setup reads a subscription again when Google says that it is already
  // there; a refusal there is the same problem in a later step.
  for (const prefix of ['inbox-', 'dir-']) {
    test(`setup, 403 when it reads ${prefix}<id> again after a create: the same step`, T, async (t) => {
      const w = world(t);
      w.google.conflictOnCreate(prefix, 0);
      w.google.fail('getSubscription', { prefix, code: 'PERMISSION_DENIED' });
      const r = await run(w);
      assert.equal(r.ok, false);
      assert.equal(r.problems.length, 1, JSON.stringify(r.problems));
      assertGoogleAdvice(r.problems[0], 'refused');
      assert.ok(!r.problems[0].includes(OWNER), r.problems[0]);
    });
  }
});

// ------------------------------------------------------------ something that Google does not find

describe('something that Google does not find', { skip: SKIP }, () => {
  function assertNotFoundAdvice(text) {
    assert.match(text, new RegExp(`\\bproject ${PROJECT}\\b[^\\n]*\\btopics\\b|\\btopics\\b[^\\n]*\\bproject ${PROJECT}\\b`), `names the project and its topics: ${text}`);
    assert.doesNotMatch(text, /internet connection/i, `Google did answer: ${text}`);
    assert.doesNotMatch(text, /pubsub\.googleapis\.com|services enable|Pub\/Sub Editor|roles\/pubsub\.editor|gcloud auth login/, `neither a role nor the login is missing: ${text}`);
    assertDeletesNothing(text);
    assertNoCliOrder(text, 'NOT_FOUND advice');
  }

  for (const [what, op, prefix] of [
    ['when setup asks for a subscription', 'getSubscription', undefined],
    ['when setup creates the inbox', 'createSubscription', 'inbox-'],
    ['when setup creates the directory subscription', 'createSubscription', 'dir-'],
  ]) {
    test(`setup, NOT_FOUND ${what}: the project and its topics`, T, async (t) => {
      const w = world(t);
      w.google.fail(op, { prefix, code: 'NOT_FOUND' });
      const r = await run(w);
      assert.equal(r.ok, false);
      assert.equal(r.problems.length, 1, JSON.stringify(r.problems));
      assert.ok(r.problems[0].includes('NOT_FOUND'), `it is Google's answer: ${r.problems[0]}`);
      assertNotFoundAdvice(r.problems[0]);
    });
  }

  test('doctor, NOT_FOUND for both subscriptions: the project and its topics', T, async (t) => {
    const { w } = await setUp(t);
    w.google.fail('getSubscription', { code: 'NOT_FOUND' });
    const d = await look(w);
    for (const name of ['inbox', 'directory']) {
      assert.equal(check(d, name).ok, false);
      assertNotFoundAdvice(check(d, name).text);
    }
  });
});

// ------------------------------------------------------------ whose role is missing

describe('setup is refused with 403: the role is missing for the account that asked', { skip: SKIP }, () => {
  async function refused(t, op, opts) {
    const w = world(t);
    w.google.fail(op, { code: 'PERMISSION_DENIED' });
    const r = await run(w, opts);
    assert.equal(r.ok, false);
    assert.equal(r.problems.length, 1, JSON.stringify(r.problems));
    assertGoogleAdvice(r.problems[0], 'refused');
    return r.problems[0];
  }

  test('the robot may not publish the card: the robot account lacks Pub/Sub Editor', T, async (t) => {
    const text = await refused(t, 'publish', { robot: ROBOT });
    assert.match(text, /\brobot account\b[^\n]*\bPub\/Sub Editor\b|\bPub\/Sub Editor\b[^\n]*\brobot account\b/i, text);
  });

  test('without a robot the same refusal does not mention one', T, async (t) => {
    assert.doesNotMatch(await refused(t, 'publish', {}), /\brobot\b/i);
  });

  // The user's own account makes the subscriptions, also when there is a robot.
  test('with a robot, a refused create of a subscription does not blame the robot', T, async (t) => {
    assert.doesNotMatch(await refused(t, 'createSubscription', { robot: ROBOT }), /\brobot account\b/i);
  });
});
