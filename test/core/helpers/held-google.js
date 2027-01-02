// Time and the local Google for the two pull-abort test files. Not a test file
// (no .test.js suffix).
//
// No real time decides a result there (2027-01-01). holdTime() puts Date,
// setTimeout, setInterval and performance.now of this process on a clock that
// only the test moves (Node's mock timers), and with it the sleep that a module
// imports from node:timers/promises. Call it before a lease, a Pub/Sub client,
// a loop or a mailroom is made: the product looks its sleep up when it is made.
//
// fetch and the server on 127.0.0.1 are real, and the held clock does not drive
// them. So every fetch of the process is noted and paired with the request that
// the server got, and the clock stands still until each pair is at rest: over
// on both sides, or held open by the server on purpose. A wait with the clock
// still then fails by assertion as soon as all is at rest and what it waits for
// is not there, since nothing can bring it any more.
//
// No wait here is bounded by real time (2027-01-01). One for real work that
// never comes to an end is ended by the test's own timeout, which leaves the
// test cancelled, with no result. Node aborts t.signal then, and every loop here
// looks at it after each turn, so that none goes on and holds the process.

import assert from 'node:assert/strict';
import http from 'node:http';
import util from 'node:util';
import { syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';

// The real setImmediate and fetch, kept before a test puts others in place.
const realSetImmediate = setImmediate;
const realFetch = globalThis.fetch;
export const turn = () => new Promise((resolve) => realSetImmediate(resolve));

// Turns at rest after which the promise chains of the last event have run.
const REST_TURNS = 4;
// Turns at rest after which a wait with the clock still can never end.
const GIVE_UP_TURNS = 50;
// No sound part begins this many requests at one instant of the held clock: a
// loop that goes on without a pause does.
const CALLS_AT_ONE_INSTANT = 40;
// Teardown leaves what is still unsettled after this many steps of the test's
// clock with all at rest: a minute of it, longer than any pause of the product.
const DRAIN_STEP_MS = 250;
const DRAIN_STEPS = 240;
// How long the server holds a pull, on the test's clock. No passing run gets
// there.
const HOLD_PULL_MS = 18_000;
// The header that pairs a fetch with the request that the server got.
const CALL_HEADER = 'x-test-call';

// Origins of servers that are closed. A loop that a failed test left running
// stops at its next request to one, so that the process can end.
const closedOrigins = new Set();
const originOf = (url) => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};
const never = () => new Promise(() => {});
const fetchBetweenTests = (url, init) => (closedOrigins.has(originOf(url)) ? never() : realFetch(url, init));

// A signal for createPubSub's timeoutSignal that never fires: the deadline of
// one request would run on the real clock, which must decide nothing.
export const noDeadline = () => new AbortController().signal;

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function follow(promise) {
  const seen = { settled: false, ok: false, value: undefined, error: undefined };
  Promise.resolve(promise).then(
    (value) => Object.assign(seen, { settled: true, ok: true, value }),
    (error) => Object.assign(seen, { settled: true, error }),
  );
  return seen;
}

export function sendJson(res, status, body) {
  if (res.writableEnded || res.destroyed || res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function opOf(url) {
  const m = /:(publish|pull|acknowledge|seek)$/.exec(url.split('?')[0]);
  return m ? m[1] : 'other';
}

function subOf(url) {
  const m = /\/subscriptions\/([^/:?]+)/.exec(url);
  return m ? decodeURIComponent(m[1]) : null;
}

function topicOf(url) {
  const m = /\/topics\/([^/:?]+)/.exec(url);
  return m ? decodeURIComponent(m[1]) : null;
}

// fetch takes setTimeout and clearTimeout from the global at each call, and
// keeps some of its timers beyond a test. The mock's clear takes a timer of an
// earlier test's clock for one of its own, and removes whichever timer of this
// clock has the same place in line. So a clear of a timer that this clock did
// not make does nothing. Returns what puts the mock's own functions back.
function clearOwnTimersOnly() {
  const mocked = { setTimeout, setInterval, clearTimeout, clearInterval };
  const own = new WeakSet();
  for (const [set, clear] of [['setTimeout', 'clearTimeout'], ['setInterval', 'clearInterval']]) {
    globalThis[set] = (...args) => {
      const timer = mocked[set](...args);
      own.add(timer);
      return timer;
    };
    globalThis[clear] = (timer) => {
      if (own.has(timer)) mocked[clear](timer);
    };
  }
  return () => Object.assign(globalThis, mocked);
}

// Holds the clock of test t at `now` and notes every fetch; all is put back
// when the test ends. Call it after the test's scratch(), so that what scratch
// closes first still runs on this clock.
export function holdTime(t, now) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now });
  syncBuiltinESMExports();
  const restoreClears = clearOwnTimersOnly();
  t.mock.method(performance, 'now', () => Date.now());

  const calls = []; // every fetch, in the order they began
  const records = new Map(); // a fetch's id -> the request that the server got
  const servers = [];
  const h = {
    calls,
    // Called as each answer arrives, before the caller of fetch sees it.
    afterResponse: null,
  };

  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (closedOrigins.has(originOf(target)) && !servers.some((s) => target.startsWith(s.endpoint))) return never();
    const call = {
      id: String(calls.length + 1),
      op: opOf(target),
      sub: subOf(target),
      topic: topicOf(target),
      signal: init?.signal, // the very signal the client handed to fetch
      answered: false, // the status and headers are here
      reading: false, // the caller reads the body
      done: false, // nothing more comes of it
    };
    calls.push(call);
    const end = () => { call.done = true; };
    let res;
    try {
      res = await realFetch(url, { ...init, headers: { ...init?.headers, [CALL_HEADER]: call.id } });
    } catch (error) {
      end();
      throw error;
    }
    call.answered = true;
    h.afterResponse?.(call);
    if (!res.body) {
      end();
      return res;
    }
    const text = res.text.bind(res);
    res.text = () => {
      call.reading = true;
      return text().finally(end);
    };
    const cancel = res.body.cancel.bind(res.body);
    res.body.cancel = (reason) => cancel(reason).finally(end);
    return res;
  };

  // An answer whose body nobody takes: a caller reads or drops a body at once,
  // so a turn later nothing more is on its way for such a fetch.
  const unread = (call) => call.answered && !call.reading && !call.done && Boolean(records.get(call.id)?.closed);
  // At rest: over on both sides, or held open by the server, with the client as
  // far as the server has answered.
  const atRest = (call) => {
    const rec = records.get(call.id);
    if (call.done) return !rec || rec.closed;
    if (unread(call)) return true;
    return Boolean(rec) && rec.held && !rec.closed && !rec.res.writableEnded && call.answered === rec.res.headersSent;
  };
  const quiet = () => calls.every(atRest);
  const boundCalls = (from) => {
    if (calls.length - from > CALLS_AT_ONE_INSTANT) {
      assert.fail(`over ${CALLS_AT_ONE_INSTANT} requests with the test's clock standing still: a loop goes on without a pause`);
    }
  };

  // Lets all that is due at this instant run, real I/O included. The clock
  // stands still.
  h.settle = async () => {
    const from = calls.length;
    for (let rest = 0; rest < REST_TURNS;) {
      await turn();
      t.signal.throwIfAborted();
      boundCalls(from);
      rest = quiet() ? rest + 1 : 0;
    }
  };

  // Waits, with the clock standing still, until done().
  h.until = async (done, what) => {
    const from = calls.length;
    for (let rest = 0; !done();) {
      await turn();
      t.signal.throwIfAborted();
      boundCalls(from);
      if (done()) break;
      if (!quiet()) {
        rest = 0;
      } else if ((rest += 1) >= GIVE_UP_TURNS) {
        assert.fail(`${what}: not there, and nothing is on its way while the test's clock stands still`);
      }
    }
  };

  const ended = async (promise, what) => {
    const seen = follow(promise);
    await h.until(() => seen.settled, what);
    return seen;
  };
  const valueOf = (seen, what) => {
    if (seen.ok) return seen.value;
    if (seen.error instanceof assert.AssertionError) throw seen.error;
    return assert.fail(`${what}: rejected with ${util.inspect(seen.error)}`);
  };

  // The value of a promise that has to resolve with the clock not moved at all.
  h.result = async (promise, what) => valueOf(await ended(promise, what), what);

  // The error of a promise that has to reject with the clock not moved at all.
  h.rejection = async (promise, what) => {
    const seen = await ended(promise, what);
    assert.equal(seen.ok, false, `${what}: resolved, but had to be rejected`);
    return seen.error;
  };

  // The value of a promise that waits for real work that is no fetch, such as a
  // child process: nothing but the test's own timeout ends this wait early.
  h.external = async (promise, what) => {
    const seen = follow(promise);
    while (!seen.settled) {
      await turn();
      t.signal.throwIfAborted();
    }
    return valueOf(seen, what);
  };

  // Moves the clock by ms in steps of `step`, and settles after each one.
  h.advance = async (ms, step = 1) => {
    await h.settle();
    for (let left = ms; left > 0; left -= step) {
      t.mock.timers.tick(Math.min(step, left));
      await h.settle();
    }
  };

  // Runs what is due at this instant, such as a timer of 0 ms.
  h.runDue = async () => {
    await h.settle();
    t.mock.timers.tick(0);
    await h.settle();
  };

  // Moves the clock by 1 ms at a time, ms at most, until done().
  h.within = async (ms, done, what) => {
    await h.settle();
    for (let i = 0; i < ms && !done(); i += 1) await h.advance(1);
    assert.ok(done(), `${what}: not within ${ms} ms of the test's clock`);
  };

  // For teardown: lets what a test started come to an end, and never fails. The
  // clock runs on while all is at rest. A fetch under way and a child process
  // still running are real work: they are waited for, with no step counted. A
  // promise still unsettled after DRAIN_STEPS is left; no verdict rests on it.
  // Once the test's time is up nothing is waited for: its clock may be gone.
  h.drain = async (...promises) => {
    const seen = promises.map(follow);
    const pending = () => seen.some((s) => !s.settled) || calls.some((call) => !call.done && !unread(call));
    const working = () => !quiet() || process.getActiveResourcesInfo().includes('ProcessWrap');
    for (let steps = 0; !t.signal.aborted && steps < DRAIN_STEPS && pending();) {
      if (!working()) {
        t.mock.timers.tick(DRAIN_STEP_MS);
        steps += 1;
      }
      for (let i = 0; i < REST_TURNS; i += 1) await turn();
    }
  };

  // A Pub/Sub stand-in on 127.0.0.1:0. It notes every request and whether the
  // client cut it before the answer ended.
  h.google = async (handler) => {
    const requests = [];
    const openPulls = new Set();
    const sockets = new Set();
    let closed = false;

    const hold = (rec, res, ms = HOLD_PULL_MS) => {
      rec.held = true;
      const timer = setTimeout(() => sendJson(res, 200, {}), ms); // on the test's clock
      res.once('close', () => clearTimeout(timer));
    };

    const server = http.createServer((req, res) => {
      res.shouldKeepAlive = false; // one connection for each request
      res.sendDate = false; // Node keeps a real timer for the Date header
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        const op = opOf(req.url);
        const rec = {
          n: requests.length + 1,
          method: req.method,
          url: req.url,
          op,
          sub: subOf(req.url),
          topic: topicOf(req.url),
          headers: req.headers,
          body: bodyText,
          json: bodyText ? JSON.parse(bodyText) : undefined,
          res,
          held: false, // set while the server keeps the answer back on purpose
          abortedByClient: false,
          finished: false,
          closed: false,
        };
        requests.push(rec);
        records.set(req.headers[CALL_HEADER], rec);
        if (op === 'pull') openPulls.add(rec);
        res.once('finish', () => { rec.finished = true; });
        res.once('close', () => {
          rec.closed = true;
          if (!res.writableEnded) rec.abortedByClient = true;
          openPulls.delete(rec);
        });
        handler(rec, res, { hold, sendJson });
      });
    });
    // No timer of the server's own may end a connection.
    server.keepAliveTimeout = 0;
    server.headersTimeout = 0;
    server.requestTimeout = 0;
    server.on('connection', (s) => {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    closedOrigins.delete(endpoint); // the port can be one that an earlier server had

    const close = async () => {
      if (closed) return;
      closed = true;
      for (const s of sockets) s.destroy();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve()));
    };

    const google = {
      endpoint,
      requests,
      openPulls,
      close,
      pullsFor: (sub) => requests.filter((r) => r.op === 'pull' && r.sub === sub),
      openPullFor: (sub) => [...openPulls].find((r) => r.sub === sub) ?? null,
      publishesFor: (topic) => requests.filter((r) => r.op === 'publish' && r.topic === topic),
      acksFor: (sub) => requests.filter((r) => r.op === 'acknowledge' && r.sub === sub),
    };
    servers.push(google);
    return google;
  };

  t.after(async () => {
    try {
      for (const server of servers) await server.close();
      await h.drain();
    } finally {
      for (const server of servers) closedOrigins.add(server.endpoint);
      globalThis.fetch = fetchBetweenTests;
      restoreClears();
      t.mock.timers.reset();
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });

  return h;
}
