// Tests for issue 16.1, change of 2026-12-19: which chat a bot is woken in.
// plugins/codex/scripts/bind.js boundChat.
// Requirement: work/issue-16-codex/interface-round3.md "R9 changed" (and
//   interface-round4.md: a tie of the time goes to the last bind): each
//   successful whoami/inbox/send naming a bot records (or refreshes) that
//   chat's binding with the time `now`; boundChat(store, bot) gives the chat
//   most recently bound to bot. interface-round2.md R9 (bindFor, one bot per
//   chat).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { bindFor, boundChat } from '../../../plugins/codex/scripts/bind.js';
import { scratch } from '../../core/helpers/procs.js';
import { T0 } from '../../core/helpers/messages.js';
import { codexStore, transcript, toolCall } from './helpers.js';

function world(t) {
  const s = scratch(t, 'issue16-bound-');
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home);
  return { s, home, ctx, desktop: transcript(s.dir, 'Codex Desktop') };
}

// ------------------------------------------------------------ boundChat (interface-round3.md R9 changed)

test('R9 boundChat gives the chat most recently bound to the bot, by the binding time', (t) => {
  const w = world(t);
  const at = (session, bot, now, extra = {}) =>
    bindFor({ input: toolCall({ session, transcriptPath: w.desktop, args: { bot }, ...extra }), env: {}, home: w.home, now });
  assert.equal(boundChat(w.ctx.store, 'kb'), null, 'no chat yet');
  at('chat-1', 'kb', T0 + 1000);
  assert.equal(boundChat(w.ctx.store, 'kb'), 'chat-1');
  at('chat-2', 'kb', T0 + 2000);
  assert.equal(boundChat(w.ctx.store, 'kb'), 'chat-2', 'the later binding');
  at('chat-1', 'kb', T0 + 3000, { tool: 'inbox' });
  assert.equal(boundChat(w.ctx.store, 'kb'), 'chat-1', 'a refreshed binding counts as the latest');
  at('chat-2', 'kb', T0 + 4000, { isError: true });
  assert.equal(boundChat(w.ctx.store, 'kb'), 'chat-1', 'a failed call refreshes nothing');
  assert.equal(boundChat(w.ctx.store, 'nobody'), null, 'a bot with no chat');
});

test('R9 a chat bound to another bot no longer counts for its old bot', (t) => {
  const w = world(t);
  const at = (session, bot, now) =>
    bindFor({ input: toolCall({ session, transcriptPath: w.desktop, args: { bot } }), env: {}, home: w.home, now });
  at('chat-1', 'kb', T0 + 1000);
  at('chat-2', 'kb', T0 + 2000);
  at('chat-2', 'ops', T0 + 3000);
  assert.equal(boundChat(w.ctx.store, 'ops'), 'chat-2');
  assert.equal(boundChat(w.ctx.store, 'kb'), 'chat-1', 'chat-2 is ops now');
});

// interface-round4.md "R9 changed": a bind sequence number breaks a tie of
// the binding time, so the last bind wins.
test('R9 three binds in the same millisecond, A then B then A again: A is bound', (t) => {
  const w = world(t);
  const at = (session, bot, now) =>
    bindFor({ input: toolCall({ session, transcriptPath: w.desktop, args: { bot } }), env: {}, home: w.home, now });
  const now = T0 + 1000;
  at('chat-a', 'kb', now);
  at('chat-b', 'kb', now);
  assert.equal(boundChat(w.ctx.store, 'kb'), 'chat-b', 'the second bind wins the tie');
  at('chat-a', 'kb', now);
  assert.equal(boundChat(w.ctx.store, 'kb'), 'chat-a', 'the last bind wins the tie');
});
