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
import { codexStore, codexStoreFile, transcript, hookInput, hintObject, listTree, pluginDir } from './helpers.js';

const NOW = T0 + 5 * MINUTE;

// A home with a seeded store and a "Codex Desktop" transcript beside it.
function world(t, opts) {
  const s = scratch(t, 'issue16-hint-');
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home, opts);
  const desktop = transcript(s.dir, 'Codex Desktop');
  const hint = (input, { env = {}, now = NOW } = {}) => hintFor({ input, env, home, now });
  return { s, home, ctx, desktop, hint };
}

const parsed = (text) => {
  assert.notEqual(text, '', 'a hint was expected');
  return JSON.parse(text);
};

// ------------------------------------------------------------ the hint

test('R4 one unread notice gives exactly the hint JSON for its bot, with no notice text', async (t) => {
  const w = world(t);
  await w.ctx.seed([{ n: 1, toBot: 'kb', body: 'tests pass, see PR #4' }]);
  const out = w.hint(hookInput({ transcriptPath: w.desktop }));
  assert.deepEqual(parsed(out), {
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'agent-msg: 1 unread for kb' },
  });
  assert.ok(!out.includes('tests pass'), 'no notice text in the output');
  assert.equal(out.trim().split('\n').length, 1, 'one JSON object, on one line or less');
});

test('R4 N counts all current unread notices of the bot, also those announced before', async (t) => {
  const w = world(t);
  await w.ctx.seed([{ n: 1, toBot: 'kb' }, { n: 2, toBot: 'kb' }]);
  assert.deepEqual(parsed(w.hint(hookInput({ transcriptPath: w.desktop }))), hintObject('agent-msg: 2 unread for kb'));

  // A third arrives: only it is new in this chat, but all three are unread.
  await w.ctx.seed([{ n: 3, toBot: 'kb' }], { now: NOW });
  assert.deepEqual(parsed(w.hint(hookInput({ transcriptPath: w.desktop }))), hintObject('agent-msg: 3 unread for kb'));
});

test('R4 each notice is hinted once per chat: the next prompt in the same chat prints nothing', async (t) => {
  const w = world(t);
  await w.ctx.seed([{ n: 1, toBot: 'kb' }]);
  const input = hookInput({ session: 'chat-1', transcriptPath: w.desktop });
  assert.deepEqual(parsed(w.hint(input)), hintObject('agent-msg: 1 unread for kb'));
  assert.equal(w.hint(input), '', 'second prompt');
  assert.equal(w.hint({ ...input, prompt: 'another prompt', turn_id: 'turn-3' }), '', 'third prompt');
});

test('R4 a second chat (another session_id) gets its own hint for the same notice', async (t) => {
  const w = world(t);
  await w.ctx.seed([{ n: 1, toBot: 'kb' }]);
  assert.deepEqual(parsed(w.hint(hookInput({ session: 'chat-1', transcriptPath: w.desktop }))), hintObject('agent-msg: 1 unread for kb'));
  assert.deepEqual(parsed(w.hint(hookInput({ session: 'chat-2', transcriptPath: w.desktop }))), hintObject('agent-msg: 1 unread for kb'));
  assert.equal(w.hint(hookInput({ session: 'chat-2', transcriptPath: w.desktop })), '');
});

test('R4 several bots give one line each, sorted by bot name; a bot with nothing new in this chat has no line', async (t) => {
  const w = world(t);
  // zeta's arrive first, so sorting is not the order of arrival.
  await w.ctx.seed([
    { n: 1, toBot: 'zeta' },
    { n: 2, toBot: 'alpha' },
    { n: 3, toBot: 'zeta' },
    { n: 4, toBot: 'mid' },
  ]);
  assert.deepEqual(
    parsed(w.hint(hookInput({ transcriptPath: w.desktop }))),
    hintObject('agent-msg: 1 unread for alpha', 'agent-msg: 1 unread for mid', 'agent-msg: 2 unread for zeta'),
  );
  // A new notice for zeta only: alpha and mid have nothing new in this chat.
  await w.ctx.seed([{ n: 5, toBot: 'zeta' }], { now: NOW });
  assert.deepEqual(parsed(w.hint(hookInput({ transcriptPath: w.desktop }))), hintObject('agent-msg: 3 unread for zeta'));
});

test('R4 wake-on and wake-off notices are both hinted', async (t) => {
  const w = world(t);
  await w.ctx.seed([
    { n: 1, toBot: 'kb', wake: true },
    { n: 2, toBot: 'ops', wake: false },
  ]);
  assert.deepEqual(
    parsed(w.hint(hookInput({ transcriptPath: w.desktop }))),
    hintObject('agent-msg: 1 unread for kb', 'agent-msg: 1 unread for ops'),
  );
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
      after: (store) => assert.equal(readInbox(store, { bot: 'zz', now: NOW }).length, 1, 'set-up: read'),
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
      // kb's notice lives two hours, so it is current at every `now` here.
      const made = await w.ctx.seed([
        { n: 1, toBot: 'kb', expires: T0 + 2 * HOUR },
        { n: 2, toBot: 'zz', from: c.from, expires: T0 + HOUR },
      ]);
      c.after?.(w.ctx.store, made);
      assert.deepEqual(
        parsed(w.hint(hookInput({ transcriptPath: w.desktop }), { now: c.now })),
        hintObject('agent-msg: 1 unread for kb'),
      );
    });
  }
});

test('R4 a notice read in one chat is not hinted in another chat afterwards', async (t) => {
  const w = world(t);
  await w.ctx.seed([{ n: 1, toBot: 'kb' }]);
  assert.deepEqual(parsed(w.hint(hookInput({ session: 'chat-1', transcriptPath: w.desktop }))), hintObject('agent-msg: 1 unread for kb'));
  readInbox(w.ctx.store, { bot: 'kb', now: NOW });
  assert.equal(w.hint(hookInput({ session: 'chat-2', transcriptPath: w.desktop })), '');
});

test('R4 no unread notice: prints nothing', async (t) => {
  const w = world(t);
  assert.equal(w.hint(hookInput({ transcriptPath: w.desktop })), '');
  await w.ctx.seed([{ n: 1, toBot: 'kb' }]);
  assert.deepEqual(parsed(w.hint(hookInput({ transcriptPath: w.desktop }))), hintObject('agent-msg: 1 unread for kb'), 'the contrast');
});

test('R4 no session_id: prints nothing and claims nothing', async (t) => {
  const w = world(t);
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
  await ctx.seed([{ n: 1, toBot: 'kb' }, { n: 2, toBot: 'kb' }, { n: 3, toBot: 'ops' }], { now: base + 1000 });
  const desktop = transcript(s.dir, 'Codex Desktop');
  const stdin = JSON.stringify(hookInput({ transcriptPath: desktop }));

  const first = runHook(s, { home, stdin });
  assert.equal(first.status, 0, `exit 0; stderr: ${first.stderr}`);
  assert.deepEqual(JSON.parse(first.stdout), hintObject('agent-msg: 2 unread for kb', 'agent-msg: 1 unread for ops'));

  const second = runHook(s, { home, stdin });
  assert.equal(second.status, 0, `exit 0; stderr: ${second.stderr}`);
  assert.equal(second.stdout, '', 'nothing the second time in the same chat');
});

test('R2/R3 the real hook command prints nothing under Orca or for an Orca chat record', posixOnly, async (t) => {
  const s = scratch(t, 'issue16-hook-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = codexStore(s, home, { base });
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
