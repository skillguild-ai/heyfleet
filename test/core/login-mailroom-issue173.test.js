// Tests of a Google login that ran out, the mailroom's side:
// core/login.js and core/mailroom.js startMailroom({ loginTries, onLogin }).
//
// Requirement: openspec/specs/
//   message-delivery/spec.md "A Google login that ran out is shown" (all
//   scenarios).
//
// Stores and leases are real, in a scratch folder. Google is the in-memory fake
// behind a gate that plays "gcloud gives no token" (helpers/login-issue173.js),
// or the real Pub/Sub client with a stand-in for gcloud and a server on
// 127.0.0.1. The pauses after failed pulls are the real ones (1, 2, 4, 8 s), so
// the tests of this file run side by side.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { startMailroom } from '../../core/mailroom.js';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import { createTools } from '../../core/tools.js';
import { createPubSub } from '../../core/pubsub.js';
import { createTokenHelper } from '../../core/gcloud-tokens.js';
import { captureProcessVersion } from '../../core/version.js';
import { scratch, sleep, waitFor } from './helpers/procs.js';
import { A, B, NOW, ACCOUNT_A, certs } from './helpers/messages.js';
import { idText, befriendOn } from './helpers/peers.js';
import { fakeGoogle } from './helpers/google.js';
import { localGoogle, PROJECT } from './helpers/google-http.js';
import {
  LOGIN_KEY, PROBLEM, ENDED, STARTED, STEADY, NO_TOKENS, ACCOUNT, MARKER,
  loginKey, writeKey, removeKey, within, gated, standInGcloud,
} from './helpers/login-issue173.js';

const INBOX = `inbox-${idText(A.id)}`;
const DIR = `dir-${idText(A.id)}`;
// Only an upper limit: on 2026-12-22 a busy runner took more than 20 s for a step
// that is due after a few seconds.
const LONG = 60_000;
const T = { timeout: 180_000 };
const POSIX = { ...T, skip: process.platform === 'win32' ? 'the stand-in for gcloud is a shell script' : false };

const START = [PROBLEM, STARTED];
const END = [null, ENDED];

// One scratch store and a maker of mailrooms on it, each with a connection of
// its own, as another process has. All are stopped before the store is closed.
function world(t) {
  const rooms = [];
  t.after(() => Promise.all(rooms.map((r) => within(r.m.stop(), 5000, 'stop()').catch(() => {}))));
  const s = scratch(t, 'issue173-room-');
  const file = path.join(s.dir, 'store.db');
  const open = () => {
    const store = openStore(file);
    s.onCleanup(() => store.close());
    return store;
  };
  const store = open();
  const google = fakeGoogle({ emptyWaitMs: 10 });
  google.addSubscription(INBOX);
  google.addSubscription(DIR);

  // gate: see gated(). pubsub: another client instead of the gated fake.
  // logins: each onLogin call as [problem, line]; at: the inbox pulls tried by then.
  const make = ({ gate = () => false, hang, hooks, pubsub, ...over } = {}) => {
    const fake = google.client('room', hooks);
    const client = pubsub ?? gated(fake, gate, { hang });
    const room = { logins: [], at: [], errors: [], pubsub: client, atGoogle: fake.calls };
    room.m = startMailroom({
      store: open(),
      identity: A,
      project: PROJECT,
      address: 'owner/mac-a/claude-code',
      account: ACCOUNT_A,
      pubsub: client,
      tokens: NO_TOKENS,
      inboxSubscription: INBOX,
      directorySubscription: DIR,
      certs,
      clock: () => NOW,
      ...STEADY,
      loginTries: 2,
      onError: (e) => room.errors.push(e),
      onLogin: (...args) => {
        room.logins.push(args);
        room.at.push(client.count?.('pull', INBOX));
      },
      ...over,
    });
    room.inbox = () => client.count('pull', INBOX);
    rooms.push(room);
    return room;
  };

  // The tools of a chat that sends to B through this mailroom.
  const sender = (room) => {
    befriendOn(store, A, B);
    const tools = createTools({
      store, identity: A, address: 'owner/mac-a/claude-code', account: ACCOUNT_A,
      submitTimeoutMs: 10_000, pollMs: 10, clock: () => NOW, kick: () => room.m.kick(),
    });
    return (body) => tools.send({ from: 'kq-a', reply_to: 'owner/mac-a/claude-code/kq-a', to: 'owner/mac-b/codex/kq', body });
  };

  // Takes the lease from whoever holds it, and keeps it until release().
  const intruder = async () => {
    const lease = new Lease(open(), { holder: 'intruder', takeoverMs: 0, renewMs: 20 });
    s.onCleanup(() => lease.release());
    await waitFor(() => lease.tryAcquire() === true, { what: 'the intruder to take the lease' });
    return lease;
  };
  return { s, store, make, sender, intruder };
}

const calls = (room, n, what) => waitFor(() => room.logins.length >= n, { timeoutMs: LONG, what });
const inboxTries = (room, n) => waitFor(() => room.inbox() >= n, { timeoutMs: LONG, what: `${n} inbox pulls` });
const tokenErrors = (room) => room.errors.filter((e) => e?.name === 'TokenError').map((e) => e.message);

function nothingShown(room, store) {
  assert.deepEqual(room.logins, [], 'onLogin was not called');
  assert.equal(loginKey(store), null, 'no key in the store');
  assert.deepEqual(tokenErrors(room), [], 'no failed try reached onError');
}

// Six at a time: all 26 at once share one thread and one disk, and on a busy
// machine a test of 4 seconds took 20.
describe('a Google login that ran out: the mailroom', { concurrency: 6 }, () => {
  // -------------------------------------------------------- core/login.js

  test('core/login.js: the key, the sentence, and loginProblem while the key is there', T, async (t) => {
    const login = await import('../../core/login.js');
    const { store } = world(t);
    assert.equal(login.LOGIN_KEY, LOGIN_KEY);
    assert.equal(login.LOGIN_PROBLEM, PROBLEM);
    assert.equal(login.loginProblem(store), null);
    writeKey(store);
    assert.equal(login.loginProblem(store), PROBLEM);
    store.setState(LOGIN_KEY, '0');
    assert.equal(login.loginProblem(store), PROBLEM, 'only the presence of the key has a meaning');
    removeKey(store);
    assert.equal(login.loginProblem(store), null);
  });

  // -------------------------------------------------------- the start

  test('Login ran out overnight, with the default limit: four failed inbox pulls show nothing, the fifth starts the failure', T, async (t) => {
    const { store, make } = world(t);
    const room = make({ gate: () => true, loginTries: undefined });
    await inboxTries(room, 4); // after 0, 1, 3 and 7 s
    await sleep(1000);
    assert.equal(room.inbox(), 4);
    nothingShown(room, store);
    await waitFor(() => room.logins.length > 0, { timeoutMs: LONG, what: 'the start of the failure' });
    assert.deepEqual(room.logins, [START]);
    assert.deepEqual(room.at, [5], 'at the fifth inbox pull');
    assert.notEqual(loginKey(store), null, 'the key is in the store');
  });

  test('many more failed tries give no second line and nothing to onError; the key holds a time as text', T, async (t) => {
    const { store, make } = world(t);
    const room = make({ gate: () => true });
    await calls(room, 1, 'the start of the failure');
    assert.deepEqual(room.at, [2], 'loginTries inbox pulls');
    assert.match(String(loginKey(store)), /^\d{10,}$/);
    await inboxTries(room, 4); // two more, after 3 and 7 s; the directory fails as often
    await sleep(200);
    assert.deepEqual(room.logins, [START], 'one line');
    assert.deepEqual(room.errors, [], 'no TokenError from the inbox, the directory or the card');
    assert.notEqual(loginKey(store), null);
    assert.equal(room.m.state, 'active');
  });

  // -------------------------------------------------------- too few tries

  test('One gcloud call fails: a success in between starts the count again, so single failures never add up', T, async (t) => {
    const { store, make } = world(t);
    // Inbox pulls 1, 3, 5 get no token; the directory and the card never do, so
    // only the inbox pulls between them had one.
    const room = make({ gate: (op, name, n) => (name === INBOX ? n <= 5 && n % 2 === 1 : true) });
    await inboxTries(room, 8);
    nothingShown(room, store);
  });

  test('one gcloud run that the inbox, the directory and the card share is one try', POSIX, async (t) => {
    const { s, store, make } = world(t);
    const google = await localGoogle(t);
    const gcloud = standInGcloud(s.dir, 'fail', 'ok');
    const helper = createTokenHelper({ command: gcloud.command });
    let refused = 0;
    const tokens = {
      ...helper,
      accessToken: (args) =>
        helper.accessToken(args).catch((error) => {
          refused += 1;
          throw error;
        }),
    };
    const room = make({ pubsub: createPubSub({ project: PROJECT, account: ACCOUNT, tokens, endpoint: google.endpoint, attempts: 1 }) });
    await waitFor(() => google.count('pull') >= 4, { timeoutMs: LONG, what: 'pulls that reach Google' });
    assert.deepEqual(gcloud.runs(), ['fail', 'ok']);
    assert.ok(refused >= 2, `the failed run was shared by ${refused} requests`);
    nothingShown(room, store);
  });

  test('a request of another loop that has a token starts the count again: with the directory working, a failing inbox pull alone shows nothing', T, async (t) => {
    const { store, make } = world(t);
    const room = make({ gate: (op, name) => name === INBOX });
    await inboxTries(room, 3);
    await sleep(200);
    nothingShown(room, store);
  });

  test('failures of the directory pull, the card and sent notices never start it', T, async (t) => {
    const { store, make, sender } = world(t);
    // The inbox pull has its token and waits at Google, as a long poll does.
    const room = make({ gate: (op, name) => name !== INBOX, hang: INBOX });
    const send = sender(room);
    for (let n = 0; n < 3; n += 1) {
      const out = await send(`n ${n}`);
      assert.equal(out.reason, 'could not get a Google token');
      assert.equal(
        out.text,
        `not sent: could not get a Google token\nreceiver version: Heyfleet ${captureProcessVersion()} (unverified, as far as Heyfleet knows)\nid: ${out.messageId}`,
      );
    }
    await waitFor(() => room.pubsub.count('pull', DIR) >= 3, { timeoutMs: LONG, what: 'three directory pulls' });
    await sleep(200);
    assert.ok(room.pubsub.count('publish', 'directory') >= 1, 'the card was tried');
    assert.equal(room.inbox(), 1);
    nothingShown(room, store);
  });

  // -------------------------------------------------------- other errors

  test('an inbox pull that Google refuses is no failed login, reaches onError, and starts the count again', T, async (t) => {
    const { store, make } = world(t);
    // Inbox pulls: no token, HTTP 403, no token, then all well. The directory
    // and the card get no token, so only the 403 itself had one.
    const room = make({
      gate: (op, name, n) => (name === INBOX ? n === 1 || n === 3 : true),
      hooks: { pull: () => (room.inbox() === 2 ? Object.assign(new Error('HTTP 403'), { code: 'PERMISSION_DENIED' }) : null) },
    });
    await inboxTries(room, 5);
    assert.deepEqual(room.errors.map((e) => e.message), ['HTTP 403'], 'only the refusal');
    nothingShown(room, store);
  });

  for (const [what, code] of [['answers HTTP 403', 'PERMISSION_DENIED'], ['breaks the connection', 'NETWORK']]) {
    test(`Google cannot be reached with a working login: gcloud gives a token and Google ${what}`, POSIX, async (t) => {
      const { s, store, make } = world(t);
      let endpoint;
      if (code === 'PERMISSION_DENIED') {
        ({ endpoint } = await localGoogle(t, { handler: () => ({ status: 403, body: {} }) }));
      } else {
        const server = net.createServer((socket) => socket.destroy());
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        t.after(() => new Promise((resolve) => server.close(resolve)));
        endpoint = `http://127.0.0.1:${server.address().port}`;
      }
      const tokens = createTokenHelper({ command: standInGcloud(s.dir, 'ok').command });
      const room = make({ pubsub: createPubSub({ project: PROJECT, account: ACCOUNT, tokens, endpoint, attempts: 1 }) });
      const inboxErrors = () => room.errors.filter((e) => e.message.includes(`pull ${INBOX}`));
      await waitFor(() => inboxErrors().length >= 3, { timeoutMs: LONG, what: 'three failed inbox pulls in onError' });
      for (const error of room.errors) assert.equal(error.code, code, error.message);
      nothingShown(room, store);
    });
  }

  test('while the login counts as failed, a request that has a token but fails at Google ends it', POSIX, async (t) => {
    const { s, store, make } = world(t);
    const google = await localGoogle(t, { handler: () => ({ status: 403, body: {} }) });
    const gcloud = standInGcloud(s.dir, 'fail');
    const tokens = createTokenHelper({ command: gcloud.command });
    const room = make({ pubsub: createPubSub({ project: PROJECT, account: ACCOUNT, tokens, endpoint: google.endpoint, attempts: 1 }) });
    await calls(room, 1, 'the start of the failure');
    assert.notEqual(loginKey(store), null);
    assert.equal(google.requests.length, 0, 'nothing reached Google without a token');
    gcloud.say('ok');
    await calls(room, 2, 'the end of the failure');
    assert.deepEqual(room.logins, [START, END]);
    assert.equal(loginKey(store), null, 'the key is gone');
    await waitFor(() => room.errors.length > 0, { timeoutMs: LONG, what: 'the refusal in onError' });
    assert.ok(room.errors.every((e) => e.code === 'PERMISSION_DENIED'), room.errors.map((e) => e.message).join('; '));
  });

  // -------------------------------------------------------- the end

  test('Login works again: it ends by itself with one line, and can start and end again, with one line each', T, async (t) => {
    const { store, make } = world(t);
    let out = true;
    const room = make({ gate: () => out });
    await calls(room, 1, 'the first start');
    assert.notEqual(loginKey(store), null);
    out = false;
    await calls(room, 2, 'the first end');
    await waitFor(() => loginKey(store) === null, { what: 'the key to go' });
    const before = room.inbox();
    await inboxTries(room, before + 3); // more pulls that work say nothing
    assert.deepEqual(room.logins, [START, END]);
    out = true;
    await calls(room, 3, 'the second start');
    await waitFor(() => loginKey(store) !== null, { what: 'the key to be back' });
    assert.ok(room.at[2] - room.at[1] >= 2, 'again after loginTries pulls, not at the first');
    out = false;
    await calls(room, 4, 'the second end');
    await waitFor(() => loginKey(store) === null, { what: 'the key to go again' });
    await sleep(200);
    assert.deepEqual(room.logins, [START, END, START, END]);
    assert.deepEqual(room.errors, []);
  });

  test('a sent notice that has a token ends it, while every pull still fails', T, async (t) => {
    const { store, make, sender } = world(t);
    let out = true;
    const room = make({ gate: (op) => op === 'pull' || out });
    const send = sender(room);
    await calls(room, 1, 'the start');
    out = false;
    const sent = await send('hello');
    assert.equal(sent.status, 'published', sent.text);
    assert.deepEqual(room.logins, [START, END]);
    assert.equal(loginKey(store), null);
  });

  test('a directory pull that has a token ends it, while the inbox pull still fails', T, async (t) => {
    const { store, make } = world(t);
    let out = true;
    const room = make({ gate: (op, name) => name === INBOX || out });
    await calls(room, 1, 'the start');
    out = false; // the directory works from here on, the inbox pull does not
    await calls(room, 2, 'the end');
    await sleep(200);
    assert.deepEqual(room.logins, [START, END]);
    assert.equal(loginKey(store), null);
  });

  test('an onLogin that throws stops nothing: the key comes and goes, and the pulls go on', T, async (t) => {
    const { store, make } = world(t);
    let out = true;
    const told = [];
    const room = make({
      gate: () => out,
      onLogin: (...args) => {
        told.push(args);
        throw new Error('the caller broke');
      },
    });
    await waitFor(() => told.length === 1, { timeoutMs: LONG, what: 'the start' });
    await waitFor(() => loginKey(store) !== null, { what: 'the key' });
    out = false;
    await waitFor(() => told.length === 2, { timeoutMs: LONG, what: 'the end' });
    await waitFor(() => loginKey(store) === null, { what: 'the key to go' });
    const before = room.inbox();
    await inboxTries(room, before + 5);
    assert.deepEqual(told, [START, END]);
    assert.equal(room.m.state, 'active');
    assert.equal(room.atGoogle.length, room.pubsub.withToken, 'each request that had a token went out, the one that ended the failure too');
  });

  // -------------------------------------------------------- more than one mailroom

  test('the key outlives the mailroom that wrote it; the next one ends it at its first request with a token, with one line', T, async (t) => {
    const { store, make } = world(t);
    const one = make({ gate: () => true, onLogin: undefined }); // no callback: the key comes all the same
    await waitFor(() => loginKey(store) !== null, { timeoutMs: LONG, what: 'the key' });
    await within(one.m.stop(), 5000, 'stop()');
    assert.notEqual(loginKey(store), null, 'still there after its mailroom stopped');
    const two = make();
    await calls(two, 1, 'the end, said by the second');
    await inboxTries(two, 4);
    assert.deepEqual(two.logins, [END]);
    assert.equal(loginKey(store), null);
  });

  test('a mailroom that starts while the login counts as failed says it once, at its first failed try, and once when it ends', T, async (t) => {
    const { store, make } = world(t);
    writeKey(store);
    let out = true;
    const room = make({ gate: () => out, loginTries: 5 });
    await calls(room, 1, 'the line at its first failed try');
    assert.deepEqual(room.at, [1], 'the first inbox pull, long before loginTries');
    await inboxTries(room, 3);
    await sleep(200);
    assert.deepEqual(room.logins, [START]);
    assert.deepEqual(room.errors, []);
    assert.notEqual(loginKey(store), null);
    out = false;
    await calls(room, 2, 'the end');
    await waitFor(() => loginKey(store) === null, { what: 'the key to go' });
    assert.deepEqual(room.logins, [START, END]);
  });

  test('a mailroom that lost the lease while the login failed, and gets it back after another one ended the failure, says the end and notices a new failure', T, async (t) => {
    const { store, make, intruder } = world(t);
    let out = true;
    const room = make({ gate: () => out });
    await calls(room, 1, 'the start');
    const other = await intruder();
    await waitFor(() => room.m.state === 'standby', { what: 'standby' });
    removeKey(store); // the other mailroom had a token
    out = false;
    other.release();
    const before = room.inbox();
    await inboxTries(room, before + 3);
    assert.deepEqual(room.logins, [START, END], 'the caller hears that it is over');
    out = true;
    await calls(room, 3, 'the new failure');
    assert.deepEqual(room.logins, [START, END, START]);
    await waitFor(() => loginKey(store) !== null, { what: 'the key to be written again' });
  });

  test('the same, with the login failing again before that mailroom ever had a token: the key is written again', T, async (t) => {
    const { store, make, intruder } = world(t);
    const room = make({ gate: () => true });
    await calls(room, 1, 'the start');
    const other = await intruder();
    await waitFor(() => room.m.state === 'standby', { what: 'standby' });
    removeKey(store);
    other.release();
    await waitFor(() => loginKey(store) !== null, { timeoutMs: LONG, what: 'the key to be written again' });
    await sleep(200);
    assert.deepEqual(room.logins.at(-1), START, 'the last word is the failure');
    assert.deepEqual(room.errors, []);
  });

  test('tries counted before the lease was lost do not count after it is back: only loginTries failed pulls of the new run start the failure', T, async (t) => {
    const { store, make, intruder } = world(t);
    const room = make({ gate: () => true, loginTries: 3 });
    await inboxTries(room, 2); // one short of the limit
    const other = await intruder();
    await waitFor(() => room.m.state === 'standby', { what: 'standby' });
    assert.equal(room.inbox(), 2, 'set-up: two failed pulls before the lease was lost');
    nothingShown(room, store);
    other.release();
    await inboxTries(room, 3);
    await sleep(200);
    nothingShown(room, store); // the third pull in all is the first of the new run
    await calls(room, 1, 'the start of the failure');
    assert.deepEqual(room.at, [5], 'at the third failed pull of the new run');
    assert.deepEqual(room.logins, [START]);
    assert.notEqual(loginKey(store), null);
  });

  test('without the lease the key is neither written nor removed: a gcloud run that ends after the lease was lost changes nothing', T, async (t) => {
    for (const failed of [false, true]) {
      const { store, make, intruder } = world(t);
      if (failed) writeKey(store);
      const waiting = Promise.withResolvers();
      t.after(() => waiting.resolve(true));
      // Not failed yet: inbox pull 1 fails, and pull 2 would start the failure,
      // but its gcloud run ends late, without a token. Failed: the first run of
      // all ends late, with a token.
      const room = make({ gate: (op, name, n) => (!failed && name === INBOX && n === 1 ? true : waiting.promise) });
      await inboxTries(room, failed ? 1 : 2);
      const key = loginKey(store);
      await intruder();
      await waitFor(() => !room.m.lease.held, { what: 'the mailroom to lose the lease' });
      waiting.resolve(!failed);
      await waitFor(() => room.m.state === 'standby', { what: 'standby' });
      await sleep(100);
      assert.equal(loginKey(store), key, failed ? 'the key stays' : 'no key is written');
      assert.deepEqual(room.logins, [], failed ? 'no end is told' : 'no start is told');
    }
  });

  // In the next three the mailroom's renewal timer never runs, so it still takes
  // the lease for its own when its waiting token lookup ends.
  const UNAWARE = { renewMs: 600_000 };

  test('a lookup without a token that ends after another holder took the lease and wrote the key: no onLogin, and the key stays', T, async (t) => {
    const { store, make, intruder } = world(t);
    const waiting = Promise.withResolvers();
    t.after(() => waiting.resolve(true));
    const room = make({ gate: () => waiting.promise, ...UNAWARE });
    await waitFor(() => room.inbox() === 1 && room.pubsub.count('pull', DIR) === 1, { what: 'the waiting lookups' });
    await intruder();
    writeKey(store);
    const key = loginKey(store);
    assert.equal(room.m.lease.held, true, 'set-up: it has not noticed');
    waiting.resolve(true);
    await waitFor(() => room.m.state === 'standby', { timeoutMs: LONG, what: 'standby' });
    assert.deepEqual(room.logins, [], 'the start is the new holder\'s to tell');
    assert.equal(loginKey(store), key);
  });

  test('a lookup with a token that ends after another holder took the lease and removed the key: no end is told, and the key stays away', T, async (t) => {
    const { store, make, intruder } = world(t);
    const waiting = Promise.withResolvers();
    t.after(() => waiting.resolve(true));
    // Pulls 1 and 2 of the inbox and the directory fail, and pulls 3 wait.
    const room = make({ gate: (op, name, n) => (op !== 'pull' || n <= 2 ? true : waiting.promise), ...UNAWARE });
    await calls(room, 1, 'the start');
    await waitFor(() => room.inbox() === 3 && room.pubsub.count('pull', DIR) === 3, { timeoutMs: LONG, what: 'the waiting lookups' });
    await intruder();
    removeKey(store);
    assert.equal(room.m.lease.held, true, 'set-up: it has not noticed');
    waiting.resolve(false);
    await waitFor(() => room.m.state === 'standby', { timeoutMs: LONG, what: 'standby' });
    await sleep(100);
    assert.deepEqual(room.logins, [START], 'no end from a mailroom without the lease');
    assert.equal(loginKey(store), null);
  });

  for (const real of [false, true]) {
    test(`no request reaches Google when the lease is lost while its token is fetched: pulls, the card and a sent notice, with ${real ? 'the real client' : 'a client that heeds only the guard'}`, T, async (t) => {
      const { make, sender, intruder } = world(t);
      const google = await localGoogle(t);
      const waiting = Promise.withResolvers();
      t.after(() => waiting.resolve(false));
      let asked = 0;
      const lookup = () => {
        asked += 1;
        return waiting.promise; // false: there is a token
      };
      const tokens = { accessToken: async () => ((await lookup()) ? null : 'stand-in-token') };
      const pubsub = real ? createPubSub({ project: PROJECT, account: ACCOUNT, tokens, endpoint: google.endpoint, attempts: 1 }) : undefined;
      const room = make({ gate: lookup, pubsub, ...UNAWARE });
      const reached = () => (real ? google.requests : room.atGoogle).map((r) => r.op);
      const sending = sender(room)('hello');
      sending.catch(() => {});
      await waitFor(() => asked === 4, { what: 'the lookups for the inbox, the directory, the card and the notice' });
      const other = await intruder();
      assert.equal(room.m.lease.held, true, 'set-up: it has not noticed, and every check before the lookup has passed');
      waiting.resolve(false);
      await waitFor(() => room.m.state === 'standby', { timeoutMs: LONG, what: 'standby' });
      await sleep(200);
      assert.deepEqual(reached(), []);
      // With the lease back the notice goes out, so there was a request to stop.
      other.release();
      const sent = await sending;
      assert.equal(sent.status, 'published', sent.text);
      assert.ok(reached().includes('publish') && reached().includes('pull'));
    });
  }

  // -------------------------------------------------------- what the texts hold

  test('with a stand-in gcloud that prints the account and more, neither onLogin nor the store gets any of it, and each TokenError counts, whatever its reason', POSIX, async (t) => {
    const { s, store, make } = world(t);
    const google = await localGoogle(t);
    const gcloud = standInGcloud(s.dir, 'fail');
    const shown = spawnSync(gcloud.command, [`--account=${ACCOUNT}`], { encoding: 'utf8', timeout: 10_000 });
    for (const out of [shown.stdout, shown.stderr]) assert.ok(out.includes(MARKER) && out.includes(ACCOUNT), 'set-up: it prints both');
    gcloud.say('fail', 'garbage'); // exit 1, then exit 0 with nothing usable
    const tokens = createTokenHelper({ command: gcloud.command });
    const room = make({
      account: ACCOUNT,
      pubsub: createPubSub({ project: PROJECT, account: ACCOUNT, tokens, endpoint: google.endpoint, attempts: 1 }),
    });
    await calls(room, 1, 'the start');
    assert.deepEqual(room.logins, [[PROBLEM, `${PROBLEM} (gcloud config config-helper printed no readable credential)`]]);
    const state = JSON.stringify(store.db.prepare('SELECT * FROM state').all().filter((row) => row.key === LOGIN_KEY));
    gcloud.say('ok');
    await calls(room, 2, 'the end');
    assert.deepEqual(room.logins[1], END);
    for (const text of [state, JSON.stringify(room.logins), room.errors.map(String).join('\n')]) {
      assert.ok(!text.includes(MARKER), `nothing gcloud printed: ${text}`);
      assert.ok(!text.includes(ACCOUNT), `no account: ${text}`);
    }
  });
});
