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
// the test's scratch folder. No real-time waits, sleeps, server timers, or
// wall-clock assertions decide a result (2027-01-01).

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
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

async function awaitEvent(t, promise) {
  const seen = follow(promise);
  while (!seen.settled) {
    await turn();
    t.signal.throwIfAborted();
  }
  if (!seen.ok) throw seen.error;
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
// - redirect-pubsub.mjs anchors Date.now, clears positive execFile timeouts on
//   the fake tools, rewrites Pub/Sub URLs to TEST_PUBSUB_ENDPOINT, and writes
//   TEST_PULLS_SETTLED_FILE a few setImmediate turns after both pulls settle
//   while the directory publish is still in flight (2027-01-01).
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
  'import fs from "node:fs";',
  'import path from "node:path";',
  'import { syncBuiltinESMExports } from "node:module";',
  'import { promisify } from "node:util";',
  '',
  'const startMs = Number(process.env.TEST_CLOCK_START);',
  'const startNs = process.hrtime.bigint();',
  'Date.now = () => startMs + Number((process.hrtime.bigint() - startNs) / 1_000_000n);',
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
  'const markerFile = process.env.TEST_PULLS_SETTLED_FILE;',
  'const origFetch = globalThis.fetch;',
  'let pullsStarted = 0;',
  'let pullsSettled = 0;',
  'let cardPending = false;',
  'let markerStarted = false;',
  'const maybeMarkPullsSettled = () => {',
  '  if (markerStarted || !markerFile || !cardPending || pullsStarted < 2 || pullsSettled < 2) return;',
  '  markerStarted = true;',
  '  (async () => {',
  '    for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));',
  '    if (!cardPending) return;',
  '    const tmp = `${markerFile}.tmp`;',
  '    fs.writeFileSync(tmp, "settled\\n");',
  '    fs.renameSync(tmp, markerFile);',
  '  })();',
  '};',
  'globalThis.fetch = function (input, init) {',
  '  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;',
  '  if (typeof raw === "string" && raw.startsWith("https://pubsub.googleapis.com")) {',
  '    const clean = raw.split("?")[0];',
  '    const isPull = clean.endsWith(":pull");',
  '    const isDirPublish = clean.endsWith("/topics/directory:publish");',
  '    const rewritten = target + raw.slice("https://pubsub.googleapis.com".length);',
  '    const p = origFetch.call(this, rewritten, init);',
  '    if (isPull) {',
  '      pullsStarted += 1;',
  '      const onDone = () => { pullsSettled += 1; maybeMarkPullsSettled(); };',
  '      p.then(onDone, onDone);',
  '    } else if (isDirPublish) {',
  '      cardPending = true;',
  '      const onDone = () => { cardPending = false; };',
  '      p.then(onDone, onDone);',
  '    }',
  '    return p;',
  '  }',
  '  return origFetch.call(this, input, init);',
  '};',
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
    pullsSettledFile: path.join(s.dir, 'pulls-settled'),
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
      const { binDir, preloadUrl, pullsSettledFile } = writeChildSupportFiles(s, kq);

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
            TEST_PULLS_SETTLED_FILE: pullsSettledFile,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => { stderr += d; });
      let replySent = false;
      let exitedBeforeReply = false;
      let childClosed = false;
      const closed = new Promise((resolve) => {
        child.once('close', (code, signal) => {
          childClosed = true;
          if (!replySent) exitedBeforeReply = true;
          g.cardArrived.reject(new Error(`child exited (code=${code}, signal=${signal}) before card publish reached HTTP server (stderr: ${stderr})`));
          resolve({ code, signal });
        });
      });
      g.cardArrived.promise.catch(() => {});
      s.onCleanup(async () => {
        g.cardGate.resolve();
        await g.close();
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await closed;
      });

      // Wait until the child holds the lease, has both pulls held open,
      // and its startup directory card publish is paused at our local HTTP server.
      const cardReq = await awaitEvent(t, g.cardArrived.promise);
      while (!(leaseHolder(check) !== null && g.openPullFor(INBOX_A) && g.openPullFor(DIR_A))) {
        assert.equal(childClosed, false, `child exited before holding lease and both pulls (stderr: ${stderr})`);
        await turn();
        t.signal.throwIfAborted();
      }
      const inboxReq = g.openPullFor(INBOX_A);
      const dirReq = g.openPullFor(DIR_A);

      // Stop the child process while the card publish is paused.
      triggerStop(child);

      // Lease must be released, both held pulls aborted, and both pull fetches
      // settled inside the child while the card publish remains in flight.
      while (
        !(
          (leaseHolder(check) === null && inboxReq.abortedByClient && dirReq.abortedByClient && fs.existsSync(pullsSettledFile)) ||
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

      // Send the server's 200 OK reply to the card publish.
      replySent = true;
      g.cardGate.resolve();

      const exit = await awaitEvent(t, closed);
      assert.deepEqual(exit, { code: 0, signal: null }, `expected clean exit 0, stderr: ${stderr}`);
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
