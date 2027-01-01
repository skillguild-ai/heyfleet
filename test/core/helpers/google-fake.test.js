// Tests for the empty pull of the in-memory Pub/Sub fake, fakeGoogle({
// emptyWaitMs, emptyWait }) in google.js. With emptyWait given, an empty pull
// awaits emptyWait({ subscription, ms, signal }) instead of a sleep, then looks
// at the queue again; without it, it sleeps emptyWaitMs on this process's
// setTimeout, as before. A pull that finds messages does not wait. Written
// from the requirement and the public interface, before the code (2027-01-01).
//
// Node's setTimeout is put on the mock clock in each test, so a pull that
// sleeps on it never ends unless the test ticks it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeGoogle } from './google.js';

// Captured before any test can mock timers.
const realSetImmediate = globalThis.setImmediate;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));
const turns = async (n) => {
  for (let i = 0; i < n; i++) await turn();
};

// A hang-safety bound for each test, never a verdict.
const T = { timeout: 30_000 };
const BUDGET = 20_000;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function watch(promise) {
  const w = { settled: false, ok: undefined, value: undefined, error: undefined };
  w.done = Promise.resolve(promise).then(
    (value) => Object.assign(w, { settled: true, ok: true, value }),
    (error) => Object.assign(w, { settled: true, ok: false, error }),
  );
  return w;
}

async function turnsUntil(done, limit = BUDGET) {
  for (let i = 0; i < limit && !done(); i++) await turn();
  return done();
}

async function within(promise, what, limit = BUDGET) {
  const w = watch(promise);
  await turnsUntil(() => w.settled, limit);
  assert.equal(w.settled, true, `${what} ended within ${limit} event-loop turns, with setTimeout held`);
  return w;
}

const holdSetTimeout = (t) => t.mock.timers.enable({ apis: ['setTimeout'] });

const send = (google, to, text) =>
  google.client('peer').publish('messages', [{ data: Buffer.from(text), attributes: { to } }]);

const texts = (pulled) => pulled.map((m) => Buffer.from(m.data).toString());

test('an empty pull awaits the injected emptyWait once, with the subscription, emptyWaitMs and the signal of the pull', T, async (t) => {
  holdSetTimeout(t);
  const waits = [];
  const google = fakeGoogle({
    emptyWaitMs: 35,
    emptyWait: (arg) => {
      waits.push(arg);
      return Promise.resolve();
    },
  });
  google.addSubscription('inbox-a');
  const client = google.client('room');
  const { signal } = new AbortController();

  const first = await within(client.pull('inbox-a', { signal }), 'the empty pull');
  assert.equal(first.ok, true, `the pull resolved: ${first.error}`);
  assert.deepEqual(first.value, []);
  assert.equal(waits.length, 1, 'emptyWait was called once for the empty pull');
  assert.equal(waits[0].subscription, 'inbox-a');
  assert.equal(waits[0].ms, 35);
  assert.equal(waits[0].signal, signal, 'the signal from the options of the pull');

  const second = await within(client.pull('inbox-a'), 'a second empty pull');
  assert.deepEqual(second.value, []);
  assert.equal(waits.length, 2, 'once per empty pull');
  assert.equal(waits[1].signal, undefined, 'a pull without a signal passes none');
});

test('a message published while the injected wait is held is returned once it is released', T, async (t) => {
  holdSetTimeout(t);
  const gates = [];
  const google = fakeGoogle({
    emptyWait: () => {
      const gate = deferred();
      gates.push(gate);
      return gate.promise;
    },
  });
  google.addSubscription('inbox-b');
  const w = watch(google.client('room').pull('inbox-b'));
  await turnsUntil(() => gates.length === 1);
  assert.equal(gates.length, 1, 'the empty pull awaits emptyWait');
  await send(google, 'b', 'hello');
  await turns(500);
  assert.equal(w.settled, false, 'the pull waits while emptyWait is held');
  gates[0].resolve();
  await turnsUntil(() => w.settled);
  assert.equal(w.settled, true);
  assert.equal(w.ok, true, `the pull resolved: ${w.error}`);
  assert.deepEqual(texts(w.value), ['hello'], 'it looked at the queue again after the wait');
  assert.equal(google.queued('inbox-b'), 0);
  assert.equal(google.outstanding('inbox-b'), 1, 'pulled, not yet acknowledged');
});

test('after the injected wait, a pull returns at most 50 of what is queued', T, async (t) => {
  holdSetTimeout(t);
  const gate = deferred();
  const google = fakeGoogle({ emptyWait: () => gate.promise });
  google.addSubscription('inbox-c');
  const w = watch(google.client('room').pull('inbox-c'));
  await turns(50);
  for (let i = 0; i < 55; i++) await send(google, 'c', `m${i}`);
  gate.resolve();
  await turnsUntil(() => w.settled);
  assert.equal(w.settled, true, 'the pull ended once emptyWait was released');
  assert.equal(w.ok, true, `the pull resolved: ${w.error}`);
  assert.equal(w.value.length, 50);
  assert.equal(google.queued('inbox-c'), 5);
});

test('a pull that finds messages does not call the injected emptyWait', T, async (t) => {
  holdSetTimeout(t);
  let waits = 0;
  const google = fakeGoogle({
    emptyWait: () => {
      waits += 1;
      return new Promise(() => {}); // never ends: a call would hold the pull
    },
  });
  google.addSubscription('inbox-d');
  await send(google, 'd', 'queued first');
  const w = await within(google.client('room').pull('inbox-d'), 'the pull');
  assert.equal(w.ok, true, `the pull resolved: ${w.error}`);
  assert.deepEqual(texts(w.value), ['queued first']);
  assert.equal(waits, 0);
});

test("default: an empty pull sleeps emptyWaitMs on this process's setTimeout, looked up at the call", T, async (t) => {
  holdSetTimeout(t);
  const google = fakeGoogle({ emptyWaitMs: 40 });
  google.addSubscription('inbox-e');
  const w = watch(google.client('room').pull('inbox-e'));
  await turns(200);
  assert.equal(w.settled, false, 'the empty pull waits for the mock clock');
  await send(google, 'e', 'during the wait');
  t.mock.timers.tick(39);
  await turns(200);
  assert.equal(w.settled, false, 'not before emptyWaitMs has passed');
  t.mock.timers.tick(1);
  await turnsUntil(() => w.settled);
  assert.equal(w.settled, true, 'it ends once emptyWaitMs has passed on the mock clock');
  assert.equal(w.ok, true, `the pull resolved: ${w.error}`);
  assert.deepEqual(texts(w.value), ['during the wait']);
});

test('default: a pull that finds messages resolves without a tick', T, async (t) => {
  holdSetTimeout(t);
  const google = fakeGoogle({ emptyWaitMs: 40 });
  google.addSubscription('inbox-f');
  await send(google, 'f', 'ready');
  const w = await within(google.client('room').pull('inbox-f'), 'the pull');
  assert.equal(w.ok, true, `the pull resolved: ${w.error}`);
  assert.deepEqual(texts(w.value), ['ready']);
});
