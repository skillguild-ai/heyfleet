// Tests of the Codex plugin's hint hook (UserPromptSubmit):
// plugins/codex/scripts/hint.js hintFor, and the real hook command from
// plugins/codex/hooks/hooks.json run the way Codex runs it.
// Requirement: the hint, the
//   gate (off prints nothing), the launcher the hook uses, and that it works
//   from an unrelated folder.
// Spec: openspec/specs/message-delivery/spec.md "A chat is told by a fixed
//   hint, as the wake table says" ("heyfleet: N unread for <bot>", never the
//   text; each notice announced at most once per chat; scenarios "Codex, idle"
//   and "Two chats of one name"); docs/design.md the Codex row of the wake table and the normative rules
//   under it.
// Chat identity (hintFor): a chat with no identity gets '' and claims nothing; a chat with
//   one gets "heyfleet: N unread for <its bot>" for the notices the routing
//   gives it (named chat, else the bot's home, else the fallback's home), N
//   counting all current notices routed to it. The older rule (an unbound
//   chat got one line per bot) is gone. Chats take their identity with core
//   setChat (helpers setIdentity, as whoami leaves it).
// Expected hint text and JSON are written out here, never computed by the
// code under test. Notices are stored through receiveBatch in a real store at
// <home>/.heyfleet/codex/store.db under <repo>/.tmp.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { hintFor } from '../../../plugins/codex/scripts/hint.js';
import { markRead } from '../../../core/notices.js';
import { readAll } from '../../core/helpers/read-all.js';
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

test('one unread notice for kq gives the chat holding kq/home exactly the hint JSON, with no notice text', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', body: 'tests pass, see PR #4' }]);
  const out = w.hint(hookInput({ session: 'chat-1', transcriptPath: w.desktop }));
  assert.deepEqual(parsed(out), {
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'heyfleet: 1 unread for kq' },
  });
  assert.ok(!out.includes('tests pass'), 'no notice text in the output');
  assert.equal(out.trim().split('\n').length, 1, 'one JSON object, on one line or less');
});

// Spec "Chat with no identity".
test('a chat with no identity gets no hint and claims nothing, while another chat holds kq/home', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }, { n: 2, toBot: 'ops' }, { n: 3, toBot: 'kx' }]);
  assert.equal(w.hint(hookInput({ session: 'chat-t', transcriptPath: w.desktop })), '');
  assert.equal(w.hint(hookInput({ session: 'chat-t', transcriptPath: w.desktop })), '');
  // It claimed nothing: when it takes ops/home it gets ops' notice.
  await w.take('chat-t', 'ops');
  assert.deepEqual(parsed(w.hint(hookInput({ session: 'chat-t', transcriptPath: w.desktop }))), hintObject('heyfleet: 1 unread for ops'));
  assert.deepEqual(parsed(w.hint(hookInput({ session: 'chat-1', transcriptPath: w.desktop }))), hintObject('heyfleet: 1 unread for kq'));
});

test('N counts all current unread notices routed to the chat, also those announced before', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq' }, { n: 2, toBot: 'kq' }]);
  assert.deepEqual(parsed(w.hint(hookInput({ session: 'chat-1', transcriptPath: w.desktop }))), hintObject('heyfleet: 2 unread for kq'));

  // A third arrives: only it is new in this chat, but all three are unread.
  await w.ctx.seed([{ n: 3, toBot: 'kq' }], { now: NOW });
  assert.deepEqual(parsed(w.hint(hookInput({ session: 'chat-1', transcriptPath: w.desktop }))), hintObject('heyfleet: 3 unread for kq'));
});

test('each notice is hinted once per chat: the next prompt in the same chat prints nothing', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq' }]);
  const input = hookInput({ session: 'chat-1', transcriptPath: w.desktop });
  assert.deepEqual(parsed(w.hint(input)), hintObject('heyfleet: 1 unread for kq'));
  assert.equal(w.hint(input), '', 'second prompt');
  assert.equal(w.hint({ ...input, prompt: 'another prompt', turn_id: 'turn-3' }), '', 'third prompt');
});

// Spec scenarios "Two chats of one bot", "Named chat", "No chat name, or a chat nobody holds".
test('kq/home and kq/review held: a notice for kq or kq/nobody is hinted only in kq/home, one for kq/review only in kq/review', async (t) => {
  const w = world(t);
  await w.take('chat-home', 'kq');
  await w.take('chat-rev', 'kq', 'review');
  const at = (chat) => w.hint(hookInput({ session: chat, transcriptPath: w.desktop }));
  await w.ctx.seed([{ n: 1, toBot: 'kq' }, { n: 2, toBot: 'kq', toChat: 'nobody' }]);
  assert.equal(at('chat-rev'), '');
  assert.deepEqual(parsed(at('chat-home')), hintObject('heyfleet: 2 unread for kq'));
  await w.ctx.seed([{ n: 3, toBot: 'kq', toChat: 'review' }], { now: NOW });
  assert.equal(at('chat-home'), '');
  assert.deepEqual(parsed(at('chat-rev')), hintObject('heyfleet: 1 unread for kq'));
});

test('a chat is hinted only for its own notices: notices for other bots give it no line', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.take('chat-2', 'ops');
  await w.ctx.seed([{ n: 1, toBot: 'zeta' }, { n: 2, toBot: 'ops' }, { n: 3, toBot: 'kq' }]);
  assert.deepEqual(parsed(w.hint(hookInput({ session: 'chat-1', transcriptPath: w.desktop }))), hintObject('heyfleet: 1 unread for kq'));
});

// Spec scenarios "Name nobody set up" and "Set up later" (default fallback is main).
test('a notice for a name nobody set up is hinted in the fallback\'s home (default main), with its own name; a chat that takes that name\'s home later gets its own hint for it', async (t) => {
  const w = world(t);
  await w.take('chat-fallback', 'main');
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kx' }]);
  const at = (chat, now = NOW) => w.hint(hookInput({ session: chat, transcriptPath: w.desktop }), { now });
  assert.deepEqual(parsed(at('chat-fallback')), hintObject('heyfleet: 1 unread for main'));
  await w.take('chat-kx', 'kx');
  assert.deepEqual(parsed(at('chat-kx', NOW + 1000)), hintObject('heyfleet: 1 unread for kx'), 'though the fallback\'s chat was told before');
  assert.deepEqual(readAll(w.ctx.store, { chat: 'chat-fallback', now: NOW + 2000 }), [], 'the fallback\'s chat no longer reads it');
  assert.deepEqual(readAll(w.ctx.store, { chat: 'chat-kx', now: NOW + 2000 }).map((x) => x.messageId), [made.id]);
});

test('only kq/review held and no fallback chat: a notice for kq is hinted nowhere', async (t) => {
  const w = world(t);
  await w.take('chat-rev', 'kq', 'review');
  await w.ctx.seed([{ n: 1, toBot: 'kq' }]);
  assert.equal(w.hint(hookInput({ session: 'chat-rev', transcriptPath: w.desktop })), '');
  // The contrast: a notice named for kq/review is hinted there.
  await w.ctx.seed([{ n: 2, toBot: 'kq', toChat: 'review' }], { now: NOW });
  assert.deepEqual(parsed(w.hint(hookInput({ session: 'chat-rev', transcriptPath: w.desktop }))), hintObject('heyfleet: 1 unread for kq'));
});

test('a notice for information and another one are both hinted', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([
    { n: 1, toBot: 'kq', wake: true },
    { n: 2, toBot: 'kq', wake: false },
  ]);
  assert.deepEqual(parsed(w.hint(hookInput({ session: 'chat-1', transcriptPath: w.desktop }))), hintObject('heyfleet: 2 unread for kq'));
});

test('only current notices are hinted: not read, expired or from a removed friend', async (t) => {
  const cases = [
    {
      name: 'read',
      after: (store, made) => assert.equal(markRead(store, [made[1].id]), 1, 'set-up: read'),
      now: NOW,
    },
    {
      name: 'read through inbox',
      after: (store) => assert.equal(readAll(store, { chat: 'chat-zz', now: NOW }).length, 1, 'set-up: read'),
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
      await w.take('chat-1', 'kq');
      await w.take('chat-zz', 'zz');
      // The two notices: one for kq (lives two hours), one for zz.
      const made = await w.ctx.seed([
        { n: 1, toBot: 'kq', expires: T0 + 2 * HOUR },
        { n: 2, toBot: 'zz', from: c.from, expires: T0 + HOUR },
      ]);
      c.after?.(w.ctx.store, made);
      assert.equal(w.hint(hookInput({ session: 'chat-zz', transcriptPath: w.desktop }), { now: c.now }), '');
      // The contrast: kq's notice is current at every `now` here.
      assert.deepEqual(
        parsed(w.hint(hookInput({ session: 'chat-1', transcriptPath: w.desktop }), { now: c.now })),
        hintObject('heyfleet: 1 unread for kq'),
      );
    });
  }
});

test('a notice read by the chat holding kq/home is not hinted to a chat that takes kq/home afterwards', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq' }]);
  assert.deepEqual(parsed(w.hint(hookInput({ session: 'chat-1', transcriptPath: w.desktop }))), hintObject('heyfleet: 1 unread for kq'));
  assert.equal(readAll(w.ctx.store, { chat: 'chat-1', now: NOW }).length, 1);
  await w.take('chat-2', 'kq');
  assert.equal(w.hint(hookInput({ session: 'chat-2', transcriptPath: w.desktop })), '');
});

test('no unread notice: prints nothing', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  assert.equal(w.hint(hookInput({ transcriptPath: w.desktop })), '');
  await w.ctx.seed([{ n: 1, toBot: 'kq' }]);
  assert.deepEqual(parsed(w.hint(hookInput({ transcriptPath: w.desktop }))), hintObject('heyfleet: 1 unread for kq'), 'the contrast');
});

test('no session_id: prints nothing and claims nothing', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq' }]);
  const input = hookInput({ transcriptPath: w.desktop });
  delete input.session_id;
  assert.equal(w.hint(input), '');
  assert.equal(w.hint({ ...input, session_id: '' }), '', 'empty session_id');
  assert.deepEqual(parsed(w.hint({ ...input, session_id: 'chat-1' })), hintObject('heyfleet: 1 unread for kq'), 'the contrast');
});

test('no store yet: prints nothing and creates nothing', (t) => {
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
  assert.deepEqual(listTree(home), ['.heyfleet', '.heyfleet/codex', '.heyfleet/codex/config.json']);
});

// ------------------------------------------------------------ the gate

test('off: under Orca, in the terminal, in codex exec or with no good record the hook prints nothing and claims nothing', async (t) => {
  const w = world(t);
  await w.take('chat-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq' }]);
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
    hintObject('heyfleet: 1 unread for kq'),
  );
});

test('off with no store: nothing is created', (t) => {
  const s = scratch(t, 'issue16-hint-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const desktop = transcript(s.dir, 'Codex Desktop');
  assert.equal(hintFor({ input: hookInput({ transcriptPath: desktop }), env: { ORCA_AGENT_SESSION_ID: '1' }, home, now: NOW }), '');
  assert.equal(hintFor({ input: hookInput({ transcriptPath: transcript(s.dir, 'codex-tui') }), env: {}, home, now: NOW }), '');
  assert.deepEqual(listTree(home), []);
});

// ------------------------------------------------------------ the real hook command

// The UserPromptSubmit command of hooks/hooks.json, run as Codex runs a hook
// command: through /bin/sh, with PLUGIN_ROOT set, in the chat's folder (here
// an unrelated folder), the hook JSON on stdin.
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

test('the real hook command prints the hint JSON for a Codex Desktop chat, from an unrelated folder', posixOnly, async (t) => {
  const s = scratch(t, 'issue16-hook-');
  const home = path.join(s.dir, 'home');
  // The script uses the real clock: notices made just now.
  const base = Date.now() - MINUTE;
  const ctx = codexStore(s, home, { base });
  await setIdentity(ctx.store, 'chat-1', 'kq');
  await ctx.seed([{ n: 1, toBot: 'kq' }, { n: 2, toBot: 'kq' }, { n: 3, toBot: 'ops' }], { now: base + 1000 });
  const desktop = transcript(s.dir, 'Codex Desktop');
  const stdin = JSON.stringify(hookInput({ transcriptPath: desktop }));

  const first = runHook(s, { home, stdin });
  assert.equal(first.status, 0, `exit 0; stderr: ${first.stderr}`);
  assert.deepEqual(JSON.parse(first.stdout), hintObject('heyfleet: 2 unread for kq'));

  const second = runHook(s, { home, stdin });
  assert.equal(second.status, 0, `exit 0; stderr: ${second.stderr}`);
  assert.equal(second.stdout, '', 'nothing the second time in the same chat');
});

test('the real hook command prints nothing under Orca or for an Orca chat record', posixOnly, async (t) => {
  const s = scratch(t, 'issue16-hook-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = codexStore(s, home, { base });
  await setIdentity(ctx.store, 'chat-1', 'kq');
  await ctx.seed([{ n: 1, toBot: 'kq' }], { now: base + 1000 });

  const underOrca = runHook(s, { home, stdin: JSON.stringify(hookInput({ transcriptPath: transcript(s.dir, 'Codex Desktop') })), env: { ORCA_AGENT_SESSION_ID: 'x' } });
  assert.equal(underOrca.status, 0, `stderr: ${underOrca.stderr}`);
  assert.equal(underOrca.stdout, '');

  const orcaRecord = runHook(s, { home, stdin: JSON.stringify(hookInput({ transcriptPath: transcript(s.dir, 'orca_desktop') })) });
  assert.equal(orcaRecord.status, 0, `stderr: ${orcaRecord.stderr}`);
  assert.equal(orcaRecord.stdout, '');

  // The contrast: the app's record, same chat, same home.
  const app = runHook(s, { home, stdin: JSON.stringify(hookInput({ transcriptPath: transcript(s.dir, 'Codex Desktop') })) });
  assert.equal(app.status, 0, `stderr: ${app.stderr}`);
  assert.deepEqual(JSON.parse(app.stdout), hintObject('heyfleet: 1 unread for kq'));
});

test('the real hook command exits 0 and prints nothing on bad or empty stdin', posixOnly, async (t) => {
  const s = scratch(t, 'issue16-hook-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = codexStore(s, home, { base });
  await setIdentity(ctx.store, 'chat-1', 'kq');
  await ctx.seed([{ n: 1, toBot: 'kq' }], { now: base + 1000 });
  for (const stdin of ['{not json', '', 'null', '[]', '"text"', '{"session_id":']) {
    const r = runHook(s, { home, stdin });
    assert.equal(r.status, 0, `stdin ${JSON.stringify(stdin)}: exit 0; stderr: ${r.stderr}`);
    assert.equal(r.stdout, '', `stdin ${JSON.stringify(stdin)}: no output`);
  }
  // The contrast: good stdin, same home, gives the hint.
  const good = runHook(s, { home, stdin: JSON.stringify(hookInput({ transcriptPath: transcript(s.dir, 'Codex Desktop') })) });
  assert.equal(good.status, 0, `stderr: ${good.stderr}`);
  assert.deepEqual(JSON.parse(good.stdout), hintObject('heyfleet: 1 unread for kq'));
});

test('the real hook command with no store prints nothing and creates nothing', posixOnly, (t) => {
  const s = scratch(t, 'issue16-hook-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const r = runHook(s, { home, stdin: JSON.stringify(hookInput({ transcriptPath: transcript(s.dir, 'Codex Desktop') })) });
  assert.equal(r.status, 0, `stderr: ${r.stderr}`);
  assert.equal(r.stdout, '');
  assert.deepEqual(listTree(home), [], 'nothing created under home');
});
