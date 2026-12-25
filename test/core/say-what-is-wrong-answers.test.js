// Tests that whoami, send and inbox send no chat to a step that cannot work
// for it.
//
// Written by another author than the code, from the requirement (spec
// harness-plugins "An answer fits the chat that asked"; message-delivery "A
// temporary chat sends with a reply-to") and the public
// interface: createTools, whose tools take { chat } or { worker: true } as
// their second argument, and the tools as MCP gives them (startToolServer).
// The Orca tool server has its own tests in
// test/plugins/orca/say-what-is-wrong.test.js.

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTools } from '../../core/tools.js';
import { startToolServer } from '../../core/tool-server.js';
import { startAntigravityToolServer } from '../../plugins/antigravity/scripts/server.js';
import { chatIdentity, issueTicket } from '../../core/chats.js';
import { loadOrCreateIdentity } from '../../core/identity.js';
import { openStore } from '../../core/store.js';
import { scratch } from './helpers/procs.js';
import { A, NOW, ACCOUNT_A, outboxRows, setup as setupStore } from './helpers/messages.js';
import { fakeGoogle } from './helpers/google.js';
import { mcpStreams, mcpClient } from './helpers/mcp-client.js';
import { APP_LS } from '../plugins/antigravity/helpers.js';

const T = { timeout: 60_000 };
const TO = 'owner/mac-b/codex/kq';
const CHAT = '44000000-0000-4000-8000-0000000000c1';
const NOT_KNOWN = 'not set: this harness did not say which chat calls';
const NO_NAME = 'this chat has no name, so a send needs reply_to, an address that a chat holds';
const FORBIDDEN_BOT_WORDS = /(?<![a-z])bots?(?![a-z])/i;

function makeTools(t, harness) {
  const ctx = setupStore(t, { prefix: 'wrong-answers-' });
  const tools = createTools({
    store: ctx.store,
    identity: A,
    address: `owner/mac-a/${harness}`,
    account: ACCOUNT_A,
    robot: null,
    submitTimeoutMs: 2000,
    pollMs: 10,
    kick: () => {},
    clock: () => NOW,
    log: () => {},
  });
  return { ...ctx, tools };
}

// ------------------------------------------------------------ a worker

// It says what a worker is and how it sends, and names no step that fails.
function assertWorkerAnswer(text, what) {
  assert.match(text, /\bworker\b/i, `${what}: says that it is a worker: ${text}`);
  assert.match(text, /\btemporary\b/i, `${what}: says that it is temporary: ${text}`);
  assert.match(text, /\bfrom\b/, `${what}: names from: ${text}`);
  assert.match(text, /\breply_to\b/, `${what}: names reply_to: ${text}`);
  assert.doesNotMatch(text, /\b(with|call|use|run) whoami\b/i, `${what}: whoami is no step for it: ${text}`);
  // "cannot set a name" is true and may stand there; "set a name" may not.
  assert.doesNotMatch(text, /(?<!\b(cannot|can't|not|never) )\bset (a|this chat's|the chat's) name\b|\bgive only name\b/i, `${what}: it can set no name: ${text}`);
  assert.doesNotMatch(text, /did not say/i, `${what}: who calls is known: ${text}`);
}

describe('a worker of an Orca bot', () => {
  for (const [what, args] of [
    ['no name', {}],
    ['a name', { name: 'kq' }],
    ['a name by its older alias', { bot: 'kq' }],
    ['a name and a chat name', { name: 'kq', chat: 'review' }],
    ['two names', { name: 'kq', bot: 'ops' }],
    ['a name with other characters', { name: 'Not A Name' }],
  ]) {
    test(`whoami with ${what}: a worker is temporary, and from and reply_to are the way`, T, async (t) => {
      const { store, tools } = makeTools(t, 'orca');
      const out = await tools.whoami(args, { worker: true });
      assertWorkerAnswer(out.text, 'whoami');
      assert.match(out.text, /no identity/i, out.text);
      assert.equal(out.identity, null);
      assert.equal(store.db.prepare('SELECT count(*) AS n FROM chats').get().n, 0, 'no name is set');
    });
  }

  test('whoami without a name still gives the address, the friend code and the account', T, async (t) => {
    const { tools } = makeTools(t, 'orca');
    const worker = await tools.whoami({}, { worker: true });
    const other = await tools.whoami({}, { chat: null });
    assert.equal(worker.status, 'ok');
    for (const field of ['address', 'code', 'account']) {
      assert.equal(worker[field], other[field], field);
      assert.ok(worker.text.includes(worker[field]), `${field}: ${worker.text}`);
    }
  });

  test('send without reply_to: not sent, and why', T, async (t) => {
    const { store, tools } = makeTools(t, 'orca');
    for (const args of [{ to: TO, body: 'done' }, { from: 'kq', to: TO, body: 'done' }, { from: 'kq', to: TO, body: 'done', reply_to: null }]) {
      const out = await tools.send(args, { worker: true });
      assert.equal(out.status, 'not-sent');
      assertWorkerAnswer(out.text, 'send');
    }
    assert.deepEqual(outboxRows(store), []);
  });

  test('inbox: a worker has none', T, async (t) => {
    const { tools } = makeTools(t, 'orca');
    const out = await tools.inbox({}, { worker: true });
    assert.equal(out.status, 'no-identity');
    assert.deepEqual(out.notices, []);
    assertWorkerAnswer(out.text, 'inbox');
    assert.match(out.text, /no identity/i, out.text);
    assert.match(out.text, /\binbox\b/i, out.text);
  });
});

// Since 2026-12-23 the answers say what is missing and offer no name: an agent
// that reads how to take one takes a name that its user has not asked for, and
// may take it from another chat.
const OFFER = /whoami|\bset (a|this chat's) name\b/i;
const RECEIVES_NOTHING = 'this chat: no name, so it receives nothing (a temporary chat: send with from and reply_to)';
const NO_INBOX = 'this chat has no name, so it has no inbox';

describe('a chat with no name', () => {
  for (const harness of ['claude-code', 'codex', 'orca', 'antigravity', 'copilot']) {
    test(`${harness}: whoami, send and inbox say what is missing, with a ticket and without one, and none offers to take a name`, T, async (t) => {
      const { store, tools } = makeTools(t, harness);
      for (const calling of [undefined, { chat: null }, { chat: '' }, { chat: CHAT }]) {
        const known = calling?.chat === CHAT;
        const who = await tools.whoami({}, calling);
        assert.equal(who.text.split('\n')[1], RECEIVES_NOTHING);
        const sent = await tools.send({ from: 'kq', to: TO, body: 'done' }, calling);
        assert.equal(sent.text, `not sent: ${NO_NAME}`);
        const inbox = await tools.inbox({}, calling);
        if (harness === 'codex' && !known) assert.ok(inbox.text.startsWith(`${NO_INBOX}. The plugin's hooks did not run in this chat. `), inbox.text);
        else assert.equal(inbox.text, NO_INBOX);
        const answers = [who, sent, inbox];
        if (!known) {
          const named = await tools.whoami({ name: 'kq' }, calling);
          assert.equal(named.text.split('\n')[1], RECEIVES_NOTHING);
          answers.push(named);
        }
        for (const { text } of answers) assert.doesNotMatch(text, OFFER, text);
      }
      assert.deepEqual(outboxRows(store), []);
    });
  }
});

describe('a chat that is no worker', () => {
  for (const harness of ['claude-code', 'orca', 'antigravity', 'copilot']) {
    test(`${harness}: whoami with a name says that nobody named the calling chat, and no answer speaks of a worker or a terminal`, T, async (t) => {
      const { tools } = makeTools(t, harness);
      for (const calling of [undefined, {}, { chat: null }, { chat: null, worker: false }]) {
        const named = await tools.whoami({ name: 'kq' }, calling);
        assert.equal(named.status, 'no-identity');
        assert.ok(named.text.includes(NOT_KNOWN), named.text);
        assert.doesNotMatch(named.text, /\bworker\b|\bterminal\b/i, named.text);
      }
      for (const calling of [{ chat: null }, { chat: CHAT }]) {
        const inbox = await tools.inbox({}, calling);
        assert.doesNotMatch(inbox.text, /\bworker\b|\bterminal\b/i, inbox.text);
      }
    });
  }
});

// ------------------------------------------------------------ Codex without a ticket

describe('a Codex chat whose call has no ticket of the hook', () => {
  function assertBothCauses(text, what) {
    // Started in a terminal: no name, and a new chat in the app is the way out.
    assert.match(text, /\bterminal\b[^\n]*\b(no|not|cannot|never)\b[^\n]*\bname\b/i, `${what}: which can take no name: ${text}`);
    assert.match(text, /\bnew chat\b[^\n]*\bCodex app\b/i, `${what}: a new chat in the Codex app helps: ${text}`);
    // Started in the app: Codex runs a hook only when it is switched on and
    // trusted, so the step is both, in one sentence.
    assert.ok(text.includes('Settings > Hooks'), `${what}: ${text}`);
    assert.match(
      text,
      /\bstarted in the app\b[^.]*\bswitch on\b[^.]*\btrust\b[^.]*\bhooks\b[^.]*Settings > Hooks[^.]*\bCodex app\b/i,
      `${what}: switch on and trust the hooks: ${text}`,
    );
    assert.doesNotMatch(text, FORBIDDEN_BOT_WORDS, `${what}: ${text}`);
  }

  test('whoami with a name: both causes, each with its step', T, async (t) => {
    const { tools } = makeTools(t, 'codex');
    for (const calling of [undefined, { chat: null }, { chat: '' }]) {
      for (const args of [{ name: 'kq' }, { bot: 'kq' }, { name: 'kq', chat: 'review' }]) {
        assertBothCauses((await tools.whoami(args, calling)).text, `whoami ${JSON.stringify(args)}`);
      }
    }
  });

  test('inbox: both causes, each with its step', T, async (t) => {
    const { tools } = makeTools(t, 'codex');
    for (const calling of [undefined, { chat: null }, { chat: '' }]) {
      assertBothCauses((await tools.inbox({}, calling)).text, 'inbox');
    }
  });

  const NAMED = [{}, { name: 'kq' }, { bot: 'kq' }, { name: 'kq', chat: 'review' }];

  test('whoami without a ticket, with and without a name: no line offers to set a name', T, async (t) => {
    const { tools } = makeTools(t, 'codex');
    for (const calling of [undefined, { chat: null }, { chat: '' }]) {
      for (const args of NAMED) {
        const { text } = await tools.whoami(args, calling);
        assert.doesNotMatch(text, OFFER, `${JSON.stringify(args)}: ${text}`);
        for (const word of [/no name/i, /\bfrom\b/, /\breply_to\b/]) assert.match(text, word, 'a temporary chat can still send');
      }
    }
  });

  test('the same through the tool server of Codex', T, async (t) => {
    const s = scratch(t, 'wrong-codex-');
    const home = path.join(s.dir, 'home');
    const dir = path.join(home, '.heyfleet', 'codex');
    loadOrCreateIdentity(dir);
    const config = { v: 1, harness: 'codex', person: 'owner', machine: 'mac-a', project: 'heyfleet-test', account: ACCOUNT_A, robot: null };
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 20_000 });
    const none = async () => {
      throw new Error('no token in these tests');
    };
    const server = await startToolServer({
      harness: 'codex', home, input, output, pubsub: fakeGoogle().client('server'), tokens: { idToken: none, accessToken: none }, mailroom: { onError: () => {} },
    });
    const store = openStore(path.join(dir, 'store.db'));
    try {
      await client.initialize();
      for (const args of [...NAMED, { chat_ticket: 'f'.repeat(32) }]) {
        const text = await client.text('whoami', args);
        assert.match(text, /no name/i, text);
        assert.doesNotMatch(text, OFFER, `${JSON.stringify(args)}: ${text}`);
      }
      const ticket = () => issueTicket(store, { chat: CHAT });
      assert.equal((await client.text('whoami', { chat_ticket: ticket() })).split('\n')[1], RECEIVES_NOTHING);
      assert.equal(await client.text('inbox', { chat_ticket: ticket() }), NO_INBOX);
      for (const extra of [{}, { chat_ticket: ticket() }]) {
        assert.equal(await client.text('send', { from: 'kq', to: TO, body: 'done', ...extra }), `not sent: ${NO_NAME}`);
      }
    } finally {
      store.close();
      client.end();
      await server.closed;
    }
  });

  test('with a ticket there is no word of a terminal or of hooks', T, async (t) => {
    const { store, tools } = makeTools(t, 'codex');
    const inbox = await tools.inbox({}, { chat: CHAT });
    const named = await tools.whoami({ name: 'kq' }, { chat: CHAT });
    assert.deepEqual(chatIdentity(store, CHAT), { bot: 'kq', name: 'home' });
    for (const { text } of [inbox, named]) assert.doesNotMatch(text, /\bterminal\b|\bhooks?\b/i, text);
  });
});

// ------------------------------------------------------------ the description

describe('the description of whoami outside Orca', () => {
  const START = {
    'claude-code': (o) => startToolServer({ harness: 'claude-code', ...o }),
    codex: (o) => startToolServer({ harness: 'codex', ...o }),
    copilot: (o) => startToolServer({ harness: 'copilot', ...o }),
    antigravity: (o) => startAntigravityToolServer({ env: {}, parentExecutable: APP_LS, ...o }),
  };
  for (const [harness, start] of Object.entries(START)) {
    test(`${harness}: the chat name still defaults to home, and no Orca bot is named`, T, async (t) => {
      const s = scratch(t, 'wrong-list-');
      const { input, output } = mcpStreams();
      const client = mcpClient(input, output, { timeoutMs: 20_000 });
      const server = await start({ home: path.join(s.dir, 'home'), input, output });
      try {
        await client.initialize();
        const { tools } = (await client.request('tools/list')).result;
        const whoami = tools.find((tool) => tool.name === 'whoami');
        assert.match(whoami.description, /default home/);
        assert.match(whoami.inputSchema.properties.chat.description, /default home/);
        assert.doesNotMatch(JSON.stringify(whoami), /Orca/, 'nothing about Orca');
      } finally {
        client.end();
        await server.closed;
      }
    });
  }
});
