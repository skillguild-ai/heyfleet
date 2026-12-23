// One set-up home for any of the five apps, for tests of what an app says when
// something fails. Not a test file (no .test.js suffix).
//
// The home holds identity A, for which test/core/helpers/messages.js seals its
// notices, and B is a friend. The account and the folder are ones that no line
// may show.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setChat } from '../../core/chats.js';
import { idText } from '../../core/friends.js';
import { Lease } from '../../core/lease.js';
import { receiveBatch } from '../../core/receive.js';
import { openStore } from '../../core/store.js';
import { fakeGoogle } from '../core/helpers/google.js';
import { A, B, ACCOUNT_B, DAY, HOUR, JWK, MINUTE, SUBSCRIPTION, befriend, certs, fakePubSub, hex, makeToken, notice, storeCardOf } from '../core/helpers/messages.js';
import { repoRoot } from '../core/helpers/procs.js';

export const ACCOUNT = 'someone.private@example.com';
export const TOKEN = 'ya29.FAKE-access-token-0123456789';
export const NOTICE = 'the notice text that only its reader may see';
export const QUOTE = `${NOTICE} / ${ACCOUNT} / ${TOKEN}`;
export const INBOX = SUBSCRIPTION;

export function appHome(s, harness) {
  const home = path.join(s.dir, 'private-home');
  const dir = path.join(home, '.heyfleet', harness);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const identity = { v: 1, id: hex(A.id), xwingSeed: hex(A.xwingSeed), ed25519Seed: hex(A.ed25519Seed), mldsaSeed: hex(A.mldsaSeed) };
  fs.writeFileSync(path.join(dir, 'identity.json'), `${JSON.stringify(identity)}\n`, { mode: 0o600 });
  const config = { v: 1, harness, person: 'owner', machine: 'mac-a', project: 'heyfleet-test', account: ACCOUNT, robot: null };
  fs.writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify(config)}\n`, { mode: 0o600 });

  const store = openStore(path.join(dir, 'store.db'));
  s.onCleanup(() => store.close());
  const base = Date.now() - MINUTE;
  storeCardOf(store, B, { now: base - DAY });
  befriend(store, B, { now: base - DAY, card: false });

  // What Google delivers again and again comes back fast here.
  const google = fakeGoogle({ emptyWaitMs: 10, redeliverMs: 40 });
  google.addSubscription(INBOX);
  google.addSubscription(`dir-${idText(A.id)}`);

  // With a token, so that the receiver asks for Google's public keys.
  const make = (n) =>
    notice({ n, body: NOTICE, created: base + n, expires: base + HOUR, token: (signed) => makeToken({ signed, email: ACCOUNT_B, iatMs: base, expMs: base + HOUR }) });

  return {
    home, dir, store, google,
    stateOf: (id) => store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(id)?.state ?? null,
    // Nothing of the inbox is left at Google.
    inboxEmpty: () => google.queued(INBOX) + google.outstanding(INBOX) === 0,
    async publish(n) {
      const m = make(n);
      await google.client('sender').publish('messages', [{ data: m.pulled.data, attributes: m.pulled.attributes }]);
      return m.idHex;
    },
    // A chat that is the bot kb, with one unread notice.
    async chatWithNotice(chat, n) {
      assert.equal(setChat(store, { chat, bot: 'kb', name: 'home' }).status, 'set', 'set-up: the chat has a name');
      const lease = new Lease(store, { holder: 'seed', renewMs: 60_000 });
      assert.equal(lease.tryAcquire(), true, 'set-up: the seed lease is taken');
      const out = await receiveBatch({ lease, pubsub: fakePubSub(), subscription: INBOX, identity: A, batch: [make(n).pulled], now: Date.now(), certs });
      lease.release();
      assert.deepEqual(out.results.map((r) => r.result), ['stored'], 'set-up: the notice is stored');
    },
    // Each write to the table fails, with a message that quotes what no line may show.
    breakWrites: (table) => store.db.exec(`CREATE TRIGGER broken_${table} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, '${QUOTE}'); END`),
    repairWrites: (table) => store.db.exec(`DROP TRIGGER broken_${table}`),
  };
}

// The words of SQLite for such a failure.
export const BROKEN_WRITE = 'store.db: constraint failed';

// Google's public keys as the app itself gets them: googleCerts of the app's
// own core over a fetch that fails until repair().
export async function brokenCerts(harness, home) {
  const { googleCerts } = await import(pathToFileURL(path.join(repoRoot, 'plugins', harness, 'core', 'account-proof.js')).href);
  let broken = true;
  let tries = 0;
  const fetch = async () => {
    if (!broken) return new Response(JSON.stringify({ keys: [JWK] }));
    tries += 1;
    throw new TypeError(`fetch failed: ${QUOTE} in ${home}`, { cause: new Error(QUOTE) });
  };
  return { certs: googleCerts({ fetch }), tries: () => tries, repair: () => { broken = false; } };
}

// Counts the transactions under this lease that fail in SQLite. The mailroom
// and the waker of a server share its lease.
export function countBrokenCommits(lease) {
  const commit = lease.commit.bind(lease);
  let count = 0;
  lease.commit = (fn) => {
    try {
      return commit(fn);
    } catch (error) {
      if (error?.code === 'ERR_SQLITE_ERROR') count += 1;
      throw error;
    }
  };
  return () => count;
}

export function assertNothingPrivate(line, home) {
  for (const secret of [NOTICE, ACCOUNT, TOKEN, 'ya29.', home, 'private-home', '.heyfleet']) {
    assert.ok(!line.includes(secret), `must not hold "${secret}": ${line}`);
  }
}
