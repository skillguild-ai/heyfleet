// Tests for issue 16.1, the Codex plugin's hint hook (UserPromptSubmit):
// plugins/codex/scripts/hint.js hintFor, and the real hook command from
// plugins/codex/hooks/hooks.json run the way Codex runs it.
// Requirement: work/issue-16-codex/interface.md R4 (the hint), R2 and R3 (the
//   gate; off prints nothing), R7 (the launcher the hook uses) and R8 (works
//   from an unrelated folder).
// Spec: specs/message-delivery/spec.md "Bots are told by a fixed hint"
//   ("agent-msg: N unread for <bot>", never the text; each notice announced at
//   most once per chat; scenarios "Codex, idle, wake on" and "Two chats of one
//   bot"); design.md the Codex row of the wake table and the normative rules
//   under it.
// Issue 43 (task 24; work/issue-43-chat-identity/interface.md "Codex plugin",
//   hintFor): a chat with no identity gets '' and claims nothing; a chat with
//   one gets "agent-msg: N unread for <its bot>" for the notices the routing
//   gives it (named chat, else the bot's home, else Bot Father's home), N
//   counting all current notices routed to it. The issue 16 rule (an unbound
//   chat got one line per bot) is gone. Chats take their identity with core
//   setChat (helpers setIdentity, as whoami leaves it).
// Expected hint text and JSON are written out from R4, never computed by the
// code under test. Notices are stored through receiveBatch in a real store at
// <home>/.agent-msg/codex/store.db under <repo>/.tmp.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { hintFor } from '../../../plugins/codex/scripts/hint.js';
import { markRead, readInbox } from '../../../core/notices.js';
import { removeFriend } from '../../../core/friends.js';
import { scratch } from '../../core/helpers/procs.js';
import { C, T0, MINUTE, HOUR } from '../../core/helpers/messages.js';
import { codexStore, codexStoreFile, transcript, hookInput, hintObject, listTree, pluginDir, setIdentity } from './helpers.js';

const NOW = T0 + 5 * MINUTE;

// A home with a seeded store and a "Codex Desktop" transcript beside it.
function world(t, opts) {
  const s = scratch(t, 'issue16-hint-');
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home, opts);
  const desktop = transcript(s.dir, 'Codex Desktop');
  const hint = (input, { env = {}, now = NOW } = {}) => hintFor({ input, env, home, now });
  const take = (chat, bot, name = 'home') => setIdentity(ctx.store, chat, bot, name);
  return { s, home, ctx, desktop, hint, take };
}

const parsed = (text) => {
  assert.notEqual(text, '', 'a hint was expected');
  return JSON.parse(text);
};

// ------------------------------------------------------------ the hint

test('R4 one unread notice for kb gives the chat holding kb/home exactly the hint JSON, with no notice text', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kb');
  await w.ctx.seed([{ n: 1, toBot: 'kb', body: 'tests pass, see PR #4' }]);
  const out = w.hint(hookInput({ session: 'chat-1', transcriptPath: w.desktop }));
  assert.deepEqual(parsed(out), {
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'agent-msg: 1 unread for kb' },
  });
  assert.ok(!out.includes('tests pass'), 'no notice text in the output');
  assert.equal(out.trim().split('\n').length, 1, 'one JSON object, on one line or less');
});

// Spec "Chat with no identity".
test('a chat with no identity gets no hint and claims nothing, while another chat holds kb/home', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kb');
  await w.ctx.seed([{ n: 1, toBot: 'kb', wake: true }, { n: 2, toBot: 'ops' }, { n: 3, toBot: 'kx' }]);
  assert.equal(w.hint(hookInput({ session: 'chat-t', transcriptPath: w.desktop })), '');
  assert.equal(w.hint(hookInput({ session: 'chat-t', transcriptPath: w.desktop })), '');
  // It claimed nothing: when it takes ops/home it gets ops' notice.
  await w.take('chat-t', 'ops');
  assert.deepEqual(parsed(w.hint(hookInput({ session: 'chat-t', transcriptPath: w.desktop }))), hintObject('agent-msg: 1 unread for ops'));
  assert.deepEqual(parsed(w.hint(hookInput({ session: 'chat-1', transcriptPath: w.desktop }))), hintObject('agent-msg: 1 unread for kb'));
});

test('R4 N counts all current unread notices routed to the chat, also those announced before', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kb');
  await w.ctx.seed([{ n: 1, toBot: 'kb' }, { n: 2, toBot: 'kb' }]);
  assert.deepEqual(parsed(w.hint(hookInput({ session: 'chat-1', transcriptPath: w.desktop }))), hintObject('agent-msg: 2 unread for kb'));

  // A third arrives: only it is new in this chat, but all three are unread.
  await w.ctx.seed([{ n: 3, toBot: 'kb' }], { now: NOW });
  assert.deepEqual(parsed(w.hint(hookInput({ session: 'chat-1', transcriptPath: w.desktop }))), hintObject('agent-msg: 3 unread for kb'));
});

test('R4 each notice is hinted once per chat: the next prompt in the same chat prints nothing', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kb');
  await w.ctx.seed([{ n: 1, toBot: 'kb' }]);
  const input = hookInput({ session: 'chat-1', transcriptPath: w.desktop });
  assert.deepEqual(parsed(w.hint(input)), hintObject('agent-msg: 1 unread for kb'));
  assert.equal(w.hint(input), '', 'second prompt');
  assert.equal(w.hint({ ...input, prompt: 'another prompt', turn_id: 'turn-3' }), '', 'third prompt');
});

// Spec scenarios "Two chats of one bot", "Named chat", "No chat name, or a chat nobody holds".
test('kb/home and kb/review held: a notice for kb or kb/nobody is hinted only in kb/home, one for kb/review only in kb/review', async (t) => {
  const w = world(t);
  await w.take('chat-home', 'kb');
  await w.take('chat-rev', 'kb', 'review');
  const at = (chat) => w.hint(hookInput({ session: chat, transcriptPath: w.desktop }));
  await w.ctx.seed([{ n: 1, toBot: 'kb' }, { n: 2, toBot: 'kb', toChat: 'nobody' }]);
  assert.equal(at('chat-rev'), '');
  assert.deepEqual(parsed(at('chat-home')), hintObject('agent-msg: 2 unread for kb'));
  await w.ctx.seed([{ n: 3, toBot: 'kb', toChat: 'review' }], { now: NOW });
  assert.equal(at('chat-home'), '');
  assert.deepEqual(parsed(at('chat-rev')), hintObject('agent-msg: 1 unread for kb'));
});

test('a chat is hinted only for its own notices: notices for other bots give it no line', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kb');
  await w.take('chat-2', 'ops');
  await w.ctx.seed([{ n: 1, toBot: 'zeta' }, { n: 2, toBot: 'ops' }, { n: 3, toBot: 'kb' }]);
  assert.deepEqual(parsed(w.hint(hookInput({ session: 'chat-1', transcriptPath: w.desktop }))), hintObject('agent-msg: 1 unread for kb'));
});

// Spec scenarios "Name nobody set up" and "Set up later" (default fallback is main, task 29).
test('a notice for a name nobody set up is hinted in the fallback\'s home (default main), with its own name; a chat that takes that name\'s home later gets its own hint for it', async (t) => {
  const w = world(t);
  await w.take('chat-bf', 'main');
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kx' }]);
  const at = (chat, now = NOW) => w.hint(hookInput({ session: chat, transcriptPath: w.desktop }), { now });
  assert.deepEqual(parsed(at('chat-bf')), hintObject('agent-msg: 1 unread for main'));
  await w.take('chat-kx', 'kx');
  assert.deepEqual(parsed(at('chat-kx', NOW + 1000)), hintObject('agent-msg: 1 unread for kx'), 'though the fallback\'s chat was told before');
  assert.deepEqual(readInbox(w.ctx.store, { chat: 'chat-bf', now: NOW + 2000 }), [], 'the fallback\'s chat no longer reads it');
  assert.deepEqual(readInbox(w.ctx.store, { chat: 'chat-kx', now: NOW + 2000 }).map((x) => x.messageId), [made.id]);
});

test('only kb/review held and no Bot Father chat: a notice for kb is hinted nowhere', async (t) => {
  const w = world(t);
  await w.take('chat-rev', 'kb', 'review');
  await w.ctx.seed([{ n: 1, toBot: 'kb' }]);
  assert.equal(w.hint(hookInput({ session: 'chat-rev', transcriptPath: w.desktop })), '');
  // The contrast: a notice named for kb/review is hinted there.
  await w.ctx.seed([{ n: 2, toBot: 'kb', toChat: 'review' }], { now: NOW });
  assert.deepEqual(parsed(w.hint(hookInput({ session: 'chat-rev', transcriptPath: w.desktop }))), hintObject('agent-msg: 1 unread for kb'));
});

test('R4 wake-on and wake-off notices are both hinted', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kb');
  await w.ctx.seed([
    { n: 1, toBot: 'kb', wake: true },
    { n: 2, toBot: 'kb', wake: false },
  ]);
  assert.deepEqual(parsed(w.hint(hookInput({ session: 'chat-1', transcriptPath: w.desktop }))), hintObject('agent-msg: 2 unread for kb'));
});

test('R4 only current notices are hinted: not read, expired or from a removed friend', async (t) => {
  const cases = [
    {
      name: 'read',
      after: (store, made) => assert.equal(markRead(store, [made[1].id]), 1, 'set-up: read'),
      now: NOW,
    },
    {
      name: 'read through inbox',
      after: (store) => assert.equal(readInbox(store, { chat: 'chat-zz', now: NOW }).length, 1, 'set-up: read'),
      now: NOW,
    },
    { name: 'expired at its expiry', now: T0 + HOUR },
    {
      name: 'sender removed',
      from: C,
      after: (store) => removeFriend(store, { peerId: C.id, now: T0 + 3 * MINUTE }),
      now: NOW,
    },
  ];
  for (const c of cases) {
    await t.test(c.name, async (st) => {
      const w = world(st);
      await w.take('chat-1', 'kb');
      await w.take('chat-zz', 'zz');
      // The two notices: one for kb (lives two hours), one for zz.
      const made = await w.ctx.seed([
        { n: 1, toBot: 'kb', expires: T0 + 2 * HOUR },
        { n: 2, toBot: 'zz', from: c.from, expires: T0 + HOUR },
      ]);
      c.after?.(w.ctx.store, made);
      assert.equal(w.hint(hookInput({ session: 'chat-zz', transcriptPath: w.desktop }), { now: c.now }), '');
      // The contrast: kb's notice is current at every `now` here.
      assert.deepEqual(
        parsed(w.hint(hookInput({ session: 'chat-1', transcriptPath: w.desktop }), { now: c.now })),
        hintObject('agent-msg: 1 unread for kb'),
      );
    });
  }
});

test('R4 a notice read by the chat holding kb/home is not hinted to a chat that takes kb/home afterwards', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kb');
  await w.ctx.seed([{ n: 1, toBot: 'kb' }]);
  assert.deepEqual(parsed(w.hint(hookInput({ session: 'chat-1', transcriptPath: w.desktop }))), hintObject('agent-msg: 1 unread for kb'));
  assert.equal(readInbox(w.ctx.store, { chat: 'chat-1', now: NOW }).length, 1);
  await w.take('chat-2', 'kb');
  assert.equal(w.hint(hookInput({ session: 'chat-2', transcriptPath: w.desktop })), '');
});

test('R4 no unread notice: prints nothing', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kb');
  assert.equal(w.hint(hookInput({ transcriptPath: w.desktop })), '');
  await w.ctx.seed([{ n: 1, toBot: 'kb' }]);
  assert.deepEqual(parsed(w.hint(hookInput({ transcriptPath: w.desktop }))), hintObject('agent-msg: 1 unread for kb'), 'the contrast');
});

test('R4 no session_id: prints nothing and claims nothing', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kb');
  await w.ctx.seed([{ n: 1, toBot: 'kb' }]);
  const input = hookInput({ transcriptPath: w.desktop });
  delete input.session_id;
  assert.equal(w.hint(input), '');
  assert.equal(w.hint({ ...input, session_id: '' }), '', 'empty session_id');
  assert.deepEqual(parsed(w.hint({ ...input, session_id: 'chat-1' })), hintObject('agent-msg: 1 unread for kb'), 'the contrast');
});

test('R4 no store yet: prints nothing and creates nothing', (t) => {
  const s = scratch(t, 'issue16-hint-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const desktop = transcript(s.dir, 'Codex Desktop');
  assert.equal(hintFor({ input: hookInput({ transcriptPath: desktop }), env: {}, home, now: NOW }), '');
  assert.deepEqual(listTree(home), [], 'nothing created under home');

  // The identity's folder exists, but no store.db: still nothing, no store.db.
  const dir = path.dirname(codexStoreFile(home));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), '{}\n');
  assert.equal(hintFor({ input: hookInput({ transcriptPath: desktop }), env: {}, home, now: NOW }), '');
  assert.deepEqual(listTree(home), ['.agent-msg', '.agent-msg/codex', '.agent-msg/codex/config.json']);
});

// ------------------------------------------------------------ the gate (R2, R3)

test('R2/R3 off: under Orca, in the terminal, in codex exec or with no good record the hook prints nothing and claims nothing', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kb');
  await w.ctx.seed([{ n: 1, toBot: 'kb' }]);
  const empty = path.join(w.s.dir, 'empty.jsonl');
  fs.writeFileSync(empty, '');
  const off = [
    ['ORCA_ variable', { transcriptPath: w.desktop }, { ORCA_AGENT_SESSION_ID: 'abc' }],
    ['orca_desktop', { transcriptPath: transcript(w.s.dir, 'orca_desktop') }, {}],
    ['codex-tui', { transcriptPath: transcript(w.s.dir, 'codex-tui') }, {}],
    ['codex_exec', { transcriptPath: transcript(w.s.dir, 'codex_exec') }, {}],
    ['missing record', { transcriptPath: path.join(w.s.dir, 'missing.jsonl') }, {}],
    ['empty record', { transcriptPath: empty }, {}],
    ['garbled record', { transcriptPath: transcript(w.s.dir, null, { name: 'g.jsonl', firstLine: '{"type":"session_me' }) }, {}],
    ['no transcript_path', {}, {}],
  ];
  for (const [name, opts, env] of off) {
    assert.equal(w.hint(hookInput({ session: 'chat-1', ...opts }), { env }), '', name);
  }
  // The same chat in the app: the notice was not claimed by any off call.
  assert.deepEqual(
    parsed(w.hint(hookInput({ session: 'chat-1', transcriptPath: w.desktop }))),
    hintObject('agent-msg: 1 unread for kb'),
  );
});

test('R2/R3 off with no store: nothing is created', (t) => {
  const s = scratch(t, 'issue16-hint-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const desktop = transcript(s.dir, 'Codex Desktop');
  assert.equal(hintFor({ input: hookInput({ transcriptPath: desktop }), env: { ORCA_X: '1' }, home, now: NOW }), '');
  assert.equal(hintFor({ input: hookInput({ transcriptPath: transcript(s.dir, 'codex-tui') }), env: {}, home, now: NOW }), '');
  assert.deepEqual(listTree(home), []);
});

// ------------------------------------------------------------ the real hook command

// The UserPromptSubmit command of hooks/hooks.json, run as Codex runs a hook
// command: through /bin/sh, with PLUGIN_ROOT set, in the chat's folder (here
// an unrelated folder, R8), the hook JSON on stdin.
function hookCommand() {
  const hooks = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks', 'hooks.json'), 'utf8'));
  const groups = hooks.hooks.UserPromptSubmit;
  const commands = groups.flatMap((g) => g.hooks).filter((h) => h.type === 'command');
  assert.equal(commands.length, 1, 'one UserPromptSubmit command hook');
  return commands[0].command;
}

function runHook(s, { home, stdin, env = {} }) {
  const cwd = path.join(s.dir, 'some-project');
  fs.mkdirSync(cwd, { recursive: true });
  const result = spawnSync('/bin/sh', ['-c', hookCommand()], {
    cwd,
    env: {
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: home,
      PLUGIN_ROOT: pluginDir,
      ...env,
    },
    input: stdin,
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(result.error, undefined, `spawn: ${result.error?.message}`);
  return result;
}

const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };

test('R4/R7/R8 the real hook command prints the hint JSON for a Codex Desktop chat, from an unrelated folder', posixOnly, async (t) => {
  const s = scratch(t, 'issue16-hook-');
  const home = path.join(s.dir, 'home');
  // The script uses the real clock: notices made just now.
  const base = Date.now() - MINUTE;
  const ctx = codexStore(s, home, { base });
  await setIdentity(ctx.store, 'chat-1', 'kb');
  await ctx.seed([{ n: 1, toBot: 'kb' }, { n: 2, toBot: 'kb' }, { n: 3, toBot: 'ops' }], { now: base + 1000 });
  const desktop = transcript(s.dir, 'Codex Desktop');
  const stdin = JSON.stringify(hookInput({ transcriptPath: desktop }));

  const first = runHook(s, { home, stdin });
  assert.equal(first.status, 0, `exit 0; stderr: ${first.stderr}`);
  assert.deepEqual(JSON.parse(first.stdout), hintObject('agent-msg: 2 unread for kb'));

  const second = runHook(s, { home, stdin });
  assert.equal(second.status, 0, `exit 0; stderr: ${second.stderr}`);
  assert.equal(second.stdout, '', 'nothing the second time in the same chat');
});

test('R2/R3 the real hook command prints nothing under Orca or for an Orca chat record', posixOnly, async (t) => {
  const s = scratch(t, 'issue16-hook-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = codexStore(s, home, { base });
  await setIdentity(ctx.store, 'chat-1', 'kb');
  await ctx.seed([{ n: 1, toBot: 'kb' }], { now: base + 1000 });

  const underOrca = runHook(s, { home, stdin: JSON.stringify(hookInput({ transcriptPath: transcript(s.dir, 'Codex Desktop') })), env: { ORCA_AGENT_SESSION_ID: 'x' } });
  assert.equal(underOrca.status, 0, `stderr: ${underOrca.stderr}`);
  assert.equal(underOrca.stdout, '');

  const orcaRecord = runHook(s, { home, stdin: JSON.stringify(hookInput({ transcriptPath: transcript(s.dir, 'orca_desktop') })) });
  assert.equal(orcaRecord.status, 0, `stderr: ${orcaRecord.stderr}`);
  assert.equal(orcaRecord.stdout, '');

  // The contrast: the app's record, same chat, same home.
  const app = runHook(s, { home, stdin: JSON.stringify(hookInput({ transcriptPath: transcript(s.dir, 'Codex Desktop') })) });
  assert.equal(app.status, 0, `stderr: ${app.stderr}`);
  assert.deepEqual(JSON.parse(app.stdout), hintObject('agent-msg: 1 unread for kb'));
});

test('R4 the real hook command exits 0 and prints nothing on bad or empty stdin', posixOnly, async (t) => {
  const s = scratch(t, 'issue16-hook-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = codexStore(s, home, { base });
  await setIdentity(ctx.store, 'chat-1', 'kb');
  await ctx.seed([{ n: 1, toBot: 'kb' }], { now: base + 1000 });
  for (const stdin of ['{not json', '', 'null', '[]', '"text"', '{"session_id":']) {
    const r = runHook(s, { home, stdin });
    assert.equal(r.status, 0, `stdin ${JSON.stringify(stdin)}: exit 0; stderr: ${r.stderr}`);
    assert.equal(r.stdout, '', `stdin ${JSON.stringify(stdin)}: no output`);
  }
  // The contrast: good stdin, same home, gives the hint.
  const good = runHook(s, { home, stdin: JSON.stringify(hookInput({ transcriptPath: transcript(s.dir, 'Codex Desktop') })) });
  assert.equal(good.status, 0, `stderr: ${good.stderr}`);
  assert.deepEqual(JSON.parse(good.stdout), hintObject('agent-msg: 1 unread for kb'));
});

test('R4 the real hook command with no store prints nothing and creates nothing', posixOnly, (t) => {
  const s = scratch(t, 'issue16-hook-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const r = runHook(s, { home, stdin: JSON.stringify(hookInput({ transcriptPath: transcript(s.dir, 'Codex Desktop') })) });
  assert.equal(r.status, 0, `stderr: ${r.stderr}`);
  assert.equal(r.stdout, '');
  assert.deepEqual(listTree(home), [], 'nothing created under home');
});
