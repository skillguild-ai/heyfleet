// Tests of what Orca's status bar item says: plugins/orca/lib/status.js
// startStatus({ store, show, everyMs, noticeMs, clock, stuck }) -> { look(), stop() },
// and watchPulls({ stuckMs, now }) -> { failed(), works(), stuck() }, which says
// whether the mailroom cannot work.
//
// Requirement: spec harness-plugins "The Orca status bar item says what is going
//   on" (2026-12-23: the item showed the same word all day, and said that all is
//   well while Heyfleet did not run).
//
// Real stores in a scratch folder. The clock is the test's own, so no test waits
// for a minute or for midnight. Rows are written as core/receive.js writes them
// (an audit line, and for stored mail a row in messages); the way of a real
// notice through the mailroom is in status-worker.test.js.

// Neither UTC nor a zone without summer time: midnight is local, and one day in
// November has 25 hours.
process.env.TZ = 'America/New_York';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { startStatus, watchPulls } from '../../../plugins/orca/lib/status.js';
import { openStore } from '../../../core/store.js';
import { scratch } from '../../core/helpers/procs.js';
import { PROBLEM, removeKey, writeKey } from '../../core/helpers/login-issue173.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const NEVER = 2 ** 31 - 1; // for a test that looks by itself
const local = (...parts) => new Date(...parts).getTime();
const NOON = local(2026, 11, 23, 12);

const CODEX = 'owner/mac-b/codex/kq-b';
const CLAUDE = 'owner/mac-c/claude-code/kq-c';
const SECRET = 'the secret words of the sender';

const well = (today) => ({ state: 'well', today });
const from = (app, today) => ({ state: 'notice', app, today });
const LOGIN = { state: 'login', problem: PROBLEM };
const STUCK = { state: 'problem' };

function world(t, now = NOON) {
  const s = scratch(t, 'orca-status-');
  const store = openStore(path.join(s.dir, 'store.db'));
  s.onCleanup(() => store.close());
  const w = { store, now, shown: [] };
  let n = 0;
  // One line of the log, and with `address` the mail that it is about (null: a
  // mail with no address).
  w.row = ({ at = w.now, address, result = 'stored', direction = 'in', kind = 'notice', id = `id-${(n += 1)}` } = {}) => {
    store.db
      .prepare('INSERT INTO audit (time, direction, id, kind, from_id, to_id, account, outcome, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(at, direction, id, kind, 'from-id', 'kq', SECRET, 'no-token', result);
    if (address !== undefined) {
      store.db
        .prepare('INSERT INTO messages (message_id, kind, from_id, from_bot, from_address, to_bot, body, created, expires) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, kind, 'from-id', SECRET, address, 'kq', SECRET, at, at + HOUR);
    }
    return id;
  };
  w.cameIn = (address, at) => w.row({ address, at });
  w.start = (options = {}) => {
    const status = startStatus({ store, show: (x) => w.shown.push(x), everyMs: NEVER, clock: () => w.now, ...options });
    s.onCleanup(() => status.stop());
    w.status = status;
    return status;
  };
  // What a look at this time shows, [] when it shows nothing.
  w.at = (time) => {
    w.now = time;
    const before = w.shown.length;
    w.status.look();
    return w.shown.slice(before);
  };
  return w;
}

test('the first look shows at once that all is well; the same status is not shown again', (t) => {
  const w = world(t);
  w.start();
  assert.deepEqual(w.shown, [well(0)]);
  assert.deepEqual(w.at(NOON), []);
  assert.deepEqual(w.at(NOON + HOUR), []);
});

test('a notice is shown with its app until 59.999 s after it came in, once; at 60 s all is well, with one more notice today', (t) => {
  const w = world(t);
  w.start();
  w.cameIn(CODEX);
  assert.deepEqual(w.at(NOON), [from('Codex', 1)]);
  assert.deepEqual(w.at(NOON + 30 * SECOND), []);
  assert.deepEqual(w.at(NOON + 59_999), []);
  assert.deepEqual(w.at(NOON + MINUTE), [well(1)]);
  assert.deepEqual(w.at(NOON + HOUR), []);
});

test('noticeMs sets how long a notice is shown', (t) => {
  const w = world(t);
  w.start({ noticeMs: 500 });
  w.cameIn(CODEX);
  assert.deepEqual(w.at(NOON + 499), [from('Codex', 1)]);
  assert.deepEqual(w.at(NOON + 500), [well(1)]);
});

test('a second notice within the minute: the newest counts, and its own minute, also when both come from the same app', (t) => {
  for (const [second, app] of [[CLAUDE, 'Claude Code'], [CODEX, 'Codex']]) {
    const w = world(t);
    w.start();
    w.cameIn(CODEX);
    assert.deepEqual(w.at(NOON), [from('Codex', 1)]);
    w.cameIn(second, NOON + 40 * SECOND);
    assert.deepEqual(w.at(NOON + 40 * SECOND), [from(app, 2)]);
    assert.deepEqual(w.at(NOON + MINUTE), [], 'the first minute is over, the second is not');
    assert.deepEqual(w.at(NOON + 99_999), []);
    assert.deepEqual(w.at(NOON + 100 * SECOND), [well(2)]);
  }
});

test('the app is one of five usual names; for any other address it is "another app", and nothing that a sender chose is shown', (t) => {
  const w = world(t);
  w.start();
  const cases = [
    ['owner/mac-b/claude-code/kq', 'Claude Code'],
    ['owner/mac-b/codex/kq', 'Codex'],
    ['owner/mac-b/antigravity/kq', 'Antigravity'],
    ['owner/mac-b/copilot/kq', 'GitHub Copilot'],
    ['owner/mac-b/orca/kq', 'Orca'],
    ['owner/mac-b/evil-app/kq', 'another app'],
    ['codex/codex/evil-app/codex', 'another app'], // only the third part names the app
    ['owner/mac-b/<b>Click here</b>/kq', 'another app'],
    ['owner/mac-b/codex\nCall 555/kq', 'another app'],
    // Names that every plain object has.
    ...['constructor', 'toString', 'hasOwnProperty', '__proto__'].map((name) => [`owner/mac-b/${name}/kq`, 'another app']),
    ['owner/mac-b', 'another app'],
    ['', 'another app'],
    [null, 'another app'],
    [undefined, 'another app'], // its mail is not in the store any more
  ];
  for (const [i, [address, app]] of cases.entries()) {
    const at = NOON + i * SECOND;
    w.cameIn(address, at);
    // deepEqual: these three fields and no other
    assert.deepEqual(w.at(at), [from(app, i + 1)], `address ${JSON.stringify(address)}`);
  }
  assert.ok(!JSON.stringify(w.shown).includes(SECRET));
});

test('only a notice that was taken as mail counts, once, whatever its line says after "stored"', (t) => {
  const w = world(t);
  w.start();
  for (const result of ['refused: text', 'refused: not-friends', 'waiting for friendship', 'duplicate', null]) w.row({ result });
  w.row({ direction: 'out', address: CODEX });
  w.row({ kind: 'card' });
  w.row({ kind: 'hello', result: 'friend', address: null });
  w.row({ kind: 'read', result: 'noted', address: null });
  // Heyfleet's own report is mail with no line in the log.
  w.store.db
    .prepare(`INSERT INTO messages (message_id, kind, to_bot, body, created, expires) VALUES ('report-1', 'report', 'kq', ?, ?, ?)`)
    .run(SECRET, NOON, NOON + HOUR);
  assert.deepEqual(w.at(NOON), []);

  // It waited for the friendship first, and Google delivered it twice.
  const id = w.row({ result: 'waiting for friendship' });
  w.row({ id, address: CODEX, result: 'stored; account changed from a@example.com to b@example.com' });
  w.row({ id, result: 'duplicate' });
  assert.deepEqual(w.at(NOON), [from('Codex', 1)]);
  w.row({ address: CLAUDE, at: NOON + SECOND, result: 'stored; no chat holds kq/home or main/home' });
  assert.deepEqual(w.at(NOON + SECOND), [from('Claude Code', 2)]);
});

test('the number is that of the day so far: at local midnight it starts again', (t) => {
  const midnight = local(2026, 11, 24);
  const w = world(t, midnight - HOUR);
  w.cameIn(CLAUDE, local(2026, 11, 23) - 1); // the day before
  w.cameIn(CLAUDE, local(2026, 11, 23)); // the first moment of the day
  w.cameIn(CODEX, midnight - 10 * SECOND);
  w.now = midnight - 1;
  w.start();
  assert.deepEqual(w.shown, [from('Codex', 2)]);
  assert.deepEqual(w.at(midnight), [from('Codex', 0)], 'still less than a minute ago, but yesterday');
  assert.deepEqual(w.at(midnight + 50 * SECOND), [well(0)]);
  w.cameIn(CODEX, midnight + HOUR);
  assert.deepEqual(w.at(midnight + 2 * HOUR), [well(1)]);
  assert.deepEqual(w.at(midnight + 24 * HOUR - 1), []);
  assert.deepEqual(w.at(midnight + 24 * HOUR), [well(0)]);
});

test('the first look of all comes just after midnight: a notice from just before it is still shown, and does not count today', (t) => {
  const midnight = local(2026, 11, 24);
  const w = world(t, midnight + 20 * SECOND);
  w.cameIn(CODEX, midnight - 10 * SECOND);
  w.start();
  assert.deepEqual(w.shown, [from('Codex', 0)]);
});

test('a day of 25 hours counts from its own midnight', (t) => {
  const midnight = local(2026, 10, 1);
  assert.equal(local(2026, 10, 2) - midnight, 25 * HOUR, 'set-up: the clocks go back on this day');
  const w = world(t, midnight + 24.5 * HOUR);
  w.cameIn(CODEX, midnight - 1);
  w.cameIn(CODEX, midnight + 1);
  w.start();
  assert.deepEqual(w.shown, [well(1)]);
});

test('a login that failed wins over a notice; when it works again within the minute the notice is back, and after it all is well', (t) => {
  const w = world(t);
  w.start();
  w.cameIn(CODEX);
  assert.deepEqual(w.at(NOON), [from('Codex', 1)]);
  writeKey(w.store);
  assert.deepEqual(w.at(NOON + 10 * SECOND), [LOGIN]);
  w.cameIn(CLAUDE, NOON + 20 * SECOND);
  assert.deepEqual(w.at(NOON + 20 * SECOND), [], 'a new notice does not hide it');
  removeKey(w.store);
  assert.deepEqual(w.at(NOON + 30 * SECOND), [from('Claude Code', 2)]);
  writeKey(w.store);
  assert.deepEqual(w.at(NOON + 40 * SECOND), [LOGIN]);
  assert.deepEqual(w.at(NOON + 2 * MINUTE), []);
  removeKey(w.store);
  assert.deepEqual(w.at(NOON + 2 * MINUTE), [well(2)]);
});

test('a mailroom that cannot work wins over a failed login and a notice; the notices of that time are counted when it works again', (t) => {
  const w = world(t);
  let stuck = false;
  w.start({ stuck: () => stuck });
  assert.deepEqual(w.shown, [well(0)], 'it can work');
  stuck = true;
  assert.deepEqual(w.at(NOON + SECOND), [STUCK]);
  w.cameIn(CODEX, NOON + 2 * SECOND);
  writeKey(w.store);
  assert.deepEqual(w.at(NOON + 2 * SECOND), [], 'neither a notice nor the login hides it');
  stuck = false;
  assert.deepEqual(w.at(NOON + 3 * SECOND), [LOGIN]);
  removeKey(w.store);
  assert.deepEqual(w.at(NOON + 4 * SECOND), [from('Codex', 1)]);
  stuck = true;
  assert.deepEqual(w.at(NOON + HOUR), [STUCK]);
  assert.deepEqual(w.at(NOON + 2 * HOUR), [], 'said once');
  stuck = false;
  assert.deepEqual(w.at(NOON + 3 * HOUR), [well(1)]);
});

test('started while the mailroom cannot work: the first look says so', (t) => {
  const w = world(t);
  w.start({ stuck: () => true });
  assert.deepEqual(w.shown, [STUCK]);
});

// Looks at watchPulls once a second, as the mailroom does.
function pullWorld() {
  const w = { now: 5 * MINUTE };
  w.pulls = watchPulls({ stuckMs: MINUTE, now: () => w.now });
  // The answers of the looks in the next `ms`.
  w.looks = (ms) => Array.from({ length: ms / SECOND }, () => {
    w.now += SECOND;
    return w.pulls.stuck();
  });
  return w;
}
const none = (answers) => assert.ok(!answers.includes(true), `a problem at look ${answers.indexOf(true) + 1}`);

test('pulls that fail for stuckMs are a problem, not before, until one works', () => {
  const w = pullWorld();
  none(w.looks(2 * MINUTE));
  w.pulls.failed();
  none(w.looks(30 * SECOND));
  w.pulls.failed(); // the time runs from the first one
  none(w.looks(29 * SECOND));
  assert.deepEqual(w.looks(3 * SECOND).slice(1), [true, true]);
  w.pulls.works();
  none(w.looks(2 * MINUTE));
});

// From 2026-12-23: after a night with the lid closed the item said a problem.
test('the time that the computer slept does not count: only a new failure starts a new time', () => {
  for (const before of [5 * SECOND, 2 * MINUTE]) { // no problem yet, and one that is shown
    const w = pullWorld();
    none(w.looks(SECOND));
    w.pulls.failed();
    assert.equal(w.looks(before).at(-1), before > MINUTE, 'set-up');
    w.now += 8 * HOUR;
    assert.equal(w.pulls.stuck(), false, 'the first look after the sleep');
    none(w.looks(2 * MINUTE));
    w.pulls.failed();
    none(w.looks(59 * SECOND));
    assert.deepEqual(w.looks(3 * SECOND).slice(1), [true, true]);
  }
});

test('a pull that fails right after the sleep, before the first look, is no problem yet', () => {
  const w = pullWorld();
  none(w.looks(SECOND));
  w.pulls.failed();
  none(w.looks(5 * SECOND));
  w.now += 8 * HOUR;
  w.pulls.failed();
  assert.equal(w.pulls.stuck(), false);
  none(w.looks(30 * SECOND));
});

test('a gap of more than 10 s between two looks is a sleep, a shorter one is not', () => {
  for (const [gap, stuck] of [[9 * SECOND, true], [11 * SECOND, false]]) {
    const w = pullWorld();
    none(w.looks(SECOND));
    w.pulls.failed();
    none(w.looks(55 * SECOND));
    w.now += gap;
    assert.equal(w.pulls.stuck(), stuck, `${gap} ms`);
  }
});

test('started on a store with notices: an old one is not shown as new, one of 30 s ago is, for the rest of its minute', (t) => {
  const w = world(t);
  w.cameIn(CODEX, NOON - 48 * HOUR);
  w.cameIn(CODEX, NOON - 2 * HOUR);
  w.start();
  assert.deepEqual(w.shown, [well(1)]);
  w.status.stop();

  w.shown.length = 0;
  w.cameIn(CLAUDE, NOON - 30 * SECOND);
  w.start();
  assert.deepEqual(w.shown, [from('Claude Code', 2)]);
  assert.deepEqual(w.at(NOON + 30 * SECOND), [well(2)]);
});

test('after the clock was set back, a notice from "later" is not shown as new and does not hide one that really is', (t) => {
  const w = world(t);
  w.cameIn(CLAUDE, NOON + 10 * MINUTE);
  w.start();
  assert.equal(w.shown.at(-1).state, 'well');
  w.cameIn(CODEX, NOON);
  const [shown] = w.at(NOON);
  assert.deepEqual([shown.state, shown.app], ['notice', 'Codex']);
  const [after] = w.at(NOON + MINUTE);
  assert.equal(after.state, 'well');
});

test('it looks every everyMs, by default once a second, and a notice stays for 60 s by default; stop() ends both the timer and look()', async (t) => {
  for (const [options, everyMs] of [[{ everyMs: undefined }, 1000], [{ everyMs: 50 }, 50]]) {
    await t.test(`everyMs=${everyMs}`, (st) => {
      st.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
      const pass = (w, ms) => {
        w.now += ms;
        st.mock.timers.tick(ms);
      };
      const w = world(st);
      w.start(options);
      w.cameIn(CODEX);
      pass(w, everyMs - 1);
      assert.deepEqual(w.shown, [well(0)], 'not yet');
      pass(w, 1);
      assert.deepEqual(w.shown, [well(0), from('Codex', 1)]);
      w.status.stop();
      w.cameIn(CLAUDE);
      pass(w, 10 * everyMs);
      w.status.look();
      w.status.stop();
      assert.equal(w.shown.length, 2, 'nothing after stop()');
    });
  }
});

test('without a clock it is the time of now', (t) => {
  const w = world(t, Date.now());
  w.cameIn(CODEX);
  w.start({ clock: undefined });
  assert.deepEqual([w.shown.length, w.shown[0].state, w.shown[0].app], [1, 'notice', 'Codex']);
});

test('a show that throws stops nothing: the next status is shown', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const w = world(t);
  const tried = [];
  w.start({
    everyMs: 1000,
    show(status) {
      tried.push(status);
      throw new Error('no window');
    },
  });
  assert.deepEqual(tried, [well(0)]);
  w.cameIn(CODEX);
  w.now += 1000;
  t.mock.timers.tick(1000);
  assert.deepEqual(tried.at(-1), from('Codex', 1));
  w.now += MINUTE;
  t.mock.timers.tick(1000);
  assert.deepEqual(tried.at(-1), well(1));
});

test('a store that cannot be read stops nothing and shows nothing false; once it can be read, the item is right again', async (t) => {
  await t.test('tables temporarily missing', (st) => {
    st.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    const w = world(st);
    const rename = (a, b) => ['audit', 'messages', 'state'].forEach((x) => w.store.db.exec(`ALTER TABLE ${a}${x} RENAME TO ${b}${x}`));
    w.cameIn(CODEX, NOON - HOUR);
    w.start({ everyMs: 1000 });
    assert.deepEqual(w.shown, [well(1)]);
    rename('', 'away_');
    st.mock.timers.tick(1000);
    assert.deepEqual(w.at(NOON), []);
    rename('away_', '');
    w.cameIn(CLAUDE);
    st.mock.timers.tick(1000);
    assert.deepEqual(w.shown, [well(1), from('Claude Code', 2)]);
  });

  await t.test('closed store', (st) => {
    const closed = world(st);
    closed.store.close();
    closed.start();
    assert.deepEqual(closed.at(NOON), []);
    assert.deepEqual(closed.shown, []);
  });
});
