// Shared helpers for the tests of "The end of a job travels back" (openspec
// message-delivery). Built on world() of read-report.js: one store, A's, that is
// the receiving side of a job (`received`) or the sending side (`handOver`).
// Not a test file (no .test.js suffix).

import assert from 'node:assert/strict';
import { allow } from '../../../core/allow.js';
import { makeCard, storeCard } from '../../../core/directory.js';
import { A, B, NOW, MINUTE, DAY, WEEK, ADDRESS, hex, makeMessage, notice } from './messages.js';
import { ACCOUNT, idText, rowsOfKind } from './peers.js';
import { sleep } from './procs.js';
import { KB_HOME, freshId, world } from './read-report.js';

export const JOBS = 'long,jobs'; // the words of a card whose side takes ends
export const LONG = 'long'; // a side that takes long texts and no end
export const OLD = null; // a card with no words: 500 characters at most

// The columns that a job got with its end (2026-12-24).
export const NEW_COLUMNS = ['read_at', 'start', 'start_at', 'ended', 'ended_at', 'result', 'removed'];
export const NOTHING = Object.fromEntries(NEW_COLUMNS.map((name) => [name, null]));

// The newest card of `who` on a store says `takes`.
export function cardSays(store, who, takes, { now = NOW - MINUTE } = {}) {
  const { card } = makeCard({ identity: who, address: ADDRESS.get(who), account: ACCOUNT.get(who), now, takes });
  assert.equal(storeCard(store, card).outcome, 'stored', 'set-up: the newer card is kept');
}

export const messageRow = (store, id) => {
  const row = store.db.prepare('SELECT * FROM messages WHERE message_id = ?').get(id);
  return row === undefined ? undefined : { ...row };
};
const pick = (row, names) => Object.fromEntries(names.map((name) => [name, row?.[name]]));
// What a row of `messages` or of `sent` says of the job: its state and the new columns.
export const recordOf = (row) => pick(row, ['state', ...NEW_COLUMNS]);

export const endRows = (store) => rowsOfKind(store, 'end');
export const noticeRows = (store) => rowsOfKind(store, 'notice');

// Every row of every table, to compare a store whole. Without `lease`, whose
// heartbeat moves by itself.
export function tables(store) {
  const names = store.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'lease' ORDER BY name`).all();
  return Object.fromEntries(names.map(({ name }) => [name, store.db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all().map((row) => ({ ...row }))]));
}
export const without = (all, ...names) => Object.fromEntries(Object.entries(all).filter(([name]) => !names.includes(name)));

// Until the mailroom has nothing left to do, so that only the call under test can
// change a table. inbox and send start it, and it goes on after they answer.
export async function settled(w) {
  const waiting = () => w.store.db.prepare(`SELECT count(*) AS n FROM outbox WHERE status = 'pending'`).get().n;
  for (let i = 0; i < 200 && waiting() > 0; i += 1) {
    await w.drain(); // gives 0 at once while another one runs
    if (waiting() > 0) await sleep(5);
  }
  assert.equal(waiting(), 0, 'set-up: the outbox is empty');
}

// The store refuses this, as a full disk would, until allow() is called.
export function forbid(store, what) {
  store.db.exec(`CREATE TRIGGER not_now BEFORE ${what} BEGIN SELECT RAISE(ABORT, 'the test forbids this write'); END`);
  return () => store.db.exec('DROP TRIGGER not_now');
}

// A pulled `end` from `from` to A for the job `jobId` (32 hex). The signed bytes
// are built by hand (rawSigned), not by the encoder under test.
export function endOf(jobId, {
  from = B, created = NOW, id = freshId(), outcome = 'done', start = 'waits', startAt = 0, result = 'all done', ...rest
} = {}) {
  return makeMessage({
    kind: 'end',
    from,
    to: A,
    id,
    created,
    expires: created + WEEK,
    account: ACCOUNT.get(from),
    payload: { notice: Buffer.from(jobId, 'hex'), outcome, start, startAt, result },
    raw: true,
    ackId: `ack-${hex(id)}`,
    ...rest,
  });
}

// ------------------------------------------------------------ the receiving side

// A's store with one job from B in it, for kb unless `over` says another: { w, id }.
// `takes` is what B's card says, `read` whether the chat has read the job.
// 2026-12-25: B is allowed in advance by default so `send({ ends, outcome: 'done' })`
// succeeds and reading does not queue a waiting notice in tests of ending jobs.
export const ALLOWED_AT = NOW - DAY;
export async function received(t, { takes = JOBS, read = true, allowed = true, over = {}, ...options } = {}) {
  const w = await world(t, { reporting: [], ...options });
  cardSays(w.store, B, takes);
  if (allowed) allow(w.store, { from: idText(B.id), name: '', now: ALLOWED_AT });
  const id = await arrives(w, over);
  if (read) await readIt(w, id);
  return { w, id };
}

// One more message for A: a job unless `wake: false` makes it one for information.
export async function arrives(w, over = {}) {
  const at = freshId();
  const m = notice({ id: at, ackId: `ack-${hex(at)}`, body: 'please check the numbers', wake: true, created: w.time.now - MINUTE, expires: w.time.now + DAY, ...over });
  const [result] = await w.receive([m]);
  assert.equal(result.result, 'stored', `set-up: it arrives (${result.reason})`);
  return m.idHex;
}

export async function readIt(w, id, chat = KB_HOME) {
  const out = await w.tools.inbox({ id }, { chat });
  assert.equal(out.notices.length, 1, `set-up: ${chat} reads the job`);
}

// ------------------------------------------------------------ the sending side

// Hands a job to B with the real tool, on a store where no mailroom runs; the id.
export async function handOver(tools, { chat, to = `${ADDRESS.get(B)}/kb-b`, body = 'please check the numbers', ...rest }) {
  const out = await tools.send({ to, body, ...rest }, { chat });
  assert.match(out.messageId ?? '', /^[0-9a-f]{32}$/, `set-up: the job is listed: ${out.text}`);
  return out.messageId;
}
