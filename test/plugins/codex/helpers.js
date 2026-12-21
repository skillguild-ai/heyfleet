// Shared helpers for the Codex plugin tests (issue 16.1). Not a test file (no
// .test.js suffix).
//
// - pluginDir: plugins/codex, the folder Codex installs.
// - codexStore: the Codex identity's store at <home>/.agent-msg/codex/store.db
//   (interface.md R4), with B and C made friends of A, and notices seeded
//   through receiveBatch (the real path, as test/core/notices.test.js does).
// - transcript: a Codex chat record whose first line is the session_meta line
//   the spike saw (design.md "Codex app spike": `originator` `Codex Desktop`
//   in the app, `orca_desktop` under Orca).
// - makeHome: a home folder set up for one harness, as `agent-msg setup`
//   leaves it (the same shape as test/core/tool-server.test.js).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';
import { loadOrCreateIdentity } from '../../../core/identity.js';
import { idText } from '../../../core/friends.js';
import { cardKeys } from '../../../core/directory.js';
import { friendCode } from '../../../core/friend-code.js';
import * as receive from '../../../core/receive.js';
import { pathToFileURL } from 'node:url';
import { repoRoot } from '../../core/helpers/procs.js';
import {
  A, B, C, T0, DAY, HOUR,
  SUBSCRIPTION, certs, hex, mid, notice, befriend, storeCardOf, fakePubSub,
} from '../../core/helpers/messages.js';

export const pluginDir = path.join(repoRoot, 'plugins', 'codex');
export const scriptsDir = path.join(pluginDir, 'scripts');

// The Codex app's own codex, the parent of its tool servers (spike, task 3).
export const APP_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/codex';

// Mailroom timings fast enough for a test (as FAST in test/core/tool-server.test.js).
export const FAST = { takeoverMs: 300, renewMs: 50, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
// The same for a server whose lease the test takes over for a while: at 300 ms,
// a process that stands still for longer than that can run the server's try
// before the test's lease renews, and the server then wins the lease back by the
// rules. A release sets the heartbeat to 0, so it still takes a free lease at once.
export const FAST_LONG_LEASE = { ...FAST, takeoverMs: 600_000 };

export const TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests: idToken must not be called');
  },
  async accessToken() {
    throw new Error('the tool server gets no access token from the test');
  },
};

export const TOOL_NAMES = ['friends', 'inbox', 'send', 'whoami'];

export const PROJECT = 'agent-msg-test';

// The JSON object R4 asks the hook to print, for the given hint lines.
export function hintObject(...lines) {
  return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: lines.join('\n') } };
}

// An environment with no ORCA_ variable, whatever the test runner's has.
export function envWithoutOrca(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('ORCA_')) env[k] = v;
  return { ...env, ...extra };
}

export function within(promise, ms, what) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not happen within ${ms} ms`)), ms);
    }),
  ]);
}

// Every file and folder under dir, as sorted relative paths ([] when dir is missing).
export function listTree(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (abs, rel) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      out.push(r);
      if (entry.isDirectory()) walk(path.join(abs, entry.name), r);
    }
  };
  walk(dir, '');
  return out.sort();
}

// ------------------------------------------------------------ transcripts

// Writes a Codex chat record: a session_meta first line with `originator`,
// then one more line. `firstLine` replaces the first line as given (a string).
export function transcript(dir, originator, { name = `rollout-${originator ?? 'x'}.jsonl`, firstLine, rest = '' } = {}) {
  const file = path.join(dir, name);
  const first =
    firstLine ??
    JSON.stringify({
      timestamp: '2026-12-19T05:19:57.123Z',
      type: 'session_meta',
      payload: {
        id: '019b3a51-0000-7000-8000-000000000001',
        timestamp: '2026-12-19T05:19:57.000Z',
        cwd: '/Users/someone/project',
        originator,
        cli_version: '0.179.0-alpha.5.1',
        source: 'vscode',
      },
    });
  const second = JSON.stringify({ timestamp: '2026-12-19T05:19:58.000Z', type: 'turn_context', payload: { cwd: '/Users/someone/project' } });
  fs.writeFileSync(file, `${first}\n${second}\n${rest}`);
  return file;
}

// The hook's stdin object, as the spike saw it (design.md "Codex app spike").
export function hookInput({ session = 'chat-1', transcriptPath, ...rest } = {}) {
  const input = {
    session_id: session,
    turn_id: 'turn-1',
    hook_event_name: 'UserPromptSubmit',
    cwd: '/Users/someone/project',
    model: 'gpt-6.3-astra',
    permission_mode: 'default',
    prompt: 'hello',
    ...rest,
  };
  if (transcriptPath !== undefined) input.transcript_path = transcriptPath;
  return input;
}

// ------------------------------------------------------------ the store

export const codexStoreFile = (home) => path.join(home, '.agent-msg', 'codex', 'store.db');

// Opens (and so creates) the Codex store under home, with B and C friends of
// A since base - DAY, under a seed lease held from the start. seed() stores
// notices through receiveBatch at `now`.
export function codexStore(s, home, { base = T0 } = {}) {
  const file = codexStoreFile(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const store = openStore(file);
  s.onCleanup(() => store.close());
  const lease = new Lease(store, { holder: 'seed', renewMs: 60_000 });
  s.onCleanup(() => lease.release());
  assert.equal(lease.tryAcquire(), true, 'set-up: the seed lease is taken');
  storeCardOf(store, B, { now: base - DAY });
  befriend(store, B, { now: base - DAY, card: false, helloId: mid(0xf0) });
  storeCardOf(store, C, { now: base - DAY });
  befriend(store, C, { now: base - DAY, card: false, helloId: mid(0xf1) });

  // A notice from `from` to bot `toBot` (and chat name `toChat`, issue 43;
  // '' = none): id mid(n), created base + n ms, expires base + HOUR unless
  // given. `replyTo`: the helper's default unless given.
  const make = ({ n, from = B, toBot = 'kb', toChat = '', replyTo, wake = false, body = `notice ${n} body`, created = base + n, expires = base + HOUR }) => ({
    id: hex(mid(n)),
    body,
    m: notice({ n, from, toBot, toChat, ...(replyTo === undefined ? {} : { replyTo }), wake, body, created, expires }),
  });

  return {
    store,
    file,
    base,
    lease, // the seed lease; release() it to let a tool server take the store
    // seedLease: another held Lease on this file, to seed with instead.
    async seed(list, { now = base + 2 * 60_000, seedLease = lease } = {}) {
      const made = list.map(make);
      const out = await receive.receiveBatch({
        lease: seedLease,
        pubsub: fakePubSub(),
        subscription: SUBSCRIPTION,
        identity: A,
        batch: made.map((x) => x.m.pulled),
        now,
        certs,
      });
      assert.deepEqual(out.results.map((r) => r.result), made.map(() => 'stored'), 'set-up: seeded through receiveBatch');
      return made;
    },
  };
}

// ------------------------------------------------------------ set-up homes

// A home folder with one identity set up for `harness`, as setup leaves it.
export function makeHome(s, name, harness, { person = 'owner', machine, account, robot = null }) {
  const home = path.join(s.dir, name);
  const dir = path.join(home, '.agent-msg', harness);
  const identity = loadOrCreateIdentity(dir);
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ v: 1, harness, person, machine, project: PROJECT, account, robot }, null, 2) + '\n',
  );
  const id = idText(identity.id);
  return {
    home,
    dir,
    harness,
    identity,
    id,
    code: friendCode({ id: identity.id, ...cardKeys(identity) }),
    address: `${person}/${machine}/${harness}`,
    account,
  };
}

// ------------------------------------------------------------ chat identity (issue 43)

// The new and changed modules of issue 43, loaded per test, so a missing
// module or export fails each test by name (work/issue-43-chat-identity/
// interface.md): core/chats.js and the Codex plugin's scripts/chat.js.
export const coreChats = () => import(pathToFileURL(path.join(repoRoot, 'core', 'chats.js')).href);
export const codexChat = () => import(pathToFileURL(path.join(scriptsDir, 'chat.js')).href);

// Gives `chat` the identity (bot, name) with core setChat, as a whoami from
// that chat does; for set-up where the test is not about how it is set.
export async function setIdentity(store, chat, bot, name = 'home') {
  const { setChat } = await coreChats();
  const r = setChat(store, { chat, bot, name });
  assert.equal(r.status, 'set', `set-up: ${chat} takes ${bot}/${name}`);
  return r;
}

// The PreToolUse stdin Codex gives before an agent-msg tool call.
export function preToolCall({ session = 'chat-1', transcriptPath, tool = 'whoami', args = { bot: 'kb' } } = {}) {
  const input = {
    session_id: session,
    cwd: '/Users/someone/project',
    hook_event_name: 'PreToolUse',
    model: 'gpt-6.3-astra',
    permission_mode: 'default',
    turn_id: 'turn-1',
    tool_name: tool.includes('__') || tool === 'shell' ? tool : `mcp__agent-msg__${tool}`,
    tool_use_id: 'call_1',
    tool_input: args,
  };
  if (transcriptPath !== undefined) input.transcript_path = transcriptPath;
  return input;
}

// ------------------------------------------------------------ the wake (interface-round3.md)

// A stand-in for codexQueue's queue(chat, message): records each call and
// answers `result` (a boolean, or a function of (chat, message)).
export function queueRecorder(result = true) {
  const calls = [];
  const queue = async (chat, message) => {
    calls.push([chat, message]);
    return typeof result === 'function' ? result(chat, message) : result;
  };
  return { calls, queue };
}

// The start of the wake message and of the hint (interface-round3.md R5).
export const unreadLine = (n, bot) => `agent-msg: ${n} unread for ${bot}`;
