// Tests of the untold wake outcomes of the Codex plugin:
// plugins/codex/scripts/untold.js (untoldLine, recordUntold, readUntold,
// tellUntold).
// Requirement: openspec/changes/codex-mailroom-lives-with-the-app
//   (specs/harness-plugins/spec.md: the background process cannot write to
//   the app's log itself, so the line waits in the store until a tool server
//   writes it; scenario "A wake fails while no chat with the plugin is
//   loaded"); PRIVACY.md "A failed wake that the app was not told about yet"
//   (only the kind and the time, until the line is written, at most 7 days).
//   The maintainer agreed to this on 2026-12-27.
//
// Written from the requirement and the public interface only, before the code.
// Stores are real, in a scratch folder under <repo>/.tmp. The concurrent test
// starts two Node children on one store file and kills them at the end.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  UNTOLD_PREFIX, UNTOLD_MAX_AGE_MS, UNTOLD_KINDS, untoldLine, recordUntold, readUntold, tellUntold,
} from '../../../plugins/codex/scripts/untold.js';
import { openStore } from '../../../core/store.js';
import { setChat } from '../../../core/chats.js';
import { scratch, repoRoot } from '../../core/helpers/procs.js';
import { T0, DAY } from '../../core/helpers/messages.js';
import { codexStore, scriptsDir } from './helpers.js';

const NOW = T0 + DAY;
const M1 = 'a1'.repeat(16);
const M2 = 'b2'.repeat(16);
const M3 = 'c3'.repeat(16);
const M4 = 'd4'.repeat(16);
const GONE = 'a name it no longer holds';
const TIMEOUT = { timeout: 30_000 };

const untoldRows = (store) => store.db
  .prepare(`SELECT key, value FROM state WHERE key LIKE '${UNTOLD_PREFIX}%' ORDER BY key`)
  .all()
  .map((row) => ({ key: row.key, value: row.value }));
const keyOf = (message, chat) => `${UNTOLD_PREFIX}${message}:${chat}`;
const putRow = (store, message, chat, value) => store.setState(keyOf(message, chat), typeof value === 'string' ? value : JSON.stringify(value));

function world(t) {
  const s = scratch(t, 'issue121-untold-');
  const ctx = codexStore(s, path.join(s.dir, 'home'));
  const take = (chat, bot) => assert.equal(setChat(ctx.store, { chat, bot, name: 'home', now: T0 }).status, 'set', `set-up: ${chat} takes ${bot}/home`);
  return { s, ctx, store: ctx.store, take };
}

// A write stand-in: records each text; the calls numbered in failAt (1-based) throw.
function writer({ failAt = [] } = {}) {
  const texts = [];
  let calls = 0;
  return {
    texts,
    write: (text) => {
      calls += 1;
      if (failAt.includes(calls)) throw new Error('EPIPE: the log is gone');
      texts.push(text);
    },
    get calls() { return calls; },
  };
}

// ============================================================ constants and lines

// Since 2026-12-28 a failed queue has three kinds, so that its line says what
// is true of its notices: all released for the hint (not-queued), none
// (not-queued-held: a failed retry whose notices keep their claim), or some
// (not-queued-some). The order of the kinds is not part of the interface.
const KINDS = ['not-queued', 'not-queued-held', 'not-queued-some', 'unknown', 'lost-before', 'lost-in-flight', 'not-opened'];
const lineOf = (kind, at) => (UNTOLD_KINDS.includes(kind) ? untoldLine(kind, at) : `(no kind ${kind})`);

test('the constants: the state key prefix, 7 days, and the seven kinds', () => {
  assert.equal(UNTOLD_PREFIX, 'codex-untold:');
  assert.equal(UNTOLD_MAX_AGE_MS, 7 * 24 * 60 * 60 * 1000);
  assert.deepEqual([...UNTOLD_KINDS].sort(), [...KINDS].sort());
});

test('untoldLine gives the seven lines of the waker word for word, with no newline at the end', () => {
  const at = { bot: 'kq', chat: 'chat-1' };
  assert.equal(untoldLine('not-queued', at), 'heyfleet: wake for kq not queued to chat chat-1; the hint shows at its next prompt');
  assert.equal(lineOf('not-queued-held', at), 'heyfleet: wake for kq not queued to chat chat-1; its notices stay unread for inbox');
  assert.equal(
    lineOf('not-queued-some', at),
    'heyfleet: wake for kq not queued to chat chat-1; the hint shows its new notices at its next prompt, the others stay unread for inbox',
  );
  assert.equal(untoldLine('unknown', at), 'heyfleet: wake for kq in chat chat-1 may not have been queued; its notices stay unread for inbox');
  assert.equal(untoldLine('lost-before', at), 'heyfleet: lease lost before the wake for kq was queued to chat chat-1; nothing queued, nothing changed, this round stops; its notices stay unread for inbox');
  assert.equal(untoldLine('lost-in-flight', at), 'heyfleet: lease lost while the wake for kq was being queued to chat chat-1; it may have been queued; nothing changed, this round stops');
  assert.equal(untoldLine('not-opened', at), 'heyfleet: chat chat-1 could not be opened; its queued wake starts once the chat is open');
  for (const kind of UNTOLD_KINDS) assert.ok(!untoldLine(kind, at).endsWith('\n'), `${kind}: no newline`);
});

// ============================================================ recordUntold

test('recordUntold writes one row per message, with exactly { kind, at } in it', TIMEOUT, async (t) => {
  const w = world(t);
  recordUntold(w.store, { kind: 'unknown', chat: 'chat-a', messages: [M1, M2], now: NOW });
  const rows = untoldRows(w.store);
  assert.deepEqual(rows.map((r) => r.key), [keyOf(M1, 'chat-a'), keyOf(M2, 'chat-a')].sort());
  for (const row of rows) {
    assert.deepEqual(JSON.parse(row.value), { kind: 'unknown', at: NOW }, 'only the kind and the time');
    assert.deepEqual(Object.keys(JSON.parse(row.value)).sort(), ['at', 'kind'], 'nothing else');
  }
});

test('recordUntold writes nothing for an unknown kind, a chat that is not a non-empty string, or no messages', TIMEOUT, async (t) => {
  const w = world(t);
  for (const [what, args] of [
    ['an unknown kind', { kind: 'failed', chat: 'chat-a', messages: [M1] }],
    ['no kind', { chat: 'chat-a', messages: [M1] }],
    ['an empty chat', { kind: 'unknown', chat: '', messages: [M1] }],
    ['a chat that is a number', { kind: 'unknown', chat: 7, messages: [M1] }],
    ['no chat', { kind: 'unknown', messages: [M1] }],
    ['no messages', { kind: 'unknown', chat: 'chat-a', messages: [] }],
    ['messages missing', { kind: 'unknown', chat: 'chat-a' }],
  ]) {
    recordUntold(w.store, { ...args, now: NOW });
    assert.deepEqual(untoldRows(w.store), [], what);
  }
});

// Since 2026-12-28 a retry can owe a line for a notice and chat that already
// owe one (an uncertain retry after a failed opening, say), so a second
// outcome no longer replaces the first: both are kept until a tool server
// writes them. How they are stored is left to the code: they are read back
// through readUntold.
test('recordUntold: a second record for the same message and chat is kept beside the first; another chat has its own', TIMEOUT, async (t) => {
  const w = world(t);
  recordUntold(w.store, { kind: 'unknown', chat: 'chat-a', messages: [M1], now: NOW });
  recordUntold(w.store, { kind: 'not-opened', chat: 'chat-a', messages: [M1], now: NOW + 5 });
  recordUntold(w.store, { kind: 'lost-before', chat: 'chat-b', messages: [M1], now: NOW + 6 });
  assert.deepEqual(readUntold(w.store), [
    { message: M1, chat: 'chat-a', kind: 'unknown', at: NOW },
    { message: M1, chat: 'chat-a', kind: 'not-opened', at: NOW + 5 },
    { message: M1, chat: 'chat-b', kind: 'lost-before', at: NOW + 6 },
  ]);
});

test('recordUntold deletes the untold rows 7 days or more away from now (either way) and leaves younger ones and other state', TIMEOUT, async (t) => {
  const w = world(t);
  putRow(w.store, M1, 'chat-a', { kind: 'unknown', at: NOW - UNTOLD_MAX_AGE_MS });
  putRow(w.store, M2, 'chat-a', { kind: 'unknown', at: NOW - UNTOLD_MAX_AGE_MS + 1 });
  putRow(w.store, M3, 'chat-a', { kind: 'unknown', at: NOW + UNTOLD_MAX_AGE_MS });
  w.store.setState('codex-wake-chat:chat-a', JSON.stringify({ chat: 'chat-a', at: NOW }));
  recordUntold(w.store, { kind: 'not-queued', chat: 'chat-b', messages: [M4], now: NOW });
  assert.deepEqual(untoldRows(w.store).map((r) => r.key).sort(), [keyOf(M2, 'chat-a'), keyOf(M4, 'chat-b')].sort());
  assert.notEqual(w.store.getState('codex-wake-chat:chat-a'), null, 'other state stays');
});

// ============================================================ readUntold

test('readUntold gives every untold row as { message, chat, kind, at }, oldest first, and leaves out a row it cannot read', TIMEOUT, async (t) => {
  const w = world(t);
  assert.deepEqual(readUntold(w.store), [], 'none');
  putRow(w.store, M1, 'chat-a', { kind: 'unknown', at: NOW + 300 });
  putRow(w.store, M2, 'chat-b', { kind: 'not-queued', at: NOW + 100 });
  putRow(w.store, M3, 'chat-a', { kind: 'not-opened', at: NOW + 200 });
  putRow(w.store, M4, 'chat-c', 'garbage');
  w.store.setState('codex-wake-chat:chat-a', JSON.stringify({ chat: 'chat-a', at: NOW }));
  assert.deepEqual(readUntold(w.store), [
    { message: M2, chat: 'chat-b', kind: 'not-queued', at: NOW + 100 },
    { message: M3, chat: 'chat-a', kind: 'not-opened', at: NOW + 200 },
    { message: M1, chat: 'chat-a', kind: 'unknown', at: NOW + 300 },
  ]);
});

// ============================================================ tellUntold

test('tellUntold writes one line per (chat, kind, at), oldest first, with the chat\'s current name or "a name it no longer holds", and deletes the rows', TIMEOUT, async (t) => {
  const w = world(t);
  w.take('chat-a', 'alpha');
  // chat-a: two notices of one failed wake, then one uncertain wake; chat-b holds no name; chat-c a failed open.
  putRow(w.store, M1, 'chat-a', { kind: 'not-queued', at: NOW + 10 });
  putRow(w.store, M2, 'chat-a', { kind: 'not-queued', at: NOW + 10 });
  putRow(w.store, M3, 'chat-a', { kind: 'unknown', at: NOW + 20 });
  putRow(w.store, M4, 'chat-b', { kind: 'lost-in-flight', at: NOW + 5 });
  putRow(w.store, M1, 'chat-c', { kind: 'not-opened', at: NOW + 30 });
  const out = writer();
  assert.equal(tellUntold(w.store, { write: out.write, now: NOW + 60 }), 4, 'four lines');
  assert.deepEqual(out.texts, [
    `heyfleet: lease lost while the wake for ${GONE} was being queued to chat chat-b; it may have been queued; nothing changed, this round stops\n`,
    'heyfleet: wake for alpha not queued to chat chat-a; the hint shows at its next prompt\n',
    'heyfleet: wake for alpha in chat chat-a may not have been queued; its notices stay unread for inbox\n',
    'heyfleet: chat chat-c could not be opened; its queued wake starts once the chat is open\n',
  ]);
  assert.deepEqual(untoldRows(w.store), [], 'every row deleted');
  assert.equal(tellUntold(w.store, { write: out.write, now: NOW + 61 }), 0, 'nothing more');
  assert.equal(out.texts.length, 4);
});

test('tellUntold: the same kind at another time, or in another chat, is a line of its own', TIMEOUT, async (t) => {
  const w = world(t);
  w.take('chat-a', 'alpha');
  w.take('chat-b', 'beta');
  putRow(w.store, M1, 'chat-a', { kind: 'lost-before', at: NOW + 1 });
  putRow(w.store, M2, 'chat-a', { kind: 'lost-before', at: NOW + 2 });
  putRow(w.store, M3, 'chat-b', { kind: 'lost-before', at: NOW + 1 });
  const out = writer();
  assert.equal(tellUntold(w.store, { write: out.write, now: NOW + 60 }), 3);
  const line = (bot, chat) => `heyfleet: lease lost before the wake for ${bot} was queued to chat ${chat}; nothing queued, nothing changed, this round stops; its notices stay unread for inbox\n`;
  assert.deepEqual(out.texts.slice(2), [line('alpha', 'chat-a')], 'the later one last');
  assert.deepEqual(out.texts.slice(0, 2).sort(), [line('alpha', 'chat-a'), line('beta', 'chat-b')].sort(), 'the two at NOW + 1 first');
});

test('tellUntold: a write that throws stops it; that group and the later ones stay; it gives the count so far and does not throw; the next call writes them', TIMEOUT, async (t) => {
  const w = world(t);
  w.take('chat-a', 'alpha');
  putRow(w.store, M1, 'chat-a', { kind: 'not-queued', at: NOW + 1 });
  putRow(w.store, M2, 'chat-a', { kind: 'unknown', at: NOW + 2 });
  putRow(w.store, M3, 'chat-a', { kind: 'unknown', at: NOW + 2 });
  putRow(w.store, M4, 'chat-a', { kind: 'not-opened', at: NOW + 3 });
  const out = writer({ failAt: [2] });
  let count;
  assert.doesNotThrow(() => { count = tellUntold(w.store, { write: out.write, now: NOW + 60 }); });
  assert.equal(count, 1, 'one line written before the failure');
  assert.equal(out.calls, 2, 'no write after the one that threw');
  assert.deepEqual(untoldRows(w.store).map((r) => r.key).sort(), [keyOf(M2, 'chat-a'), keyOf(M3, 'chat-a'), keyOf(M4, 'chat-a')].sort(), 'the failed group and the later one stay');

  const next = writer();
  assert.equal(tellUntold(w.store, { write: next.write, now: NOW + 61 }), 2, 'the next call writes them');
  assert.deepEqual(next.texts, [
    'heyfleet: wake for alpha in chat chat-a may not have been queued; its notices stay unread for inbox\n',
    'heyfleet: chat chat-a could not be opened; its queued wake starts once the chat is open\n',
  ]);
  assert.deepEqual(untoldRows(w.store), []);
});

test('tellUntold deletes rows 7 days or more away (either way, or maxAgeMs) with no line, and writes the younger ones', TIMEOUT, async (t) => {
  const w = world(t);
  w.take('chat-a', 'alpha');
  putRow(w.store, M1, 'chat-a', { kind: 'not-queued', at: NOW - UNTOLD_MAX_AGE_MS });
  putRow(w.store, M2, 'chat-a', { kind: 'unknown', at: NOW + UNTOLD_MAX_AGE_MS });
  putRow(w.store, M3, 'chat-a', { kind: 'not-opened', at: NOW - UNTOLD_MAX_AGE_MS + 1 });
  const out = writer();
  assert.equal(tellUntold(w.store, { write: out.write, now: NOW }), 1);
  assert.deepEqual(out.texts, ['heyfleet: chat chat-a could not be opened; its queued wake starts once the chat is open\n']);
  assert.deepEqual(untoldRows(w.store), [], 'the old ones deleted with no line, the young one after its line');

  putRow(w.store, M4, 'chat-a', { kind: 'unknown', at: NOW - 1000 });
  const short = writer();
  assert.equal(tellUntold(w.store, { write: short.write, now: NOW, maxAgeMs: 1000 }), 0, 'maxAgeMs: older than it, no line');
  assert.deepEqual(short.texts, []);
  assert.deepEqual(untoldRows(w.store), []);
});

test('tellUntold with no rows writes nothing and gives 0', TIMEOUT, async (t) => {
  const w = world(t);
  const out = writer();
  assert.equal(tellUntold(w.store, { write: out.write, now: NOW }), 0);
  assert.equal(out.calls, 0);
});

test('tellUntold from two connections, one after the other, writes each line once', TIMEOUT, async (t) => {
  const w = world(t);
  w.take('chat-a', 'alpha');
  putRow(w.store, M1, 'chat-a', { kind: 'not-queued', at: NOW + 1 });
  putRow(w.store, M2, 'chat-a', { kind: 'unknown', at: NOW + 2 });
  const other = openStore(w.ctx.file);
  w.s.onCleanup(() => other.close());
  const a = writer();
  const b = writer();
  const counts = [tellUntold(w.store, { write: a.write, now: NOW + 60 }), tellUntold(other, { write: b.write, now: NOW + 60 })];
  assert.deepEqual(counts, [2, 0]);
  assert.equal(a.texts.length + b.texts.length, 2);
});

// Two processes on one store file call tellUntold at the same moment.
const TELL_CHILD_SCRIPT = [
  "const [untoldUrl, storeUrl, file, nowArg] = process.argv.slice(2);",
  "const { tellUntold } = await import(untoldUrl);",
  "const { openStore } = await import(storeUrl);",
  "const now = Number(nowArg);",
  "const store = openStore(file);",
  "const lines = [];",
  "await new Promise((resolve) => {",
  "  process.once('message', (msg) => {",
  "    if (msg?.cmd === 'go') resolve();",
  "  });",
  "  process.send({ type: 'ready' });",
  "});",
  "if (process.connected) process.disconnect();",
  "const count = tellUntold(store, { write: (text) => lines.push(text), now });",
  "store.close();",
  "process.stdout.write(JSON.stringify({ count, lines }));",
].join('\n');

test('tellUntold from two processes at once writes each line once', { skip: process.platform === 'win32', timeout: 60_000 }, async (t) => {
  const w = world(t);
  w.take('chat-a', 'alpha');
  const rows = 40;
  for (let n = 0; n < rows; n += 1) putRow(w.store, n.toString(16).padStart(32, '0'), 'chat-a', { kind: 'not-queued', at: NOW + n });
  const script = path.join(w.s.dir, 'tell-child.mjs');
  const untoldUrl = pathToFileURL(path.join(scriptsDir, 'untold.js')).href;
  const storeUrl = pathToFileURL(path.join(repoRoot, 'core', 'store.js')).href;
  fs.writeFileSync(script, TELL_CHILD_SCRIPT);
  const kids = [0, 1].map(() => {
    const proc = spawn(
      process.execPath,
      [script, untoldUrl, storeUrl, w.ctx.file, String(NOW + rows + 60)],
      { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: { PATH: path.dirname(process.execPath) } },
    );
    const kid = { proc, out: '', err: '' };
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d) => { kid.out += d; });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => { kid.err += d; });
    kid.exited = new Promise((resolve) => proc.once('close', (code) => resolve(code)));
    kid.ready = new Promise((resolve, reject) => {
      const onMessage = (msg) => {
        if (msg?.type !== 'ready') return;
        proc.removeListener('exit', onExit);
        resolve();
      };
      const onExit = (code, signal) => {
        proc.removeListener('message', onMessage);
        reject(new Error(`child exited before ready (code ${code}, signal ${signal}). stderr: ${kid.err}`));
      };
      proc.on('message', onMessage);
      proc.once('exit', onExit);
    });
    return kid;
  });
  w.s.onCleanup(async () => {
    for (const k of kids) {
      if (k.proc.exitCode === null && k.proc.signalCode === null) k.proc.kill('SIGKILL');
    }
    await Promise.all(kids.map((k) => k.exited));
  });
  await Promise.all(kids.map((k) => k.ready));
  for (const k of kids) k.proc.send({ cmd: 'go' });
  const codes = await Promise.all(kids.map((k) => k.exited));
  for (const [i, k] of kids.entries()) assert.equal(codes[i], 0, `child ${i} exit code; stderr: ${k.err}`);
  const results = kids.map((k) => JSON.parse(k.out));
  const lines = results.flatMap((r) => r.lines);
  assert.equal(lines.length, rows, `each line once in all: ${results.map((r) => r.count)}`);
  assert.equal(results[0].count + results[1].count, rows);
  assert.deepEqual(untoldRows(w.store), [], 'every row deleted');
});
