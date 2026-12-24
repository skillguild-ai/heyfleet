// The permission in advance (spec identity-and-friends "Permission in advance
// is the user's"): the jobs of a friend's app may start in this app, or in one
// name of it, without a question to the user. This module works on the store of
// the receiving app only; nothing here is ever sent to anyone.
//
// Only the command `heyfleet allow` (core/cli.js) gives a permission, after a
// warning and a typed yes. No tool may call allow().
//
// A permission belongs to the friend's identity, not to its address. It counts
// while the friend is one, and only when it is from after the last removal: a
// program of version 0.5.2 or older removes a friend without knowing this
// table, but it writes removed_at. One exception: when the clock was set back
// between the permission and such a removal, the permission counts again after a
// new add. The list shows it, and the user can take it back.

import { inTransaction } from './store.js';

export const APP_NAMES = Object.freeze({
  'claude-code': 'Claude Code',
  codex: 'Codex',
  orca: 'Orca',
  antigravity: 'Antigravity',
  copilot: 'GitHub Copilot',
});

// What the shells of agents have in their environment (2026-12-23). None is
// known for Antigravity. This is a guard, not a lock: an agent that may run any
// command as the user can take the mark away.
const AGENT_MARKS = [
  'CLAUDECODE',
  'AI_AGENT',
  'CODEX_CI',
  'CODEX_THREAD_ID',
  'ORCA_AGENT_SESSION_ID',
  'COPILOT_AGENT_SESSION_ID',
];

export const inAgentSession = (env) => AGENT_MARKS.some((mark) => env[mark] !== undefined);

// Set once the user gave or took back a permission of this friend, so that
// `heyfleet connect` does not ask about what was decided.
export const decidedKey = (friendId) => `allow-decided/${friendId}`;

const COUNTS = `FROM allowed a JOIN friends f ON f.id = a.from_id
  WHERE f.state = 'friend' AND (f.removed_at IS NULL OR a.since > f.removed_at)`;

// Since when the jobs of this sender may start for this receiving name, or null.
// A chat with no name has only what is given for every name ('').
export function allowedSince(store, { from, name } = {}) {
  return store.db
    .prepare(`SELECT min(a.since) AS since ${COUNTS} AND a.from_id = ? AND a.to_name IN ('', ?)`)
    .get(from, name ?? '').since;
}

export function listAllowed(store) {
  return store.db
    .prepare(`SELECT a.from_id AS "from", f.address, a.to_name AS name, a.since ${COUNTS} ORDER BY f.address, a.to_name`)
    .all()
    .map((row) => ({ ...row }));
}

// The confirmed friends at this address. openStore fills in an address that an
// older version left empty.
export function friendsAt(store, address) {
  return store.db
    .prepare(`SELECT id FROM friends WHERE state = 'friend' AND address = ?`)
    .all(address)
    .map(({ id }) => id);
}

const given = (store, from, name) => listAllowed(store).find((entry) => entry.from === from && entry.name === name);

function record(store, from, name, outcome) {
  store.setState(decidedKey(from), outcome);
  store.audit({ direction: 'in', kind: 'allow', from, outcome, result: name || 'every name' });
}

export function allow(store, { from, name = '', now = store.now() } = {}) {
  return inTransaction(store, () => {
    const before = given(store, from, name);
    if (before) return { since: before.since };
    const removedAt = store.db.prepare('SELECT removed_at FROM friends WHERE id = ?').get(from)?.removed_at ?? 0;
    // After the last removal, also when the clock was set back since then.
    const since = Math.max(now, removedAt + 1);
    store.db.prepare('INSERT OR REPLACE INTO allowed (from_id, to_name, since) VALUES (?, ?, ?)').run(from, name, since);
    record(store, from, name, 'allowed');
    return { since };
  });
}

// Takes back exactly this entry. A wider or narrower one stays.
export function takeBack(store, { from, name = '' } = {}) {
  return inTransaction(store, () => {
    if (!given(store, from, name)) return false;
    store.db.prepare('DELETE FROM allowed WHERE from_id = ? AND to_name = ?').run(from, name);
    record(store, from, name, 'taken back');
    return true;
  });
}
