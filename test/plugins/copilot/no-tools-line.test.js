// Tests of the line that tells the agent of a resumed Copilot chat that
// Copilot did not start Heyfleet's tools in it:
// plugins/copilot/scripts/session-start.js sessionStartAnswer.
//
// Requirement: openspec/changes/copilot-says-when-its-tools-did-not-start,
// specs/harness-plugins/spec.md "Copilot says when it did not start Heyfleet's
// tools in a chat" (the hook part and its scenarios), and design.md "The hook":
// sessionStartAnswer first does what sessionStartFor does (gate, store,
// claim, unread hint); then, only for source `resume` and a chat that holds a
// name, it asks whether a server of that chat runs; on no it waits about
// 1.5 s (waitMs, default 1500, through the injected sleep) and asks again; on
// a second no it adds the line to additionalContext, after the unread hint on
// a line of its own. "Cannot tell" (a running record with no chat, a folder
// that cannot be read), a running server of that chat, or an error: no line,
// and the rest of the answer as without the look.
//
// The line is written out here, never taken from the code. Records are
// written by hand in the spec's format into
// <home>/.heyfleet/copilot/servers/<pid>.json; whether a process runs is
// injected (isAlive). Process ancestry is a fake table (helpers appAncestry).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { scratch } from '../../core/helpers/procs.js';
import { T0, MINUTE } from '../../core/helpers/messages.js';
import {
  CHAT_1, CHAT_2, CHAT_3, EMPTY, unreadLine, loadSessionStart,
  appAncestry, lookups, sessionStartInput, copilotStore, setIdentity,
  copilotDir, snapshot, listTree, announcedCount,
} from './helpers.js';

const NOW = T0 + 5 * MINUTE;
const T = { timeout: 20_000 };

// The line of the MODIFIED requirement in openspec/changes/copilot-starts-its-tools-again
// (2026-12-28): the start tool first, /mcp reload second, a new chat last.
const LINE =
  "heyfleet: Heyfleet's tools were not running in this chat when it came back. If you need them now, for unread notices or because your user asked, " +
  'call the tool heyfleet_start_tools once to start them again, then use them. If they still do not run, ask your user to type /mcp reload in this chat and send it ' +
  '(it restarts the tools and uses no AI turn), then try again. If the tools are still missing after that, they should open a new chat.';

const withLine = (hint) => JSON.stringify({ additionalContext: hint ? `${hint}\n${LINE}` : LINE });
const hintOnly = (n, name) => JSON.stringify({ additionalContext: unreadLine(n, name) });

const on = () => ({ env: {}, ...lookups(appAncestry()) });
const resume = (sessionId = CHAT_1) => sessionStartInput({ sessionId, source: 'resume' });

// A home with a seeded Copilot store (B and C are friends of A) and a fresh
// servers/ folder.
function world(t) {
  const s = scratch(t, 'issue119-line-');
  const home = path.join(s.dir, 'home');
  const ctx = copilotStore(s, home);
  const servers = path.join(copilotDir(home), 'servers');
  fs.mkdirSync(servers, { recursive: true });
  const take = (chat, name, chatName = 'home') => setIdentity(ctx.store, chat, name, chatName);
  const record = (pid, chat) => fs.writeFileSync(path.join(servers, `${pid}.json`), JSON.stringify({ chat, pid, startedAt: NOW - 1000 }));
  return { s, home, ctx, servers, take, record };
}

const alive = (...pids) => {
  const live = new Set(pids);
  return (pid) => live.has(pid);
};

// sleep(ms): records each wait, then runs `during` (a record written while
// the hook waits), and resolves at once.
function sleeper(during = () => {}) {
  const waits = [];
  return { waits, sleep: async (ms) => { waits.push(ms); during(); } };
}

async function answerOf(w, { input = resume(), isAlive = alive(), sleep = sleeper().sleep, ...rest } = {}) {
  const { sessionStartAnswer } = await loadSessionStart();
  const out = sessionStartAnswer({ input, home: w.home, now: NOW, isAlive, sleep, ...on(), ...rest });
  assert.ok(out && typeof out.then === 'function', 'sessionStartAnswer gives a promise');
  const text = await out;
  assert.equal(typeof text, 'string', 'it resolves with the hook\'s JSON answer');
  return text;
}

// ============================================================ the line

test('resumed chat with no server: the line alone when there is no unread notice, after a second look of 1500 ms', T, async (t) => {
  const w = world(t);
  await w.take(CHAT_1, 'kq');
  const z = sleeper();
  const out = await answerOf(w, { sleep: z.sleep });
  assert.equal(out, withLine(null));
  assert.deepEqual(JSON.parse(out), { additionalContext: LINE });
  assert.deepEqual(z.waits, [1500], 'one wait, of 1.5 s, by default');
});

test('resumed chat with no server and unread notices: the hint first, then the line on a line of its own; the next resume gives the line alone', T, async (t) => {
  const w = world(t);
  await w.take(CHAT_1, 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', body: 'SECRET-NOTICE-TEXT' }, { n: 2, toBot: 'kq', wake: true }]);
  const first = await answerOf(w);
  assert.equal(first, withLine(unreadLine(2, 'kq')));
  assert.deepEqual(JSON.parse(first), { additionalContext: `heyfleet: 2 unread for kq\n${LINE}` });
  assert.ok(!first.includes('SECRET-NOTICE-TEXT'), 'no notice text');
  assert.equal(announcedCount(w.ctx.store), 2, 'the notices were claimed as before');
  assert.equal(await answerOf(w), withLine(null), 'already claimed: the line alone');
});

test('waitMs sets the wait of the second look', T, async (t) => {
  const w = world(t);
  await w.take(CHAT_1, 'kq');
  const z = sleeper();
  assert.equal(await answerOf(w, { sleep: z.sleep, waitMs: 25 }), withLine(null));
  assert.deepEqual(z.waits, [25]);
});

test('only other records: another chat\'s running server, this chat\'s ended server, and unreadable records all give the line', T, async (t) => {
  const w = world(t);
  await w.take(CHAT_1, 'kq');
  await w.take(CHAT_2, 'ops');
  w.record(200, CHAT_2); // runs, another chat
  w.record(100, CHAT_1); // this chat, ended
  w.record(300, null); // no chat, ended
  fs.writeFileSync(path.join(w.servers, '400.json'), '{"chat": "' + CHAT_1); // cannot be parsed
  const isAlive = alive(200);
  assert.equal(await answerOf(w, { isAlive }), withLine(null), 'CHAT_1');
  assert.equal(await answerOf(w, { input: resume(CHAT_2), isAlive }), EMPTY, 'the contrast: CHAT_2, whose server runs');
});

test('the second look is a real second look: a server that is gone at both looks gives the line, and isAlive is asked again after the wait', T, async (t) => {
  const w = world(t);
  await w.take(CHAT_1, 'kq');
  w.record(100, CHAT_1);
  const asked = [];
  const isAlive = (pid) => { asked.push(pid); return false; };
  const z = sleeper(() => asked.push('slept'));
  assert.equal(await answerOf(w, { isAlive, sleep: z.sleep }), withLine(null));
  const at = asked.indexOf('slept');
  assert.ok(at > 0, `asked before the wait: ${JSON.stringify(asked)}`);
  assert.ok(asked.slice(at + 1).includes(100), `asked again after the wait: ${JSON.stringify(asked)}`);
});

// ============================================================ no line

test('resumed chat whose server runs: no line, the answer as today, and no wait', T, async (t) => {
  const w = world(t);
  await w.take(CHAT_1, 'kq');
  w.record(4242, CHAT_1);
  const z = sleeper();
  assert.equal(await answerOf(w, { isAlive: alive(4242), sleep: z.sleep }), EMPTY, 'no unread notice: {}');
  assert.deepEqual(z.waits, [], 'no second look');

  await w.ctx.seed([{ n: 1, toBot: 'kq' }]);
  assert.equal(await answerOf(w, { isAlive: alive(4242), sleep: z.sleep }), hintOnly(1, 'kq'), 'the hint alone');
  assert.deepEqual(z.waits, []);
});

test('the server starts during the second look: no line', T, async (t) => {
  const w = world(t);
  await w.take(CHAT_1, 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq' }]);
  const z = sleeper(() => w.record(4242, CHAT_1));
  assert.equal(await answerOf(w, { isAlive: alive(4242), sleep: z.sleep }), hintOnly(1, 'kq'));
  assert.deepEqual(z.waits, [1500], 'it waited once');
});

test('the server starts during the second look with no servers folder at first: no line', T, async (t) => {
  const w = world(t);
  await w.take(CHAT_1, 'kq');
  fs.rmSync(w.servers, { recursive: true });
  const z = sleeper(() => {
    fs.mkdirSync(w.servers, { recursive: true });
    w.record(4242, CHAT_1);
  });
  assert.equal(await answerOf(w, { isAlive: alive(4242), sleep: z.sleep }), EMPTY);
});

test('a server that does not know its chat: a running record with no chat id means no line', T, async (t) => {
  const w = world(t);
  await w.take(CHAT_1, 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq' }]);
  w.record(300, null);
  w.record(200, CHAT_2);
  assert.equal(await answerOf(w, { isAlive: alive(200, 300) }), hintOnly(1, 'kq'));
});

for (const source of ['new', 'startup']) {
  test(`source ${source}: no line and no wait, whatever the records say`, T, async (t) => {
    const w = world(t);
    await w.take(CHAT_1, 'kq');
    w.record(200, CHAT_2);
    const z = sleeper();
    const input = sessionStartInput({ sessionId: CHAT_1, source });
    assert.equal(await answerOf(w, { input, isAlive: alive(200), sleep: z.sleep }), EMPTY, 'no unread notice');
    await w.ctx.seed([{ n: 1, toBot: 'kq' }]);
    assert.equal(await answerOf(w, { input, isAlive: alive(200), sleep: z.sleep }), hintOnly(1, 'kq'), 'with a notice: the hint alone');
    assert.deepEqual(z.waits, []);
  });
}

test('other sources (none, clear, a number): no line', T, async (t) => {
  const w = world(t);
  await w.take(CHAT_1, 'kq');
  for (const source of [undefined, 'clear', 'Resume', 'resume ', 1]) {
    const z = sleeper();
    const input = sessionStartInput({ sessionId: CHAT_1, source });
    assert.equal(await answerOf(w, { input, sleep: z.sleep }), EMPTY, JSON.stringify(source));
    assert.deepEqual(z.waits, [], JSON.stringify(source));
  }
});

test('a resumed chat that holds no name: no line and no wait, also when another chat holds one', T, async (t) => {
  const w = world(t);
  await w.take(CHAT_2, 'ops');
  await w.ctx.seed([{ n: 1, toBot: 'kq' }]);
  const z = sleeper();
  assert.equal(await answerOf(w, { input: resume(CHAT_3), sleep: z.sleep }), EMPTY);
  assert.deepEqual(z.waits, []);
  assert.equal(announcedCount(w.ctx.store), 0, 'claimed nothing');
});

test('the check fails: no servers folder, servers is a file, or isAlive throws: no line, and the unread hint as without the look', T, async (t) => {
  const cases = [
    ['no servers folder', (w) => fs.rmSync(w.servers, { recursive: true }), alive()],
    ['servers is a file', (w) => { fs.rmSync(w.servers, { recursive: true }); fs.writeFileSync(w.servers, 'not a folder'); }, alive()],
    ['isAlive throws', (w) => w.record(4242, CHAT_1), () => { throw new Error('kill failed'); }],
    ['isAlive throws on a record with no chat', (w) => w.record(300, null), () => { throw new Error('kill failed'); }],
  ];
  for (const [what, prepare, isAlive] of cases) {
    const w = world(t);
    await w.take(CHAT_1, 'kq');
    prepare(w);
    assert.equal(await answerOf(w, { isAlive }), EMPTY, `${what}: no notice`);
    await w.ctx.seed([{ n: 1, toBot: 'kq' }]);
    assert.equal(await answerOf(w, { isAlive }), hintOnly(1, 'kq'), `${what}: the hint`);
    assert.equal(announcedCount(w.ctx.store), 1, `${what}: claimed as before`);
  }
});

test('the check fails only at the second look (servers becomes a file during the wait): no line', T, async (t) => {
  const w = world(t);
  await w.take(CHAT_1, 'kq');
  const z = sleeper(() => {
    fs.rmSync(w.servers, { recursive: true });
    fs.writeFileSync(w.servers, 'not a folder');
  });
  assert.equal(await answerOf(w, { sleep: z.sleep }), EMPTY);
  assert.deepEqual(z.waits, [1500]);
});

test('the hook writes no start record and removes none', T, async (t) => {
  const w = world(t);
  await w.take(CHAT_1, 'kq');
  w.record(100, CHAT_1); // ended
  w.record(200, CHAT_2); // runs
  const before = snapshot(w.servers);
  assert.equal(await answerOf(w, { isAlive: alive(200) }), withLine(null));
  assert.deepEqual(snapshot(w.servers), before, 'servers/ untouched');
});

// ============================================================ the gate and the store come first

test('gate off: {} for a resumed chat with a name and no server, nothing changed, no wait', T, async (t) => {
  const w = world(t);
  await w.take(CHAT_1, 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq' }]);
  const heyfleet = path.join(w.home, '.heyfleet');
  const before = snapshot(heyfleet);
  const z = sleeper();
  const { sessionStartAnswer } = await loadSessionStart();
  for (const env of [{ ORCA_PANE_KEY: 'x' }, { ORCA_PANE_KEY: '' }]) {
    const out = await sessionStartAnswer({ input: resume(), env, home: w.home, now: NOW, isAlive: alive(), sleep: z.sleep, ...lookups(appAncestry()) });
    assert.equal(out, EMPTY, JSON.stringify(env));
  }
  assert.deepEqual(z.waits, []);
  assert.deepEqual(snapshot(heyfleet), before, 'nothing under .heyfleet changed');
  assert.equal(announcedCount(w.ctx.store), 0, 'no claim');
});

test('no store, or no sessionId: {} and nothing created', T, async (t) => {
  const s = scratch(t, 'issue119-bare-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(path.join(copilotDir(home), 'servers'), { recursive: true });
  const z = sleeper();
  const { sessionStartAnswer } = await loadSessionStart();
  const call = (input) => sessionStartAnswer({ input, home, now: NOW, isAlive: alive(), sleep: z.sleep, ...on() });
  assert.equal(await call(resume()), EMPTY, 'no store');
  assert.equal(await call(sessionStartInput({ sessionId: undefined, source: 'resume' })), EMPTY, 'no sessionId');
  assert.equal(await call(null), EMPTY, 'no input');
  assert.deepEqual(z.waits, []);
  assert.deepEqual(listTree(path.join(home, '.heyfleet')), ['copilot', 'copilot/servers'], 'nothing created');
});

test('sessionStartFor stays as it was: synchronous, and no line for a resumed chat with no server', T, async (t) => {
  const { sessionStartFor } = await loadSessionStart();
  const w = world(t);
  await w.take(CHAT_1, 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq' }]);
  const out = sessionStartFor({ input: resume(), home: w.home, now: NOW, ...on() });
  assert.equal(out, hintOnly(1, 'kq'));
});
