// `heyfleet connect`, and the action connect of the tool friends (spec
// identity-and-friends "Connect every identity on one machine" and "The agent
// connects the apps on one computer"; docs/design.md "Friend states"): every two identities
// set up in one home folder become friends, each side holding the other's
// current code, keys and address, read from the other's own files.
//
// It needs no Google, no lease and no card. A look at a pair opens the stores
// read-only and counts only when both sides are the same before and after it,
// so it is the state of one moment. Each side is written in its own
// transaction, one store at a time (connectFriend in core/friends.js), which
// checks everything again. Then the pair is looked at once more: a rotate, a
// setup or a remove in between shows there, and the pair is done again or named.
//
// No error text of a store or a file is printed: it can quote what is in them.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HARNESSES, STORE_FILE, readConfig, recordedCard, validProject } from './setup.js';
import { heyfleetDir, readIdentity } from './identity.js';
import { appNameFor, topicsFromConfig } from './pubsub.js';
import { cardKeys } from './directory.js';
import { friendCode } from './friend-code.js';
import { connectFriend, connectOutcome, rotationPending } from './friends.js';
import { openStore } from './store.js';

const TRIES = 3;
// Both the command and the agent's tool print these lines, so they name no
// command for the user to type (2026-12-25).
const AGAIN = 'connect the apps again';

const writes = ({ outcome }) => outcome === 'connected' || outcome === 'updated';

function readStore(file, fn) {
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
  try {
    return fn({ db });
  } finally {
    db.close();
  }
}

function writeStore(file, fn) {
  const store = openStore(file, { create: false });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

const setUpAgain = (harness) =>
  `setup has not finished for ${harness}; ask your agent to finish setting it up, then ${AGAIN}`;
const rotateAgain = (harness) =>
  `key rotation has not finished for ${harness}; ask your agent to finish rotating keys, then ${AGAIN}`;

// One harness as its own files say now: what a pair needs, or { left, why }
// when it is left out.
function load(harness, home) {
  const dir = heyfleetDir(harness, { home });
  const notSetUp = { harness, left: 'setup', why: setUpAgain(harness) };
  let identity = null;
  try {
    identity = readIdentity(dir);
  } catch {
    // Damaged: as good as missing here.
  }
  const { config } = readConfig(dir);
  const { messagesTopic, directoryTopic, problems } = topicsFromConfig(config);
  const file = path.join(dir, STORE_FILE);
  if (!identity || problems.length > 0 || typeof config.account !== 'string' || !config.account || !fs.existsSync(file)) {
    return notSetUp;
  }
  if (!validProject(config.project)) {
    const hasRawProject = config.project !== undefined && config.project !== null && config.project !== '';
    return hasRawProject
      ? {
          harness,
          left: 'setup',
          why: `config.json has an invalid Google Cloud project ID for ${harness}; ask your agent to update the project in setup, then ${AGAIN}`,
        }
      : notSetUp;
  }
  try {
    const keys = cardKeys(identity);
    const code = friendCode({ id: identity.id, ...keys });
    const { rotating, same } = readStore(file, (store) => ({
      rotating: rotationPending(store),
      same: recordedCard(store.db, { code, config, harness }).same,
    }));
    if (rotating) return { harness, left: 'rotation', why: rotateAgain(harness) };
    if (!same) return notSetUp;
    return {
      harness,
      file,
      id: identity.id,
      keys,
      code,
      address: `${config.person}/${config.machine}/${harness}`,
      network: JSON.stringify([config.project, messagesTopic, directoryTopic]),
    };
  } catch {
    return {
      harness,
      left: 'unreadable',
      why: `its store could not be read; ask your agent to check Heyfleet's status for ${appNameFor(harness) ?? harness}`,
    };
  }
}

// A side that is left out has none of these, so it differs too.
const sameSide = (a, b) => ['code', 'address', 'network'].every((k) => a[k] === b[k]);

// Every harness that has a folder: those left out, and the pairs of the rest.
function loadAll(home) {
  const sides = HARNESSES.filter((h) => fs.existsSync(heyfleetDir(h, { home }))).map((h) => load(h, home));
  const names = sides.filter((side) => !side.left).map((side) => side.harness);
  return {
    left: sides
      .filter((side) => side.left)
      .map(({ harness, left, why }) => ({ harness, reason: left, text: `${harness}: left out: ${why}` })),
    pairs: names.flatMap((a, i) => names.slice(i + 1).map((b) => [a, b])),
  };
}

const WHY = {
  'rotation-pending': (mine) => rotateAgain(mine.harness),
  removed: (mine, peer) =>
    `${mine.harness} removed ${peer.harness}; adding ${peer.harness}'s friend code in ${mine.harness} connects them again`,
  'address-taken': (mine, peer, { code }) =>
    `${mine.harness} has another friend at the address of ${peer.harness}; remove friend code ${code} in ${mine.harness}, then ${AGAIN}`,
};

// What a side says that stops the pair, or null.
const stopped = (mine, peer, result) =>
  WHY[result.outcome]
    ? { outcome: 'skipped', reason: result.outcome, why: WHY[result.outcome](mine, peer, result) }
    : null;

// A pair with a side that is not fit to connect, or null.
function unfit(a, b) {
  const side = [a, b].find(({ left }) => left);
  if (side?.left === 'unreadable') return { outcome: 'failed', why: `${side.harness}: ${side.why}` };
  if (side) return { outcome: 'skipped', reason: side.left === 'rotation' ? 'rotation-pending' : side.left, why: side.why };
  if (a.network !== b.network) {
    return { outcome: 'skipped', reason: 'different-project-or-topics', why: 'they use different Google projects or topics' };
  }
  return null;
}

// What the pair needs, from both stores: the first row of the table in
// docs/design.md that fits either side. 'moved' when a side changed meanwhile.
function look(names, home, now) {
  const [a, b] = names.map((name) => load(name, home));
  const no = unfit(a, b);
  if (no) return no;
  const sides = [[a, b], [b, a]].map(([mine, peer]) => ({
    mine,
    peer,
    result: readStore(mine.file, (store) => connectOutcome(store, peer, { now })),
  }));
  if (![a, b].every((side) => sameSide(side, load(side.harness, home)))) return { outcome: 'moved' };
  for (const reason of Object.keys(WHY)) {
    const side = sides.find(({ result }) => result.outcome === reason);
    if (side) return stopped(side.mine, side.peer, side.result);
  }
  const outcomes = sides.map(({ result }) => result.outcome);
  if (outcomes.every((outcome) => outcome === 'already-friends')) return { outcome: 'already-friends' };
  return { outcome: outcomes.includes('connected') ? 'connected' : 'updated', sides: [a, b] };
}

// Writes both sides, one after the other. Each reads both identities again
// inside its transaction and writes nothing when they no longer fit: the next
// look says why. Returns what stops the pair, or null.
function writePair([a, b], home, now) {
  for (const [mine, peer] of [[a, b], [b, a]]) {
    const fresh = () => {
      const them = load(peer.harness, home);
      return unfit(load(mine.harness, home), them) ? null : them;
    };
    const stop = stopped(mine, peer, writeStore(mine.file, (store) => connectFriend(store, { peer: fresh, now: now() })));
    if (stop) return stop;
  }
  return null;
}

function connectPair(names, home, now) {
  let done = null;
  for (let tries = 0; ; tries += 1) {
    // After a write this is the last look: both sides must hold what is current.
    const found = look(names, home, now());
    if (found.outcome === 'already-friends') return done ?? found;
    if (found.outcome !== 'moved' && !writes(found)) return found;
    if (tries === TRIES) return { outcome: 'failed', why: `they kept changing; ${AGAIN}` };
    if (found.outcome === 'moved') continue;
    const stop = writePair(found.sides, home, now);
    if (stop) return stop;
    done ??= found;
  }
}

function report(names, { outcome, reason, why }) {
  return {
    harnesses: names,
    outcome,
    ...(reason ? { reason } : {}),
    text: outcome === 'already-friends' ? null : `${names.join(' and ')}: ${outcome}${why ? `: ${why}` : ''}`,
  };
}

export function connect({ home, now = Date.now } = {}) {
  const { left, pairs } = loadAll(home);
  const done = pairs.map((names) => {
    try {
      return report(names, connectPair(names, home, now));
    } catch {
      return report(names, { outcome: 'failed', why: `a store could not be read or written; ${AGAIN}` });
    }
  });
  const ok = done.every((p) => p.outcome !== 'failed') && left.every((l) => l.reason !== 'unreadable');
  return { ok, pairs: done, left };
}

// The counts of a run, as one line, and the line of each pair or identity that
// has something to say, failures marked: the same for the command and the tool.
export function connectReport({ pairs, left }) {
  const count = (outcome) => pairs.filter((p) => p.outcome === outcome).length;
  const counts =
    `${count('connected')} connected, ${count('updated')} updated, ${count('already-friends')} already friends, ` +
    `${count('skipped')} skipped, ${count('failed')} failed, ${left.length} left out`;
  const lines = [...pairs, ...left]
    .filter(({ text }) => text)
    .map(({ outcome, reason, text }) => ({ text, problem: outcome === 'failed' || reason === 'unreadable' }));
  return { counts, lines };
}

// How many pairs connect would connect or update now. Only reads; a pair that
// cannot be read does not count, and connect names it.
export function pairsToConnect({ home, now = Date.now } = {}) {
  return loadAll(home).pairs.filter((names) => {
    try {
      return writes(look(names, home, now()));
    } catch {
      return false;
    }
  }).length;
}
