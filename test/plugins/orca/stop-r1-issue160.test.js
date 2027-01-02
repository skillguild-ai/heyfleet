// Tests of a stop during a card publish
// in the real spawned Orca mailroom child process (`plugins/orca/bin/mailroom.js`).
//
// Requirement:
//   With both inbox and directory pulls held open and a directory card publish
//   paused at a local HTTP server, stopping the real spawned
//   `plugins/orca/bin/mailroom.js` child process (via SIGTERM or stdin EOF)
//   releases the SQLite lease at once, aborts both held pulls at once, keeps
//   the process alive until the card publish finishes and receives the server's
//   200 reply, logs zero errors, and exits 0.
//
// All HTTP traffic stays on 127.0.0.1 (port 0) via a static --import preload in
// the test's scratch folder that puts the child's clock under IPC control so
// the full 250 ms card hold window and the < 5000 ms post-reply exit budget are
// driven deterministically with no real-time sleeps or wall-clock assertions
// (2027-01-02).

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import util from 'node:util';
import { openStore } from '../../../core/store.js';
import { idText } from '../../../core/friends.js';
import { scratch } from '../../core/helpers/procs.js';
import { MINUTE, NOW } from '../../core/helpers/messages.js';
import { deferred, follow, sendJson, turn } from '../../core/helpers/held-google.js';
import {
  A,
  KQ_ID,
  HOME_S,
  pluginDir,
  makeBotFolder,
  psOf,
  botHome,
  ownChat,
  orcaStore,
  leaseHolder,
  ORCA_COMMAND,
} from './helpers.js';

const POSIX = { skip: process.platform === 'win32' ? 'fake orca/gcloud are shell scripts' : false, timeout: 25_000 };
const INBOX_A = `inbox-${idText(A.id)}`;
const DIR_A = `dir-${idText(A.id)}`;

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

async function awaitEvent(t, promise, what = 'event') {
  const seen = follow(promise);
  while (!seen.settled) {
    await turn();
    t.signal.throwIfAborted();
  }
  if (!seen.ok) {
    if (seen.error instanceof assert.AssertionError) throw seen.error;
    assert.fail(`${what}: ${seen.error?.message ?? util.inspect(seen.error)}`);
  }
  return seen.value;
}

async function createChildHttpGoogle(t) {
  const requests = [];
  const openPulls = new Set();
  const sockets = new Set();
  const cardArrived = deferred();
  const cardGate = deferred();
  let closed = false;

  const server = http.createServer((req, res) => {
    res.sendDate = false;
    res.shouldKeepAlive = false;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const op = opOf(req.url);
      const rec = {
        op,
        url: req.url,
        sub: subOf(req.url),
        topic: topicOf(req.url),
        abortedByClient: false,
        finished: false,
        closed: false,
      };
      requests.push(rec);
      if (op === 'pull') openPulls.add(rec);
      res.once('finish', () => { rec.finished = true; });
      res.once('close', () => {
        rec.closed = true;
        if (!res.writableEnded) rec.abortedByClient = true;
        openPulls.delete(rec);
      });

      // Hold pull requests open indefinitely until aborted by client or close().
      if (op === 'pull') return;
      if (op === 'publish' && rec.topic === 'directory') {
        if (requests.filter((r) => r.op === 'publish' && r.topic === 'directory').length === 1) {
          cardArrived.resolve(rec);
          cardGate.promise.then(() => sendJson(res, 200, { messageIds: ['card-child-1'] }));
          return;
        }
        return sendJson(res, 200, { messageIds: ['card-child-extra'] });
      }
      sendJson(res, 200, {});
    });
  });

  server.keepAliveTimeout = 0;
  server.headersTimeout = 0;
  server.requestTimeout = 0;
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;

  const close = async () => {
    if (closed) return;
    closed = true;
    cardGate.resolve();
    for (const s of sockets) s.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
  };
  if (typeof t.onCleanup === 'function') t.onCleanup(close);
  else t.after(close);

  return {
    endpoint,
    requests,
    openPulls,
    cardArrived,
    cardGate,
    close,
    openPullFor: (sub) => [...openPulls].find((r) => r.sub === sub) ?? null,
    dirPublishes: () => requests.filter((r) => r.op === 'publish' && r.topic === 'directory'),
  };
}

// Static stand-in scripts and --import preload (zero dynamic interpolation):
// - fake orca reads ps.json beside itself;
// - fake gcloud returns a fixed far-future expiry;
// - redirect-pubsub.mjs installs an IPC-controlled simulated clock (including
//   AbortSignal.timeout and timers/promises setTimeout), clears positive
//   execFile timeouts on the fake tools, and rewrites Pub/Sub URLs to
//   TEST_PUBSUB_ENDPOINT (2027-01-02).
const FAKE_ORCA_SCRIPT = [
  '#!/bin/sh',
  'd="${0%/*}"',
  'case "$1" in',
  '  worktree) cat "$d/ps.json"; exit 0 ;;',
  '  *) echo \'{"ok":false,"error":{"code":"unknown"}}\'; exit 1 ;;',
  'esac',
  '',
].join('\n');

const FAKE_GCLOUD_SCRIPT = [
  '#!/bin/sh',
  'printf \'{"credential":{"access_token":"ya29.ORCA-CHILD-TEST-TOKEN","token_expiry":"2099-01-01T00:00:00Z"}}\\n\'',
  'exit 0',
  '',
].join('\n');

const REDIRECT_PRELOAD_SCRIPT = [
  'import cp from "node:child_process";',
  'import path from "node:path";',
  'import timersPromises from "node:timers/promises";',
  'import { mock } from "node:test";',
  'import { syncBuiltinESMExports } from "node:module";',
  'import { performance } from "node:perf_hooks";',
  'import { promisify } from "node:util";',
  '',
  'const realSetImmediate = globalThis.setImmediate;',
  'const turn = () => new Promise((resolve) => realSetImmediate(resolve));',
  'const startMs = Number(process.env.TEST_CLOCK_START);',
  'mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval", "AbortSignal.timeout"], now: startMs });',
  '',
  'function clearOwnTimersOnly() {',
  '  const mocked = {',
  '    setTimeout: globalThis.setTimeout,',
  '    setInterval: globalThis.setInterval,',
  '    clearTimeout: globalThis.clearTimeout,',
  '    clearInterval: globalThis.clearInterval,',
  '  };',
  '  const own = new WeakSet();',
  '  for (const [set, clear] of [["setTimeout", "clearTimeout"], ["setInterval", "clearInterval"]]) {',
  '    globalThis[set] = (...args) => {',
  '      const timer = mocked[set](...args);',
  '      own.add(timer);',
  '      return timer;',
  '    };',
  '    globalThis[clear] = (timer) => {',
  '      if (own.has(timer)) mocked[clear](timer);',
  '    };',
  '  }',
  '}',
  'clearOwnTimersOnly();',
  '',
  'timersPromises.setTimeout = function simulatedSetTimeout(delay = 1, value, options) {',
  '  const signal = options?.signal;',
  '  if (signal?.aborted) {',
  '    return Promise.reject(signal.reason ?? Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" }));',
  '  }',
  '  return new Promise((resolve, reject) => {',
  '    const ms = Math.max(0, Number(delay) || 0);',
  '    let done = false;',
  '    const onAbort = () => {',
  '      if (done) return;',
  '      done = true;',
  '      globalThis.clearTimeout(timer);',
  '      reject(signal.reason ?? Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" }));',
  '    };',
  '    const timer = globalThis.setTimeout(() => {',
  '      if (done) return;',
  '      done = true;',
  '      signal?.removeEventListener("abort", onAbort);',
  '      resolve(value);',
  '    }, ms);',
  '    if (options?.ref === false) timer?.unref?.();',
  '    signal?.addEventListener("abort", onAbort, { once: true });',
  '  });',
  '};',
  '',
  'performance.now = () => Date.now();',
  '',
  'const binDir = path.resolve(process.env.TEST_BIN_DIR);',
  'const isFakeTool = (file) => {',
  '  if (typeof file !== "string") return false;',
  '  if (file === "gcloud" || file === "orca" || file === "orca-ide") return true;',
  '  return path.dirname(path.resolve(file)) === binDir;',
  '};',
  'const normalize = (file, args, options, callback) => {',
  '  let a = args;',
  '  let o = options;',
  '  let cb = callback;',
  '  if (typeof a === "function") { cb = a; a = []; o = {}; }',
  '  else if (typeof o === "function") { cb = o; o = {}; }',
  '  if (a && !Array.isArray(a)) { o = a; a = []; }',
  '  return { file, args: a ?? [], options: { ...(o ?? {}), timeout: 0 }, callback: cb };',
  '};',
  'const origExecFile = cp.execFile;',
  'const origCustom = origExecFile[promisify.custom];',
  'const wrappedExecFile = function execFile(file, args, options, callback) {',
  '  if (!isFakeTool(file)) return Reflect.apply(origExecFile, this, arguments);',
  '  const norm = normalize(file, args, options, callback);',
  '  const callArgs = norm.callback !== undefined',
  '    ? [norm.file, norm.args, norm.options, norm.callback]',
  '    : [norm.file, norm.args, norm.options];',
  '  return Reflect.apply(origExecFile, this, callArgs);',
  '};',
  'if (typeof origCustom === "function") {',
  '  wrappedExecFile[promisify.custom] = function execFilePromisified(file, args, options) {',
  '    if (!isFakeTool(file)) return Reflect.apply(origCustom, this, arguments);',
  '    const norm = normalize(file, args, options, undefined);',
  '    return origCustom.call(this, norm.file, norm.args, norm.options);',
  '  };',
  '}',
  'cp.execFile = wrappedExecFile;',
  'syncBuiltinESMExports();',
  '',
  'const target = process.env.TEST_PUBSUB_ENDPOINT;',
  'const origFetch = globalThis.fetch;',
  'globalThis.fetch = function (input, init) {',
  '  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;',
  '  if (typeof raw === "string" && raw.startsWith("https://pubsub.googleapis.com")) {',
  '    const rewritten = target + raw.slice("https://pubsub.googleapis.com".length);',
  '    const pending = origFetch.call(this, rewritten, init);',
  '    if (!/\\/topics\\/directory:publish(?:$|\\?)/.test(raw)) return pending;',
  '    const signalDone = () => {',
  '      turn().then(() => turn()).then(() => {',
  '        if (process.connected) process.send?.({ event: "card-reply-done" }, () => {});',
  '      });',
  '    };',
  '    return pending.then((res) => {',
  '      let notified = false;',
  '      let bodyReadStarted = false;',
  '      const notify = () => {',
  '        if (notified) return;',
  '        notified = true;',
  '        signalDone();',
  '      };',
  '      const wrap = (obj, method) => {',
  '        if (!obj || typeof obj[method] !== "function") return;',
  '        const orig = obj[method].bind(obj);',
  '        obj[method] = (...args) => {',
  '          bodyReadStarted = true;',
  '          const out = orig(...args);',
  '          Promise.resolve(out).then(notify, notify);',
  '          return out;',
  '        };',
  '      };',
  '      wrap(res, "text");',
  '      wrap(res, "json");',
  '      wrap(res, "arrayBuffer");',
  '      wrap(res, "bytes");',
  '      wrap(res, "blob");',
  '      if (!res.ok) wrap(res.body, "cancel");',
  '      turn().then(() => turn()).then(() => {',
  '        if (!bodyReadStarted) notify();',
  '      });',
  '      return res;',
  '    }, (err) => {',
  '      signalDone();',
  '      throw err;',
  '    });',
  '  }',
  '  return origFetch.call(this, input, init);',
  '};',
  '',
  'let ipcQueue = Promise.resolve();',
  'process.on("message", (msg) => {',
  '  if (!msg || typeof msg.rid !== "number") return;',
  '  ipcQueue = ipcQueue.then(async () => {',
  '    try {',
  '      if (msg.cmd === "settle") {',
  '        mock.timers.tick(0);',
  '        for (let i = 0; i < 6; i += 1) await turn();',
  '      } else if (msg.cmd === "tick") {',
  '        const total = Math.max(0, Number(msg.ms) || 0);',
  '        const step = Math.max(1, Number(msg.step) || total || 1);',
  '        for (let left = total; left > 0; left -= step) {',
  '          mock.timers.tick(Math.min(step, left));',
  '          for (let i = 0; i < 4; i += 1) await turn();',
  '        }',
  '      }',
  '      if (process.connected) process.send?.({ rid: msg.rid, ok: true }, () => {});',
  '    } catch (error) {',
  '      if (process.connected) process.send?.({ rid: msg.rid, ok: false, error: String(error?.message ?? error) }, () => {});',
  '    }',
  '  });',
  '});',
  '',
].join('\n');

function writeChildSupportFiles(s, kq) {
  const binDir = path.join(s.dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'ps.json'), JSON.stringify(psOf([botHome(kq.path, 'kq', [ownChat(HOME_S)])])));

  const orcaBin = path.join(binDir, ORCA_COMMAND);
  fs.writeFileSync(orcaBin, FAKE_ORCA_SCRIPT);
  fs.chmodSync(orcaBin, 0o755);

  const gcloudBin = path.join(binDir, 'gcloud');
  fs.writeFileSync(gcloudBin, FAKE_GCLOUD_SCRIPT);
  fs.chmodSync(gcloudBin, 0o755);

  const preloadFile = path.join(s.dir, 'redirect-pubsub.mjs');
  fs.writeFileSync(preloadFile, REDIRECT_PRELOAD_SCRIPT);

  return {
    binDir,
    preloadUrl: pathToFileURL(preloadFile).href,
  };
}

describe('real Orca mailroom child process: stop lets an in-flight card publish finish before exit 0', () => {
  for (const [id, label, triggerStop] of [
    ['stop by signal:', 'SIGTERM', (child) => child.kill('SIGTERM')],
    ['stop by end of input:', 'stdin EOF', (child) => child.stdin.end()],
  ]) {
    test(`${id} real spawned plugins/orca/bin/mailroom.js on ${label} during a ~250 ms paused card publish with 18 s held pulls releases lease at once, lets card publish receive 200, and exits 0`, POSIX, async (t) => {
      const s = scratch(t, `issue160r1-orca-child-${label.replace(/\s+/g, '-')}-`);
      const home = path.join(s.dir, 'home');
      const ctx = orcaStore(s, home, { base: NOW - MINUTE, identity: true });
      ctx.lease.release();
      const kq = makeBotFolder(home, 'kq', KQ_ID);
      const check = openStore(ctx.file);
      s.onCleanup(() => check.close());

      const g = await createChildHttpGoogle(s);
      const { binDir, preloadUrl } = writeChildSupportFiles(s, kq);

      const child = spawn(
        process.execPath,
        ['--import', preloadUrl, path.join(pluginDir, 'bin', 'mailroom.js')],
        {
          cwd: s.dir,
          env: {
            HOME: home,
            PATH: `${binDir}:/usr/bin:/bin`,
            TZ: 'UTC',
            TEST_CLOCK_START: String(NOW),
            TEST_BIN_DIR: binDir,
            TEST_PUBSUB_ENDPOINT: g.endpoint,
          },
          stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
        },
      );
      let stderr = '';
      child.stdin.on('error', () => {});
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => { stderr += d; });
      let replySent = false;
      let cardReplyDone = false;
      let exitedBeforeReply = false;
      let settled = false;
      let childClosed = false;
      let spawnError = null;
      let nextRid = 1;
      const pendingIpc = new Map();
      const rejectPendingIpc = (reason) => {
        for (const { reject } of pendingIpc.values()) reject(reason);
        pendingIpc.clear();
      };
      let resolveClosed;
      const closed = new Promise((resolve) => { resolveClosed = resolve; });
      const finish = (info) => {
        if (settled) return;
        settled = true;
        childClosed = true;
        if (info.error) spawnError = info.error;
        if (!replySent) exitedBeforeReply = true;
        const reason = info.error
          ? new Error(`child failed to spawn: ${info.error.message} (stderr: ${stderr})`)
          : new Error(`child exited (code=${info.code}, signal=${info.signal}) before card publish reached HTTP server (stderr: ${stderr})`);
        g.cardArrived.reject(reason);
        rejectPendingIpc(reason);
        resolveClosed(info);
      };
      child.once('error', (error) => finish({ code: null, signal: null, error }));
      child.once('close', (code, signal) => finish({ code, signal, error: null }));
      child.once('disconnect', () => {
        rejectPendingIpc(new Error(`child IPC disconnected (stderr: ${stderr})`));
      });
      child.on('message', (msg) => {
        if (msg?.event === 'card-reply-done') {
          cardReplyDone = true;
          return;
        }
        if (!msg || typeof msg.rid !== 'number') return;
        const entry = pendingIpc.get(msg.rid);
        if (!entry) return;
        pendingIpc.delete(msg.rid);
        if (msg.ok === false) entry.reject(Object.assign(new Error(msg.error ?? 'child IPC command failed'), { ipcHandlerError: true }));
        else entry.resolve(msg);
      });
      const ipc = (cmd, payload = {}) => {
        if (settled || !child.connected) {
          return Promise.reject(new Error(`child IPC unavailable for ${cmd} (stderr: ${stderr})`));
        }
        const rid = nextRid++;
        return new Promise((resolve, reject) => {
          pendingIpc.set(rid, { resolve, reject });
          child.send({ rid, cmd, ...payload }, (err) => {
            if (!err) return;
            if (pendingIpc.delete(rid)) reject(err);
          });
        });
      };
      g.cardArrived.promise.catch(() => {});
      s.onCleanup(async () => {
        g.cardGate.resolve();
        await g.close();
        if (!settled && child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch {}
        }
        await closed;
      });

      // Wait until the child holds the lease and both held pulls are open,
      // then settle its 0 ms timer so the startup directory card publish runs
      // and pauses at our local HTTP server.
      while (!(leaseHolder(check) !== null && g.openPullFor(INBOX_A) && g.openPullFor(DIR_A))) {
        assert.equal(spawnError, null, `child failed to spawn: ${spawnError?.message}`);
        assert.equal(childClosed, false, `child exited before holding lease and both pulls (stderr: ${stderr})`);
        await turn();
        t.signal.throwIfAborted();
      }
      await awaitEvent(t, ipc('settle'), 'child startup settle');
      const cardReq = await awaitEvent(t, g.cardArrived.promise, 'card publish to reach HTTP server');
      const inboxReq = g.openPullFor(INBOX_A);
      const dirReq = g.openPullFor(DIR_A);
      assert.ok(inboxReq && dirReq, 'both inbox and directory pulls are held open');

      // Stop the child process while the card publish is paused.
      triggerStop(child);

      // Lease must be released and both held pulls aborted while the card
      // publish remains in flight.
      while (
        !(
          (leaseHolder(check) === null && inboxReq.abortedByClient && dirReq.abortedByClient) ||
          childClosed ||
          cardReq.abortedByClient
        )
      ) {
        await turn();
        t.signal.throwIfAborted();
      }

      // Child MUST still be alive waiting for the card publish, and MUST NOT have dropped its HTTP connection.
      assert.equal(childClosed, false, `child exited prematurely (code=${child.exitCode}, signal=${child.signalCode}) before card publish finished (stderr: ${stderr})`);
      assert.equal(child.exitCode, null, `child exited prematurely (code=${child.exitCode}) before card publish finished`);
      assert.equal(child.signalCode, null, `child killed by signal ${child.signalCode} before card publish finished`);
      assert.equal(cardReq.abortedByClient, false, 'child must NOT drop the in-flight card publish HTTP connection');
      assert.equal(leaseHolder(check), null, 'lease released before card publish finished');
      assert.equal(inboxReq.abortedByClient, true, 'inbox pull aborted before card publish finished');
      assert.equal(dirReq.abortedByClient, true, 'directory pull aborted before card publish finished');

      // Drive the child's simulated clock across the full 250 ms card hold
      // window: a premature cutoff (e.g., 100 ms) must exit early and fail here
      // by direct assertion (2027-01-02).
      const runIpcOrCheckClose = async (cmd, payload, at) => {
        try {
          await ipc(cmd, payload);
        } catch (error) {
          await awaitEvent(t, closed, `child close after IPC loss (${at})`);
          assert.equal(childClosed, false, `child exited prematurely at ${at} (code=${child.exitCode}, signal=${child.signalCode}, ipc=${error?.message}, stderr: ${stderr})`);
        }
      };
      await runIpcOrCheckClose('settle', {}, 'stop settle');
      assert.equal(childClosed, false, `child exited prematurely after stop settle before card publish finished (stderr: ${stderr})`);
      assert.equal(child.exitCode, null, `child exited prematurely (code=${child.exitCode}) after stop settle`);
      assert.equal(child.signalCode, null, `child killed by signal ${child.signalCode} after stop settle`);
      assert.equal(cardReq.abortedByClient, false, 'child must NOT drop the in-flight card publish after stop settle');

      for (let heldMs = 10; heldMs <= 250; heldMs += 10) {
        await runIpcOrCheckClose('tick', { ms: 10, step: 1 }, `${heldMs} ms of 250 ms card hold window`);
        assert.equal(childClosed, false, `child exited prematurely at ${heldMs} ms of 250 ms card hold window (code=${child.exitCode}, signal=${child.signalCode}, stderr: ${stderr})`);
        assert.equal(child.exitCode, null, `child exited prematurely (code=${child.exitCode}) at ${heldMs} ms of 250 ms card hold window`);
        assert.equal(child.signalCode, null, `child killed by signal ${child.signalCode} at ${heldMs} ms of 250 ms card hold window`);
        assert.equal(cardReq.abortedByClient, false, `child dropped in-flight card publish at ${heldMs} ms of 250 ms card hold window`);
      }

      // Send the server's 200 OK reply to the card publish.
      replySent = true;
      g.cardGate.resolve();

      // Hold the child's simulated clock still while real localhost HTTP I/O
      // finishes and the child processes the 200 reply, then drive any
      // remaining shutdown work across the original < 5000 ms exit budget on
      // its simulated clock (2027-01-02).
      while (!(cardReplyDone || childClosed)) {
        await turn();
        t.signal.throwIfAborted();
      }

      if (!childClosed) {
        const postReplyChunks = [
          ...Array.from({ length: 99 }, () => 50),
          ...Array.from({ length: 4 }, () => 10),
          ...Array.from({ length: 9 }, () => 1),
        ];
        const runPostReplyIpc = async (cmd, payload) => {
          try {
            await ipc(cmd, payload);
            return true;
          } catch (error) {
            if (error?.ipcHandlerError) throw error;
            await awaitEvent(t, closed, 'child close after IPC disconnect');
            return false;
          }
        };
        for (const ms of postReplyChunks) {
          t.signal.throwIfAborted();
          if (childClosed) break;
          const alive = await runPostReplyIpc('tick', { ms, step: 1 });
          if (!alive || childClosed) break;
        }
        if (!childClosed) {
          await runPostReplyIpc('settle', {});
        }
      }

      assert.equal(childClosed, true, `child did not exit within 5000 ms after card publish 200 reply (stderr: ${stderr})`);
      const exit = await awaitEvent(t, closed, 'child clean exit');
      assert.equal(exit.error, null, `child spawn error: ${exit.error?.message}`);
      assert.deepEqual({ code: exit.code, signal: exit.signal }, { code: 0, signal: null }, `expected clean exit 0, stderr: ${stderr}`);
      assert.equal(exitedBeforeReply, false, 'child exited only after the 200 reply was sent');
      assert.equal(cardReq.finished, true, 'card publish received server 200 reply');
      assert.equal(cardReq.abortedByClient, false, 'card publish was not aborted by client');
      assert.equal(leaseHolder(check), null, 'lease stays released');
      assert.equal(g.dirPublishes().length, 1, 'no second card publish after stop');
      const errLines = stderr.split('\n').filter((l) => l.trim().length > 0);
      assert.deepEqual(errLines, [], `expected zero error lines on stderr, got: ${stderr}`);
    });
  }
});
