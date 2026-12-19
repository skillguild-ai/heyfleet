// A local Pub/Sub REST server on 127.0.0.1 (port 0) for the issue 14 review
// round (interface-round2.md R1): the real client of core/pubsub.js talks to
// it, so a test can count which requests reached "Google". Also an access
// token helper whose lookup a test can pause, to let another holder take the
// lease over while the old holder waits for its token.
// No network beyond 127.0.0.1. Not a test file (no .test.js suffix).

import http from 'node:http';
import { createPubSub } from '../../../core/pubsub.js';

export const PROJECT = 'agent-msg-test';
export const OWNER = 'owner@example.com';

// The operation of a request path: publish, pull, acknowledge, seek, or the
// HTTP method and path for anything else.
function opOf(method, url) {
  const m = /:(publish|pull|acknowledge|seek)$/.exec(url.split('?')[0]);
  return m ? m[1] : `${method} ${url}`;
}

// answers: { pull: [body, ...] } scripted pull answers (then empty ones);
// handler(op, request) may return { status, body } to override an answer.
export async function localGoogle(t, { pulls = [], handler } = {}) {
  const requests = [];
  const script = [...pulls];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const op = opOf(req.method, req.url);
      const body = Buffer.concat(chunks).toString('utf8');
      const rec = { op, method: req.method, url: req.url, body: body ? JSON.parse(body) : undefined };
      requests.push(rec);
      let answer = handler?.(op, rec);
      if (!answer) {
        if (op === 'publish') answer = { status: 200, body: { messageIds: (rec.body?.messages ?? []).map((_, i) => `srv-${requests.length}-${i}`) } };
        else if (op === 'pull') answer = { status: 200, body: script.length ? script.shift() : {} };
        else answer = { status: 200, body: {} };
      }
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const s of sockets) s.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  return {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    requests,
    count: (op) => requests.filter((r) => r.op === op).length,
  };
}

// A pulled message in Google's JSON shape, from { data, attributes }.
export function received(n, { data, attributes }) {
  return {
    ackId: `ack-${n}`,
    message: {
      data: Buffer.from(data).toString('base64'),
      attributes: { ...attributes },
      messageId: `srv-msg-${n}`,
      publishTime: new Date(1_800_000_000_000).toISOString(),
    },
  };
}

// An access-token helper. pauseAt(n) makes the n-th lookup (1-based) wait
// until release() is called; `reached` resolves when that lookup has begun.
// idToken is never expected in these tests.
export function pausableTokens() {
  let calls = 0;
  const pauses = new Map(); // n -> { reached, release, gate }
  const tokens = {
    async accessToken() {
      calls += 1;
      const pause = pauses.get(calls);
      if (pause) {
        pause.began();
        await pause.gate;
      }
      return `test-access-token-${calls}`;
    },
    async idToken() {
      throw new Error('no ID token in these tests');
    },
  };
  return {
    tokens,
    get calls() {
      return calls;
    },
    pauseAt(n) {
      let began;
      let release;
      const reached = new Promise((resolve) => { began = resolve; });
      const gate = new Promise((resolve) => { release = resolve; });
      pauses.set(n, { began, gate, release });
      return { reached, release };
    },
    // Releases every pause, so nothing is left waiting when a test ends.
    releaseAll() {
      for (const p of pauses.values()) p.release?.();
    },
  };
}

// The real Pub/Sub client of core/pubsub.js against a local server: one
// attempt per request and no sleeping, so a count is exact.
export function realPubSub(endpoint, tokens) {
  return createPubSub({ project: PROJECT, account: OWNER, endpoint, tokens, attempts: 1, sleep: async () => {} });
}
