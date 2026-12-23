// Tests of a stop during a card publish
// in the real spawned Orca mailroom child process (`plugins/orca/bin/mailroom.js`).
//
// Requirement:
//   With both inbox and directory pulls held open (18 s) and a directory card
//   publish paused ~250 ms at a local HTTP server, stopping the real spawned
//   `plugins/orca/bin/mailroom.js` child process (via SIGTERM or stdin EOF)
//   releases the SQLite lease at once, aborts both held pulls at once, keeps
//   the process alive until the card publish finishes and receives the server's
//   200 reply, logs zero errors, and exits 0.
//
// All HTTP traffic stays on 127.0.0.1 (port 0) via a tiny --import fetch
// redirector in the test's scratch folder. All temporary files live under
// <repo>/.tmp via scratch().

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { openStore } from '../../../core/store.js';
import { idText } from '../../../core/friends.js';
import { scratch, sleep, waitFor } from '../../core/helpers/procs.js';
import { MINUTE } from '../../core/helpers/messages.js';
import {
  A,
  KB_ID,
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
const HOLD_PULL_MS = 18_000;
const CARD_PAUSE_MS = 250;
// What a stop may take on a busy machine; a pull is held far longer.
const STOP_BUDGET_MS = 5000;
const INBOX_A = `inbox-${idText(A.id)}`;
const DIR_A = `dir-${idText(A.id)}`;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function within(promise, ms, what) {
  let timer;
  const raced = Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
    }),
  ]);
  Promise.resolve(promise).catch(() => {});
  return raced;
}

function sendJson(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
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

async function createChildHttpGoogle(t) {
  const requests = [];
  const openPulls = new Set();
  const sockets = new Set();
  const timers = new Set();
  const cardArrived = deferred();
  const cardGate = deferred();
  let closed = false;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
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

      if (op === 'pull') {
        const timer = setTimeout(() => {
          timers.delete(timer);
          sendJson(res, 200, {});
        }, HOLD_PULL_MS);
        timers.add(timer);
        res.once('close', () => {
          clearTimeout(timer);
          timers.delete(timer);
        });
        return;
      }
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
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    for (const s of sockets) s.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
  };
  t.after(close);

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

function writeChildSupportFiles(s, kb) {
  const binDir = path.join(s.dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'ps.json'), JSON.stringify(psOf([botHome(kb.path, 'kb', [ownChat(HOME_S)])])));

  const orcaBin = path.join(binDir, ORCA_COMMAND);
  fs.writeFileSync(
    orcaBin,
    [
      '#!/bin/sh',
      `d='${binDir}'`,
      'case "$1" in',
      '  worktree) cat "$d/ps.json"; exit 0 ;;',
      '  *) echo \'{"ok":false,"error":{"code":"unknown"}}\'; exit 1 ;;',
      'esac',
      '',
    ].join('\n'),
  );
  fs.chmodSync(orcaBin, 0o755);

  const expiryIso = new Date(Date.now() + 3_600_000).toISOString();
  const gcloudBin = path.join(binDir, 'gcloud');
  fs.writeFileSync(
    gcloudBin,
    [
      '#!/bin/sh',
      `printf '{"credential":{"access_token":"ya29.ORCA-CHILD-TEST-TOKEN","token_expiry":"%s"}}\\n' '${expiryIso}'`,
      'exit 0',
      '',
    ].join('\n'),
  );
  fs.chmodSync(gcloudBin, 0o755);

  // Redirect https://pubsub.googleapis.com to the test's local 127.0.0.1 server
  // so the unmodified plugins/orca/bin/mailroom.js entrypoint runs end to end.
  const preloadFile = path.join(s.dir, 'redirect-pubsub.mjs');
  fs.writeFileSync(
    preloadFile,
    [
      'const target = process.env.TEST_PUBSUB_ENDPOINT;',
      'const origFetch = globalThis.fetch;',
      'globalThis.fetch = function (input, init) {',
      '  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;',
      '  if (typeof raw === "string" && raw.startsWith("https://pubsub.googleapis.com")) {',
      '    const rewritten = target + raw.slice("https://pubsub.googleapis.com".length);',
      '    return origFetch.call(this, rewritten, init);',
      '  }',
      '  return origFetch.call(this, input, init);',
      '};',
      '',
    ].join('\n'),
  );

  return { binDir, preloadUrl: pathToFileURL(preloadFile).href };
}

describe('real Orca mailroom child process: stop lets an in-flight card publish finish before exit 0', () => {
  for (const [id, label, triggerStop] of [
    ['stop by signal:', 'SIGTERM', (child) => child.kill('SIGTERM')],
    ['stop by end of input:', 'stdin EOF', (child) => child.stdin.end()],
  ]) {
    test(`${id} real spawned plugins/orca/bin/mailroom.js on ${label} during a ~250 ms paused card publish with 18 s held pulls releases lease at once, lets card publish receive 200, and exits 0`, POSIX, async (t) => {
      const s = scratch(t, `issue160r1-orca-child-${label.replace(/\s+/g, '-')}-`);
      const home = path.join(s.dir, 'home');
      const ctx = orcaStore(s, home, { base: Date.now() - MINUTE, identity: true });
      ctx.lease.release();
      const kb = makeBotFolder(home, 'kb', KB_ID);
      const check = openStore(ctx.file);
      s.onCleanup(() => check.close());

      const g = await createChildHttpGoogle(t);
      const { binDir, preloadUrl } = writeChildSupportFiles(s, kb);

      const child = spawn(
        process.execPath,
        ['--import', preloadUrl, path.join(pluginDir, 'bin', 'mailroom.js')],
        {
          cwd: s.dir,
          env: {
            HOME: home,
            PATH: `${binDir}:/usr/bin:/bin`,
            TZ: 'UTC',
            TEST_PUBSUB_ENDPOINT: g.endpoint,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => { stderr += d; });
      let exitedAt = null;
      const closed = new Promise((resolve) => {
        child.once('close', (code, signal) => {
          exitedAt = performance.now();
          resolve({ code, signal });
        });
      });
      s.onCleanup(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      });
      t.after(async () => {
        g.cardGate.resolve();
        await g.close();
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await closed;
      });

      // Wait until the child holds the lease, has both 18 s pulls held open,
      // and its startup directory card publish is paused at our local HTTP server.
      const cardReq = await within(g.cardArrived.promise, 10_000, `child card publish to reach HTTP server (stderr: ${stderr})`);
      await waitFor(
        () => leaseHolder(check) !== null && g.openPullFor(INBOX_A) && g.openPullFor(DIR_A),
        { timeoutMs: 10_000, what: `child lease and both held HTTP pulls (stderr: ${stderr})` },
      );
      const inboxReq = g.openPullFor(INBOX_A);
      const dirReq = g.openPullFor(DIR_A);

      // Stop the child process while the card publish is paused.
      const stopSentAt = performance.now();
      triggerStop(child);

      // Lease must be released at once and both 18 s pulls aborted at once,
      // BEFORE the ~250 ms card publish finishes.
      await waitFor(
        () => leaseHolder(check) === null && inboxReq.abortedByClient && dirReq.abortedByClient,
        { timeoutMs: STOP_BUDGET_MS, intervalMs: 10, what: `lease release and pull aborts on ${label} (stderr: ${stderr})` },
      );

      // Keep the card publish paused until ~250 ms after stop was triggered.
      const remaining = CARD_PAUSE_MS - (performance.now() - stopSentAt);
      if (remaining > 0) await sleep(remaining);

      // Child MUST still be alive waiting for the card publish, and MUST NOT have dropped its HTTP connection!
      assert.equal(
        child.exitCode,
        null,
        `child exited prematurely (code=${child.exitCode}, elapsed=${exitedAt ? (exitedAt - stopSentAt).toFixed(1) : '?'} ms) before card publish finished`,
      );
      assert.equal(child.signalCode, null, `child killed by signal ${child.signalCode} before card publish finished`);
      assert.equal(cardReq.abortedByClient, false, 'child must NOT drop the in-flight card publish HTTP connection');

      // Send the server's 200 OK reply to the card publish.
      const replySentAt = performance.now();
      g.cardGate.resolve();

      const exit = await within(closed, STOP_BUDGET_MS, `child to exit 0 after card publish 200 reply (stderr: ${stderr})`);
      assert.deepEqual(exit, { code: 0, signal: null }, `expected clean exit 0, stderr: ${stderr}`);
      assert.equal(cardReq.finished, true, 'card publish received server 200 reply');
      assert.equal(cardReq.abortedByClient, false, 'card publish was not aborted by client');
      assert.ok(exitedAt >= replySentAt, 'child exited only after the 200 reply was sent');
      assert.equal(leaseHolder(check), null, 'lease stays released');
      assert.equal(g.dirPublishes().length, 1, 'no second card publish after stop');
      const errLines = stderr.split('\n').filter((l) => l.trim().length > 0);
      assert.deepEqual(errLines, [], `expected zero error lines on stderr, got: ${stderr}`);
    });
  }
});
