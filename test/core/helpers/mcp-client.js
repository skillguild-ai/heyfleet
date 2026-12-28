// A small MCP client for the tests: newline-delimited JSON-RPC 2.0 over
// a writable (the server's input) and a readable (the server's output).
// Keeps every byte the server wrote, so a test can check that nothing but
// JSON lines came out. Not a test file (no .test.js suffix).
// timeoutMs: how long a reply may take, 10 s by default; null waits for the
// reply itself with no timer, and a reply still missing when the server's
// output ends is rejected then, so that no clock decides a result and the
// outer process limit catches a stall (2026-12-28).

import { PassThrough } from 'node:stream';

export function mcpStreams() {
  return { input: new PassThrough(), output: new PassThrough() };
}

export function mcpClient(toServer, fromServer, { timeoutMs = 10_000 } = {}) {
  let raw = '';
  let buffer = '';
  const messages = [];
  const badLines = [];
  const waiters = new Map(); // JSON id -> { resolve, reject, timer }
  let nextId = 1;
  let ended = false;
  const endWaiters = [];

  fromServer.setEncoding?.('utf8');
  fromServer.on('data', (chunk) => {
    raw += chunk;
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (line.trim() === '') {
        badLines.push(line);
        continue;
      }
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        badLines.push(line);
        continue;
      }
      messages.push(message);
      const key = JSON.stringify(message?.id ?? null);
      const w = waiters.get(key);
      if (w) {
        waiters.delete(key);
        clearTimeout(w.timer);
        w.resolve(message);
      }
    }
  });
  fromServer.on('end', () => {
    ended = true;
    if (timeoutMs === null) {
      for (const [key, w] of [...waiters]) {
        waiters.delete(key);
        w.reject(new Error(`no reply to ${w.what} (id ${key}): the server's output ended`));
      }
    }
    for (const resolve of endWaiters.splice(0)) resolve();
  });

  function waitReply(id, what) {
    const key = JSON.stringify(id);
    const found = messages.find((m) => JSON.stringify(m?.id ?? null) === key && ('result' in m || 'error' in m));
    if (found) return Promise.resolve(found);
    if (timeoutMs === null) {
      if (ended) return Promise.reject(new Error(`no reply to ${what} (id ${key}): the server's output ended`));
      return new Promise((resolve, reject) => waiters.set(key, { resolve, reject, timer: null, what }));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(key);
        // Only the method and id: the output may hold notice text,
        // and it stays out of test errors.
        reject(new Error(`no reply to ${what} (id ${key}) within ${timeoutMs} ms`));
      }, timeoutMs);
      waiters.set(key, { resolve, reject, timer });
    });
  }

  const client = {
    messages,
    badLines,
    get raw() {
      return raw;
    },
    get ended() {
      return ended;
    },
    writeLine(text) {
      toServer.write(text + '\n');
    },
    send(object) {
      toServer.write(JSON.stringify(object) + '\n');
    },
    // Sends a request and resolves with the whole reply object.
    request(method, params, { id = nextId++ } = {}) {
      const message = { jsonrpc: '2.0', id, method };
      if (params !== undefined) message.params = params;
      const reply = waitReply(id, method);
      client.send(message);
      return reply;
    },
    waitReply,
    notify(method, params) {
      const message = { jsonrpc: '2.0', method };
      if (params !== undefined) message.params = params;
      client.send(message);
    },
    async initialize() {
      const reply = await client.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'heyfleet-test', version: '0' },
      });
      client.notify('notifications/initialized');
      return reply;
    },
    // tools/call; resolves with the result ({ content, isError }); throws on a JSON-RPC error.
    async call(name, args = {}) {
      const reply = await client.request('tools/call', { name, arguments: args });
      if (reply.error) throw new Error(`tools/call ${name}: JSON-RPC error ${JSON.stringify(reply.error)}`);
      return reply.result;
    },
    // The text of a tools/call result.
    async text(name, args = {}) {
      const result = await client.call(name, args);
      return result.content.map((c) => c.text).join('');
    },
    end() {
      toServer.end();
    },
    whenEnded() {
      if (ended) return Promise.resolve();
      return new Promise((resolve) => endWaiters.push(resolve));
    },
    // Every line written so far must be one JSON-RPC 2.0 object.
    checkOnlyJsonLines() {
      const problems = [];
      if (raw !== '' && !raw.endsWith('\n')) problems.push('output does not end with a newline');
      for (const line of raw.split('\n').slice(0, -1)) {
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          problems.push(`not JSON: ${JSON.stringify(line.slice(0, 200))}`);
          continue;
        }
        if (m === null || typeof m !== 'object' || m.jsonrpc !== '2.0') problems.push(`not a JSON-RPC 2.0 object: ${line.slice(0, 200)}`);
      }
      return problems;
    },
  };
  return client;
}
