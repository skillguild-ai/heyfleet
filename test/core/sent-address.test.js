// Tests of the addresses that a sent notice keeps (2026-12-25; spec message-delivery
// "Both sides keep a record": sender and receiver). `send` writes `toAddress` and
// `fromAddress` (person/machine/app of the time of sending) into the outbox row, for
// `heyfleet log`. They stay on this computer: what goes out is wire format v1 as before.
// How the log shows them: log.test.js. Written from the requirement, not from the code.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readLog } from '../../core/log.js';
import { open } from '../../core/seal.js';
import { decodeSigned } from '../../core/wire.js';
import { A, B, NOW, MINUTE, ACCOUNT_A, ADDRESS, hex, rawSigned } from './helpers/messages.js';
import { putCard, idText } from './helpers/peers.js';
import { KB_HOME, NO_CLEAR_ANSWER, world } from './helpers/read-report.js';
import { LONG, noticeRows, received } from './helpers/ends.js';

const T = { timeout: 30_000 };
const KEPT = { toAddress: ADDRESS.get(B), fromAddress: ADDRESS.get(A) };
const ELSEWHERE = 'owner/mac-c/orca/desk/home'; // a reply-to that is not the sender's own address

const keptIn = ({ payload }) => ({ toAddress: payload.toAddress, fromAddress: payload.fromAddress });

// Each way in which the real `send` writes a notice: { w, wire }, `wire` = the payload that must go out.
const WAYS = {
  'a job': async (t) => {
    const w = await world(t);
    await w.send({ to: `${ADDRESS.get(B)}/kb-b/review`, body: 'please check', reply_to: ELSEWHERE });
    return { w, wire: { fromBot: 'kb', toBot: 'kb-b', toChat: 'review', replyTo: ELSEWHERE, wake: true, body: 'please check' } };
  },
  'a notice for information': async (t) => {
    const w = await world(t);
    await w.send({ to: `${ADDRESS.get(B)}/kb-b`, body: 'all is well', fyi: true, reply_to: ELSEWHERE });
    return { w, wire: { fromBot: 'kb', toBot: 'kb-b', toChat: '', replyTo: ELSEWHERE, wake: false, body: 'all is well' } };
  },
  'the end of a job, as a notice to an older version': async (t) => {
    const { w, id } = await received(t, { takes: LONG });
    const out = await w.tools.send({ ends: id, outcome: 'done', body: 'all numbers are right' }, { chat: KB_HOME });
    assert.equal(out.status, 'published', out.text);
    const replyTo = `${ADDRESS.get(A)}/kb/home`;
    return { w, wire: { fromBot: 'kb', toBot: 'kb-b', toChat: 'home', replyTo, wake: false, body: 'done: all numbers are right' } };
  },
};

for (const [what, make] of Object.entries(WAYS)) {
  test(`${what}: its row keeps both addresses, without name and chat`, T, async (t) => {
    const { w } = await make(t);
    assert.deepEqual(noticeRows(w.store).map(keptIn), [KEPT]);
  });

  test(`${what}: the kept addresses do not go out`, T, async (t) => {
    const { w, wire } = await make(t);
    const [row] = noticeRows(w.store);
    assert.deepEqual(keptIn(row), KEPT, 'set-up: the row has what must stay here');
    const [message, ...more] = w.google.messages.filter((m) => m.attributes.k === 'notice');
    assert.equal(more.length, 0);

    // As the receiver opens it: a frame with the signed bytes, then the signatures and the account proof.
    const plaintext = Buffer.from(open(B.xwingSeed, message.attributes, message.data));
    const signed = plaintext.subarray(4, 4 + plaintext.readUInt32BE(0));
    assert.deepEqual({ ...decodeSigned(signed).payload }, wire);
    const { messageId, created, expires } = row.payload;
    const expected = rawSigned({ kind: 'notice', from: A.id, to: B.id, id: Buffer.from(messageId, 'hex'), created, expires, account: ACCOUNT_A, payload: wire });
    assert.equal(hex(signed), hex(expected), 'the signed bytes hold nothing else');
    const all = plaintext.toString('latin1') + JSON.stringify(message.attributes);
    for (const word of ['toAddress', 'fromAddress', KEPT.toAddress]) assert.ok(!all.includes(word), `${word} went out`);
    assert.equal(all.split(KEPT.fromAddress).length - 1, wire.replyTo.startsWith(KEPT.fromAddress) ? 1 : 0, 'the own address only as reply-to');
  });
}

test('a retry after both sides got another address keeps the addresses of the first sending, in its row and in the log', T, async (t) => {
  const w = await world(t);
  w.google.fail = NO_CLEAR_ANSWER;
  const { messageId } = await w.send({}, { status: 'unknown' });

  const [newTo, newFrom] = ['owner/new-b/codex', 'owner/new-a/claude-code'];
  w.time.now += MINUTE;
  putCard(w.store, B, { now: NOW, address: newTo });
  w.store.db.prepare('UPDATE friends SET address = ? WHERE id = ?').run(newTo, idText(B.id));
  w.google.fail = null;
  await w.send({ to: undefined, body: undefined, retry: messageId }, { tools: w.toolsWith({ address: newFrom }) });
  assert.deepEqual(noticeRows(w.store).map((row) => [row.payload.messageId, keptIn(row)]), [[messageId, KEPT], [messageId, KEPT]]);

  // A copy of the store where the log looks, beside the config.json with the new name.
  const home = path.join(w.s.dir, 'home');
  const dir = path.join(home, '.heyfleet', 'claude-code');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ v: 1, harness: 'claude-code', person: 'owner', machine: 'new-a' }));
  w.store.db.prepare('VACUUM INTO ?').run(path.join(dir, 'store.db'));
  const found = (filter) => readLog({ home, ...filter }).entries.map((entry) => [entry.id, entry.from, entry.to]);
  const shown = [[messageId, `${KEPT.fromAddress}/kb`, `${KEPT.toAddress}/kb-b`]];
  assert.deepEqual(found({}), shown);
  assert.deepEqual(found({ from: KEPT.fromAddress, to: KEPT.toAddress }), shown);
  assert.deepEqual([found({ from: newFrom }), found({ to: newTo })], [[], []]);
});
