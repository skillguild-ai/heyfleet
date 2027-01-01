// More tests of `heyfleet connect`: a look at a pair is one moment,
// what a side can become between the two writes, config.json without an
// account, an add that an earlier removal voids, errors that quote nothing,
// and one old stored field at a time.
// Written from the requirement (spec identity-and-friends "Connect every
// identity on one machine"), not from core/connect.js.
//
// The stop points are those of helpers/stop-points.js: a statement is
// recognised by what it does to `friends`, and the other party (a rotate, a
// setup) runs there in a child process, start to end. No timer decides an order.

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { main } from '../../core/cli.js';
import { connect } from '../../core/connect.js';
import { doctor } from '../../core/setup.js';
import { openStore } from '../../core/store.js';
import { enqueue } from '../../core/outbox.js';
import { connectFriend, addFriend, encodeKeys } from '../../core/friends.js';
import { cardKeys, readCard, storeCard } from '../../core/directory.js';
import { friendCode } from '../../core/friend-code.js';
import { SKIP, ROBOT, DAY, sink } from './helpers/setup-fakes.js';
import { identity } from './helpers/messages.js';
import { connectHome, editConfig, pairOf, assertNames } from './helpers/connect-home.js';
import { FORBIDDEN_CLI } from './helpers/not-set-up.js';
import { afterFriendWrites, insideOneLook, rotateInChild, setupInChild, harnessOf } from './helpers/stop-points.js';

const T = { timeout: 120_000, skip: SKIP };
const CC = 'claude-code';
const CX = 'codex';
const OR = 'orca';
const DONE = ['connected', 'updated', 'already-friends'];
const QUESTION = 'Connect your agent apps on this computer, so they can message each other? [Y/n] ';
const other = (x) => (x === CC ? CX : CC);

const run = (h) => connect({ home: h.home, now: h.now });
const hasMarker = (h, x) => h.dump(x).state.some((s) => s.key === 'pending-rotation');

async function two(t) {
  const h = connectHome(t);
  await h.installAll(CC, CX);
  return h;
}

// The pair is not reported as done: skipped or failed, and the line names it.
function assertNotDone(r, what) {
  const p = pairOf(r, CC, CX);
  assert.ok(['skipped', 'failed'].includes(p.outcome), `${what}: reported ${JSON.stringify(p)}`);
  assertNames(p.text, CC, CX);
  assert.equal(r.ok, p.outcome !== 'failed');
  return p;
}

// Right for the end: both sides are current, or the pair is named as not done
// and the next run repairs it.
function endsCurrent(h, r) {
  const { outcome } = pairOf(r, CC, CX);
  if (DONE.includes(outcome)) {
    h.assertFriends(CC, CX, `reported ${outcome}`);
    return;
  }
  assertNotDone(r, 'not done');
  assert.ok(DONE.includes(pairOf(run(h), CC, CX).outcome), 'the next run repairs it');
  h.assertFriends(CC, CX, 'after the next run');
}

// ============================================================ one look is one moment

describe('one look at a pair is one moment', () => {
  for (const [route, afterWrites] of [['the last look, after both writes', true], ['the first look at two friends', false]]) {
    for (const which of ['first', 'second']) {
      const start = async (t) => {
        const h = await two(t);
        if (!afterWrites) h.befriend(CC, CX);
        return h;
      };

      test(`${route}: a whole rotate of the side whose store is read ${which}, between the two store reads: never done with old keys`, T, async (t) => {
        const h = await start(t);
        let rotation = null;
        const look = insideOneLook(t, { at: 'between', afterWrites }, (order) => {
          rotation = rotateInChild(h, order[which]);
        });
        const r = run(h);
        look.stop();
        assert.equal(look.fired, 1, `set-up: the look was stopped between its two store reads: ${JSON.stringify(r)}`);
        assert.equal(rotation.ok, true, JSON.stringify(rotation.problems));
        endsCurrent(h, r);
        await h.mailBothWays(CC, CX);
      });

      test(`${route}: the side whose store is read ${which} stops its rotate after the key switch, while the other row is looked up: never done; the next run after rotate repairs it`, T, async (t) => {
        const h = await start(t);
        let rotator = null;
        let oldCode = null;
        const look = insideOneLook(t, { at: 'during', afterWrites }, (order) => {
          rotator = order[which];
          oldCode = h.me(rotator).code;
          rotateInChild(h, rotator, { crash: 'after-switch' });
        });
        const r = run(h);
        look.stop();
        assert.equal(look.fired, 1, `set-up: the look was stopped in the second store: ${JSON.stringify(r)}`);
        assert.notEqual(h.me(rotator).code, oldCode, 'set-up: the new keys are in place');
        assert.equal(hasMarker(h, rotator), true, 'set-up: the marker is still there');
        assertNotDone(r, 'a rotation is not finished');

        assert.equal((await h.rotateNow(rotator)).ok, true);
        assert.equal(hasMarker(h, rotator), false);
        const next = run(h);
        assert.ok(DONE.includes(pairOf(next, CC, CX).outcome), JSON.stringify(next));
        h.assertFriends(CC, CX);
        await h.mailBothWays(CC, CX);
      });
    }
  }

  // Both sides are current friends, so nothing is written and only the look
  // itself can notice a setup that runs inside it.
  async function setupInsideTheLook(t, which, options) {
    const h = await two(t);
    h.befriend(CC, CX);
    let moved = null;
    const look = insideOneLook(t, { at: 'between', afterWrites: false }, (order) => {
      moved = order[which];
      setupInChild(h, moved, options);
    });
    const r = run(h);
    look.stop();
    assert.equal(look.fired, 1, `set-up: the look was stopped between its two store reads: ${JSON.stringify(r)}`);
    return { h, r, moved };
  }

  for (const which of ['first', 'second']) {
    test(`the first look at two friends: a real setup moves the side whose store is read ${which} to another address, between the two store reads: never already friends with the old address`, T, async (t) => {
      const { h, r, moved } = await setupInsideTheLook(t, which, { machine: 'mac-studio' });
      assert.equal(h.me(moved).address, `owner/mac-studio/${moved}`, 'set-up: it moved');
      endsCurrent(h, r);
      await h.mailBothWays(CC, CX);
    });

    test(`the first look at two friends: a real setup moves the side whose store is read ${which} to another project, between the two store reads: never done across projects`, T, async (t) => {
      const { h, r, moved } = await setupInsideTheLook(t, which, { project: 'other-project' });
      assert.equal(h.config(moved).project, 'other-project', 'set-up: the project changed');
      assertNotDone(r, 'two projects');
      assert.equal(pairOf(run(h), CC, CX).reason, 'different-project-or-topics');
    });
  }
});

// ============================================================ between the two writes

describe('a side changes between the two writes', () => {
  // Runs connect; act(first, second) runs after its first write is committed.
  function connectWith(t, h, act) {
    let sides = null;
    const point = afterFriendWrites(t, ({ file, n }) => {
      if (n !== 1) return;
      const first = harnessOf(file);
      sides = { first, second: other(first) };
      act(sides);
    });
    const r = run(h);
    point.stop();
    assert.ok(sides, `connect must write its first side: ${JSON.stringify(r)}`);
    return { r, ...sides };
  }

  for (const which of ['first', 'second']) {
    test(`a real setup moves the side written ${which} to another address: the current address is held and send to it works`, T, async (t) => {
      const h = await two(t);
      const { r, ...sides } = connectWith(t, h, (s) => setupInChild(h, s[which], { machine: 'mac-studio' }));
      assert.equal(h.me(sides[which]).address, `owner/mac-studio/${sides[which]}`, 'set-up: it moved');
      endsCurrent(h, r);
      await h.mailBothWays(CC, CX);
    });

    test(`a real setup moves the side written ${which} to another project: not connected, and nothing is written into the second store after that`, T, async (t) => {
      const h = await two(t);
      const { r, second, ...rest } = connectWith(t, h, (s) => setupInChild(h, s[which], { project: 'other-project' }));
      assert.equal(h.config({ second, ...rest }[which]).project, 'other-project', 'set-up: the project changed');
      assertNotDone(r, 'two projects');
      assert.equal(h.rowOf(second, other(second)), null, 'no friendship in the store that is written second');
      assert.equal(pairOf(run(h), CC, CX).reason, 'different-project-or-topics');
      assert.equal(h.rowOf(second, other(second)), null);
    });
  }

  test('the store.db of the side written second is moved away: no new one is made, the pair is not connected; put back, the next run connects', T, async (t) => {
    const h = await two(t);
    const away = path.join(h.s.dir, 'moved-away');
    fs.mkdirSync(away);
    const storeFiles = (x) => fs.readdirSync(h.dir(x)).filter((n) => n.startsWith('store.db'));
    const { r, second } = connectWith(t, h, (s) => {
      for (const name of storeFiles(s.second)) fs.renameSync(path.join(h.dir(s.second), name), path.join(away, name));
    });
    assert.deepEqual(storeFiles(second), [], 'no new store.db is made');
    assertNotDone(r, 'one store is gone');
    const next = run(h);
    assert.deepEqual(next.left.map((l) => [l.harness, l.reason]), [[second, 'setup']]);
    assert.deepEqual(storeFiles(second), []);
    for (const name of fs.readdirSync(away)) fs.renameSync(path.join(away, name), path.join(h.dir(second), name));
    assert.equal(pairOf(run(h), CC, CX).outcome, 'connected');
    h.assertFriends(CC, CX);
  });

  test('connectFriend: a peer that gives null is not ready, and nothing is written; the same call with the identity connects', T, async (t) => {
    const h = await two(t);
    const store = h.openOf(CC);
    const before = h.dump(CC);
    let result = null;
    assert.doesNotThrow(() => {
      result = connectFriend(store, { peer: () => null, now: h.tick() });
    });
    assert.deepEqual({ ...result }, { outcome: 'not-ready' });
    assert.equal(store.db.isTransaction, false);
    assert.deepEqual(h.dump(CC), before);
    const p = h.me(CX);
    assert.equal(connectFriend(store, { peer: () => ({ id: p.idBytes, keys: p.keys, address: p.address }), now: h.tick() }).outcome, 'connected');
  });

  test('openStore with create: false opens a store that exists, and throws and makes no file when there is none', T, async (t) => {
    const h = await two(t);
    const missing = path.join(h.s.dir, 'none', 'store.db');
    fs.mkdirSync(path.dirname(missing));
    assert.throws(() => openStore(missing, { create: false }));
    assert.deepEqual(fs.readdirSync(path.dirname(missing)), []);
    const store = openStore(h.file(CC), { create: false });
    store.setState('here', 'yes');
    store.close();
    assert.ok(h.dump(CC).state.some((s) => s.key === 'here' && s.value === 'yes'));
    openStore(missing).close();
    assert.ok(fs.existsSync(missing), 'without the option it creates, as today');
  });
});

// ============================================================ no account

describe('config.json without an account', () => {
  for (const [robot, options] of [['with a robot whose record matches', { robot: ROBOT }], ['without a robot', {}]]) {
    for (const [what, account] of [['an empty', ''], ['no', undefined]]) {
      test(`${what} account, ${robot}: left out as setup not finished, as doctor says`, T, async (t) => {
        const h = connectHome(t);
        await h.installAll(CC, OR);
        await h.install(CX, options);
        editConfig(h, CX, { account });
        const seen = await doctor({ harness: CX, ...h.deps() });
        assert.equal(seen.harnesses[0].checks.find((c) => c.name === 'config').ok, false, 'set-up: doctor refuses this config');
        const r = run(h);
        assert.deepEqual(r.left.map((l) => [l.harness, l.reason]), [[CX, 'setup']], JSON.stringify(r.pairs));
        assertNames(r.left[0].text, CX, 'connect the apps again');
        assert.match(r.left[0].text, /\bsetup has not finished\b/i, r.left[0].text);
        assert.match(r.left[0].text, /\bask\s+(?:your|their)\s+agent\b.*\bfinish\b/i, r.left[0].text);
        assert.doesNotMatch(r.left[0].text, FORBIDDEN_CLI, r.left[0].text);
        assert.equal(h.rowOf(CC, CX), null);
        h.assertFriends(CC, OR);
      });
    }
  }
});

// ============================================================ the void add

describe('an add that was queued before the owner removed that identity', () => {
  const addRows = (h, x = CC) =>
    h.outbox(x).filter((o) => o.kind === 'add').map((o) => [JSON.parse(o.payload).code, o.status, o.result && JSON.parse(o.result).status]);
  const hellos = (h, x = CC) => h.outbox(x).filter((o) => o.kind === 'hello');
  const cardOf = (h, x) => {
    const id = h.me(x).id;
    return readCard({ data: Buffer.from(h.dump(x).cards.find((c) => c.id === id).data, 'base64'), attributes: { v: '1', k: 'card' } });
  };
  // The owner asks for a friend while its card is not here yet.
  async function askWithoutCard(h, code) {
    h.tick();
    const r = await h.tools(CC, { mailroom: false }).friends({ action: 'add', code });
    assert.equal(r.status, 'waiting-for-card', `set-up: ${r.text}`);
  }
  // claude-code asked for codex before its card came; codex rotated; connect
  // made them friends; the owner removed codex by its current code.
  async function askedConnectedRemoved(t) {
    const h = await two(t);
    const oldCard = cardOf(h, CX);
    const oldCode = h.me(CX).code;
    await askWithoutCard(h, oldCode);
    await h.rotated(CX);
    assert.equal(pairOf(run(h), CC, CX).outcome, 'connected');
    await h.removeFriendAt(CC, h.me(CX).code);
    assert.equal(h.rowOf(CC, CX).state, 'removed');
    assert.deepEqual(addRows(h), [[oldCode, 'pending', null]], 'set-up: the old add still waits for its card');
    const oldCardArrives = () => assert.equal(h.withStore(CC, (store) => storeCard(store, oldCard)).outcome, 'stored');
    return { h, oldCode, oldCardArrives };
  }

  test('its old card comes after the removal: the row stays removed, the add is cancelled, no hello, and the next connect skips the pair', T, async (t) => {
    const { h, oldCode, oldCardArrives } = await askedConnectedRemoved(t);
    const row = h.rowOf(CC, CX);
    oldCardArrives();
    h.tick();
    await h.drain(CC);
    assert.deepEqual(h.rowOf(CC, CX), row, 'the removed row is as it was');
    assert.deepEqual(addRows(h), [[oldCode, 'done', 'cancelled']]);
    assert.deepEqual(hellos(h), []);
    const p = pairOf(run(h), CC, CX);
    assert.equal(p.outcome, 'skipped');
    assert.equal(p.reason, 'removed');
  });

  test('a newer add after the removal works as today, and the old one still changes nothing', T, async (t) => {
    const { h, oldCode, oldCardArrives } = await askedConnectedRemoved(t);
    const { code } = h.me(CX);
    await askWithoutCard(h, code);
    oldCardArrives();
    h.tick();
    await h.drain(CC);
    assert.deepEqual(addRows(h), [[oldCode, 'done', 'cancelled'], [code, 'pending', null]]);
    assert.equal(h.rowOf(CC, CX).state, 'removed');

    h.cardArrives(CC, CX);
    h.tick();
    await h.drain(CC);
    assert.deepEqual(addRows(h), [[oldCode, 'done', 'cancelled'], [code, 'done', 'added']]);
    assert.equal(h.rowOf(CC, CX).state, 'added');
    assert.equal(hellos(h).length, 1);
    assert.equal(pairOf(run(h), CC, CX).outcome, 'connected');
    h.assertFriends(CC, CX);
    await h.mailBothWays(CC, CX);
  });

  test('addFriend: queued before the removal gives cancelled and changes nothing, whatever the row is by now; at the removal, after it, or never removed it adds', T, async (t) => {
    const h = await two(t);
    const [self, codex] = [h.me(CC), h.me(CX)];
    const old = { id: codex.idBytes, code: Buffer.alloc(32, 7) };
    const store = h.openOf(CC);
    const add = (peer, queued) => addFriend(store, { self: { id: self.idBytes, code: self.codeRaw }, peer, now: h.tick(), queued }).outcome;
    const now = { id: codex.idBytes, code: codex.codeRaw };
    const changesNothing = (state, removedAt) => {
      assert.equal(h.rowOf(CC, CX).state, state, 'set-up');
      const before = h.dump(CC);
      for (const peer of [old, now]) assert.equal(add(peer, removedAt - 1), 'cancelled', `the row is ${state}`);
      assert.deepEqual(h.dump(CC), before, `the row is ${state}: every row is as it was`);
    };

    assert.equal(add(now, h.now()), 'added', 'never removed');
    await h.removeFriendAt(CC, codex.code);
    const { removed_at: removedAt } = h.rowOf(CC, CX);
    changesNothing('removed', removedAt);
    assert.equal(add(now, removedAt), 'added', 'asked for at the time of the removal');
    changesNothing('added', removedAt);
    await h.removeFriendAt(CC, codex.code);
    const again = h.rowOf(CC, CX).removed_at;
    assert.equal(add(now, again + 1), 'added', 'asked for after the removal');
    assert.equal(pairOf(run(h), CC, CX).outcome, 'connected');
    changesNothing('friend', again);
    await h.removeFriendAt(CC, codex.code);
    assert.equal(add(now, undefined), 'added', 'without queued as today');
  });

  test('enqueue takes the time from now, and the friends tool gives its own clock', T, async (t) => {
    const h = await two(t);
    h.tick(3 * DAY); // the tool's clock is not the clock of this machine
    await askWithoutCard(h, h.me(CX).code);
    const created = () => h.outbox(CC).at(-1).created;
    assert.equal(created(), h.now());
    const store = h.openOf(CC);
    enqueue(store, { kind: 'test', payload: {}, now: 1234 });
    assert.equal(created(), 1234);
    const from = Date.now();
    enqueue(store, { kind: 'test', payload: {} });
    assert.ok(created() >= from && created() <= Date.now(), 'without now it is the time of this machine');
  });
});

// ============================================================ errors quote nothing

describe('errors quote nothing that was read', () => {
  const ACCOUNT = 'synthetic.person@example.com';
  const PART = 'synth'; // JSON.parse quotes only the first characters of what it cannot read

  async function cli(h, argv, extra = {}) {
    const stdout = sink();
    const stderr = sink();
    const code = await main(argv, { ...h.deps(), stdin: {}, stdout, stderr, ...extra });
    return { code, out: stdout.text, err: stderr.text, errLines: stderr.lines.filter(Boolean) };
  }
  const failedLine = (r) => r.errLines.filter((l) => l.startsWith('problem: ') && l.includes(CC) && l.includes(CX));
  const quotesNothing = (r) => {
    for (const [name, text] of [['stdout', r.out], ['stderr', r.err]]) assert.ok(!text.includes(PART), `${name} quotes the account: ${text}`);
  };
  const edit = (h, x, fn) => {
    const db = new DatabaseSync(h.file(x));
    try {
      fn(db);
    } finally {
      db.close();
    }
  };
  // claude-code's newest add of codex has a damaged result or payload.
  const damagedAdd = (column) => async (h) => {
    await h.tools(CC, { mailroom: false }).friends({ action: 'add', code: h.me(CX).code });
    edit(h, CC, (db) => {
      const { changes } = db.prepare(`UPDATE outbox SET status = 'done', ${column} = ? WHERE kind = 'add'`).run(`${ACCOUNT} is no JSON`);
      assert.equal(Number(changes), 1);
    });
    assert.equal(h.rowOf(CC, CX), null, 'set-up: no friends row');
  };
  // The text of an SQLite error comes out of the store file itself.
  const speakingTrigger = async (h) =>
    edit(h, CC, (db) =>
      db.exec(`CREATE TRIGGER speaks BEFORE INSERT ON friends BEGIN SELECT RAISE(ABORT, '${ACCOUNT} was here'); END`));

  for (const [what, spoil] of [['a damaged result of the newest add', damagedAdd('result')], ['an error text that the store itself holds', speakingTrigger]]) {
    test(`${what}: the pair fails and is named, exit 1, no account; setup's offer exits 0, no account`, T, async (t) => {
      const h = connectHome(t);
      await h.installAll(CC, CX);
      await spoil(h);
      const r = await cli(h, ['connect']);
      quotesNothing(r);
      assert.equal(r.code, 1);
      assert.equal(failedLine(r).length, 1, r.err);

      const questions = [];
      const offered = await cli(h, ['setup', '--harness', OR, '--fallback', 'main'], {
        ask: async (q) => {
          questions.push(q);
          return 'y';
        },
      });
      quotesNothing(offered);
      assert.equal(offered.code, 0, offered.err);
      assert.deepEqual(questions, [QUESTION], 'codex and orca can be connected');
      assert.equal(failedLine(offered).length, 1, `the failure is printed: ${offered.err}`);
      h.assertFriends(CX, OR);
    });
  }

  test('a damaged payload of an add, and a damaged config.json that names an account: nothing of them is printed', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, CX, OR);
    await damagedAdd('payload')(h);
    fs.writeFileSync(h.configFile(OR), `${ACCOUNT} is no JSON`);
    const r = await cli(h, ['connect']);
    quotesNothing(r);
    const diagnostics = r.out.split('\n').filter((l) => l && !l.startsWith('heyfleet connect: ')).join('\n');
    assert.match(diagnostics, /orca: left out:.*setup has not finished/i, `the damaged config is named: ${r.out}`);
    assert.match(diagnostics, /\bask\s+(?:your|their)\s+agent\b.*\bfinish\b/i, diagnostics);
    assert.doesNotMatch(diagnostics, FORBIDDEN_CLI, diagnostics);
    assert.ok([0, 1].includes(r.code));
    const offered = await cli(h, ['setup', '--harness', CX, '--fallback', 'main']);
    quotesNothing(offered);
    assert.equal(offered.code, 0, offered.err);
  });
});

// ============================================================ one old field at a time

describe('friends that are current but for one stored field', () => {
  const older = cardKeys(identity(0x51));
  for (const [side, peer] of [[CC, CX], [CX, CC]]) {
    for (const [what, column, value] of [
      ['code', 'code', () => friendCode({ id: identity(0x51).id, ...older })],
      ['keys', 'pinned_keys', () => encodeKeys(older)],
    ]) {
      test(`only the stored ${what} of ${peer} at ${side} is old: updated`, T, async (t) => {
        const h = await two(t);
        h.befriend(CC, CX);
        const [current, otherSide] = [h.rowOf(side, peer), h.rowOf(peer, side)];
        h.withStore(side, (store) => store.db.prepare(`UPDATE friends SET ${column} = ? WHERE id = ?`).run(value(), h.me(peer).id));
        const changed = Object.entries(h.rowOf(side, peer)).filter(([k, v]) => v !== current[k]).map(([k]) => k);
        assert.deepEqual(changed, [column], 'set-up: one field is old');
        assert.equal(pairOf(run(h), CC, CX).outcome, 'updated');
        h.assertFriends(CC, CX);
        assert.deepEqual(h.rowOf(peer, side), otherSide, 'the side that was current is as it was');
        const previous = h.previousKeys(side, h.me(peer).id);
        if (what === 'code') assert.equal(previous, null, 'the keys did not change');
        else assert.ok(previous.ed25519.equals(Buffer.from(older.ed25519)), 'the old keys are the previous keys');
        await h.mailBothWays(CC, CX);
      });
    }
  }
});
