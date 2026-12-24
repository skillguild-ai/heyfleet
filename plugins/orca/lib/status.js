// What the plugin's item in Orca's status bar should say (spec harness-plugins
// "The Orca status bar item says what is going on"). The worker writes the
// words; this file only finds out what is going on.
//
// All but `stuck` is read from the store, again and again: the login that failed, and
// the audit rows of the notices that came in, with the time the store took
// each. So a mailroom that was started again says the same as the one before.
// The audit table is never emptied, so after the first look of a day only its
// new rows are read.
//
// Of a sender only the app is shown, by a name from APPS. An address is a
// friend's own text, so nothing else of it is used.

import { performance } from 'node:perf_hooks';
import { loginProblem } from '../core/login.js';

const APPS = new Map([
  ['claude-code', 'Claude Code'],
  ['codex', 'Codex'],
  ['antigravity', 'Antigravity'],
  ['copilot', 'GitHub Copilot'],
  ['orca', 'Orca'],
]);
const OTHER_APP = 'another app';

// address: person/machine/harness/bot, or null
const appOf = (address) => APPS.get(address?.split('/')[2]) ?? OTHER_APP;

const midnightBefore = (at) => new Date(at).setHours(0, 0, 0, 0);

// The notices that came in: rows after the first seq, up to the second, since a time.
const CAME_IN = `
  SELECT a.time, m.from_address AS address
    FROM audit a LEFT JOIN messages m ON m.message_id = a.id
   WHERE a.seq > ? AND a.seq <= ? AND a.time >= ?
     AND a.direction = 'in' AND a.kind = 'notice' AND a.result LIKE 'stored%'
   ORDER BY a.seq`;

const ASLEEP_MS = 10_000;

// Whether the mailroom runs but cannot work: it has met a problem (failed), and
// for stuckMs since then Google has answered no pull (works). One failed try is
// no such thing: the next empty pull comes back after about 20 s. While the
// login fails no other problem is known to go on, so that start ends it too.
// Two looks (stuck) far apart mean that the computer slept: the time before that
// counts for nothing.
export function watchPulls({ stuckMs = 60_000, now = () => performance.now() } = {}) {
  let since = null;
  let looked = now();
  return {
    failed() {
      since ??= now();
    },
    works() {
      since = null;
    },
    stuck() {
      if (now() - looked > ASLEEP_MS) since = null;
      looked = now();
      return since !== null && looked - since >= stuckMs;
    },
  };
}

// Calls show(status) at the first look and then whenever the status is another one:
//   { state: 'problem' }, { state: 'login', problem }, { state: 'notice', app, today } or { state: 'well', today }
// The worker shows the first by itself too, when the mailroom ends again and again.
// One more state, { state: 'setup' }, does not come from here: bin/mailroom.js
// shows it when the setup is not finished, before it ends, and the worker while
// node-path is missing, because no mailroom runs then.
export function startStatus({ store, show, everyMs = 1000, noticeMs = 60_000, clock = Date.now, stuck = () => false }) {
  let day = null;
  let seen = 0;
  let today = 0;
  let newest = null;
  let shown = null;
  let stopped = false;

  function read() {
    const at = clock();
    const midnight = midnightBefore(at);
    const last = store.db.prepare('SELECT max(seq) AS seq FROM audit').get().seq ?? 0;
    const from = midnight === day ? seen : 0;
    // Right after midnight, a notice from before it can still be new.
    const rows = last > from ? store.db.prepare(CAME_IN).all(from, last, Math.min(midnight, at - noticeMs)) : [];
    today = (midnight === day ? today : 0) + rows.filter((row) => row.time >= midnight).length;
    newest = rows.at(-1) ?? newest;
    day = midnight;
    seen = last;
    if (stuck()) return { state: 'problem' };
    const problem = loginProblem(store);
    if (problem) return { state: 'login', problem };
    // A time after now: the clock was set back since.
    const isNew = newest !== null && newest.time <= at && at - newest.time < noticeMs;
    return isNew ? { state: 'notice', app: appOf(newest.address), today } : { state: 'well', today };
  }

  function look() {
    if (stopped) return;
    try {
      const status = read();
      const text = JSON.stringify(status);
      if (text === shown) return;
      shown = text;
      show(status);
    } catch {
      // The item is only a sign: a store that is busy or a show that fails
      // stops nothing, and the next look comes.
    }
  }

  const timer = setInterval(look, everyMs);
  timer.unref?.();
  look();
  return {
    look,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
