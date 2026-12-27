// The panel's tools after the review of 2026-12-25, over MCP: core/tools.js
// and core/panel.js through the tool servers of Codex (core/tool-server.js)
// and Antigravity (plugins/antigravity/scripts/server.js); GitHub Copilot
// serves no panel since 2026-12-26 (a Copilot chat that the app brought back
// after its idle unload got no Heyfleet tool server while page tools were
// offered),
// and `friends` `mailboxes` in plugins/orca/bin/server.js.
// Written from the requirement and the public interface, not from the code
// (2026-12-25): spec chat-views "The panel of an app" (every change does what
// the same change by the agent does; the panel shows the state that holds,
// after each change too), identity-and-friends "Each friend's jobs ask first
// or start at once" (the setting belongs to the friend's identity, not its
// address); harness-plugins "The same tools everywhere" (`friends`
// `mailboxes`, as the panel shows them); design.md of the change
// hand-over-jobs-with-trust-per-friend, decisions 18, 41, 43 and 45. What the
// review asked for:
// - a switch in the panel acts only on the friend whose row was shown, by its
//   friend code; otherwise nothing is changed and the state shows who is there;
// - a change that was saved is reported as saved, also when the state cannot
//   be read again; the state without this app's own code when that cannot be
//   read;
// - an address that is no longer this app's is not shown as connected;
// - Orca's `friends` `mailboxes` writes nothing and looks up no caller;
// - panel_change does not say that it destroys nothing.
// The homes are real setups with fake gcloud and Pub/Sub
// (test/core/helpers/connect-home.js); Orca's are those of its own tests, with
// the orca CLI a stand-in (test/plugins/orca/helpers.js).

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startToolServer } from '../../core/tool-server.js';
import { startOrcaToolServer } from '../../plugins/orca/bin/server.js';
import { startAntigravityToolServer } from '../../plugins/antigravity/scripts/server.js';
import { PANEL_TOOL_DEFINITIONS } from '../../core/panel.js';
import { listMailboxes, mailboxesText } from '../../core/mailboxes.js';
import { setChat } from '../../core/chats.js';
import { cardKeys } from '../../core/directory.js';
import { encodeBase32 } from '../../core/friend-code.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { connectHome, editConfig } from '../core/helpers/connect-home.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { certs, identity, codeRaw, MINUTE, HOUR } from '../core/helpers/messages.js';
import { scratch } from '../core/helpers/procs.js';
import { APP_LS } from './antigravity/helpers.js';
import {
  KQ_ID, HOME_S, OWN_S, makeBotFolder, psOf, chatsOf, botHome, ownChat, fakeOrca, orcaStore, within,
} from './orca/helpers.js';

const T = { timeout: 120_000, skip: SKIP };
const FAST = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const PANEL_APPS = ['codex', 'antigravity'];
const OTHER = { codex: 'claude-code', antigravity: 'codex' };
const textOf = (result) => result.content.map((c) => c.text).join('');
const AT_ONCE_LINE =
  'Start at once means that every job from any chat of that app starts at once, without a question. This can be changed back in the panel at any time.';

// Made-up identities that the tests add at an address of their choice.
const X = identity(0x41);
const Y = identity(0x42);
const codeText = (who) => encodeBase32(codeRaw(who));
const peerOf = (who, address) => ({ idBytes: who.id, codeRaw: codeRaw(who), keys: cardKeys(who), address });
const hexId = (bytes) => Buffer.from(bytes).toString('hex');

async function serve(t, harness, h) {
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 30_000 });
  const server =
    harness === 'antigravity'
      ? await startAntigravityToolServer({
        home: h.home, env: {}, parentExecutable: APP_LS, input, output, pubsub: h.mail.client(`${harness}-server`), tokens: h.tokens, certs,
        submitTimeoutMs: 10_000, pollMs: 20, takeoverMs: 600_000, renewMs: 50, leaseRetryMs: 25,
      })
      : await startToolServer({
        harness, home: h.home, input, output, pubsub: h.mail.client(`${harness}-server`), tokens: h.tokens, certs,
        mailroom: { ...FAST, onError: () => {} }, submitTimeoutMs: 10_000,
      });
  t.after(async () => {
    client.end();
    await within(server.closed, 10_000, `the ${harness} tool server to close`);
  });
  await client.initialize();
  return client;
}

async function state(client) {
  const r = await client.call('panel_state', {});
  assert.notEqual(r.isError, true, `panel_state: ${textOf(r)}`);
  assert.ok(r.structuredContent, `panel_state has structuredContent: ${textOf(r)}`);
  return r.structuredContent;
}
async function change(client, args) {
  const r = await client.call('panel_change', args);
  assert.ok(r.structuredContent, `panel_change has structuredContent: ${textOf(r)}`);
  return { r, result: r.structuredContent.result, sc: r.structuredContent };
}
const jobsAudit = (h, harness, idBytes) =>
  h.dump(harness).audit.filter((r) => r.kind === 'jobs' && r.from_id === hexId(idBytes));
const listNow = (h, harness) => h.tools(harness, { mailroom: false, home: null }).friends({ action: 'list' });

// ============================================================ A5: the annotations

test('panel_change does not say that it destroys nothing: destructiveHint is absent or true', async () => {
  const d = PANEL_TOOL_DEFINITIONS.find((x) => x.name === 'panel_change');
  assert.notEqual(d.annotations?.destructiveHint, false, JSON.stringify(d.annotations));
});

test('codex: panel_change as tools/list gives it does not say destructiveHint false', T, async (t) => {
  const h = connectHome(t);
  await h.install('codex');
  const client = await serve(t, 'codex', h);
  const listed = (await client.request('tools/list')).result.tools.find((x) => x.name === 'panel_change');
  assert.ok(listed, 'panel_change is listed');
  assert.notEqual(listed.annotations?.destructiveHint, false, JSON.stringify(listed.annotations));
});

for (const harness of PANEL_APPS) {
  const other = OTHER[harness];

  // ========================================================== A1: the shown friend only

  test(`${harness}: a switch for a friend who was removed, with another identity added at the same address, changes nothing; the state shows who is there now`, T, async (t) => {
    const h = connectHome(t);
    await h.installAll(harness, other);
    h.befriend(harness, other);
    const client = await serve(t, harness, h);
    const address = h.me(other).address;
    const shown = (await state(client)).friends.find((f) => f.address === address);
    assert.ok(shown, 'set-up: the friend is shown');
    assert.equal(shown.code, h.me(other).code);

    const removed = await client.call('friends', { action: 'remove', code: shown.code });
    assert.notEqual(removed.isError, true, `set-up: removed by the agent: ${textOf(removed)}`);
    h.befriendSide(harness, peerOf(X, address));
    const listed = (await listNow(h, harness)).friends.filter((f) => f.address === address);
    assert.deepEqual(listed.map((f) => [f.code, f.state, f.jobs]), [[codeText(X), 'friend', 'ask']], 'set-up: X is the friend at that address now');

    const pressed = await change(client, { action: 'jobs', address, start: 'at-once', code: shown.code });
    assert.equal(pressed.result.status, 'refused', pressed.result.text);
    assert.ok(pressed.result.text.startsWith('nothing was changed'), pressed.result.text);
    assert.deepEqual(jobsAudit(h, harness, X.id), [], 'no audit row');
    assert.equal((await listNow(h, harness)).friends.find((f) => f.code === codeText(X)).jobs, 'ask', 'X still asks');
    const there = pressed.sc.state.friends.filter((f) => f.address === address);
    assert.deepEqual(there.map((f) => [f.code, f.jobs]), [[codeText(X), 'ask']], 'the state shows who is there now');

    // The row of X, shown now, switches X.
    const right = await change(client, { action: 'jobs', address, start: 'at-once', code: codeText(X) });
    assert.equal(right.result.status, 'ok', right.result.text);
    assert.equal(right.result.text, `Jobs from ${address} now start at once.\n${AT_ONCE_LINE}`);
    assert.equal(jobsAudit(h, harness, X.id).length, 1);
    assert.equal((await listNow(h, harness)).friends.find((f) => f.code === codeText(X)).jobs, 'at-once');
  });

  test(`${harness}: a switch with the code of one of two friends at one address, or of none there, changes nothing; the agent's friends jobs works as before`, T, async (t) => {
    const h = connectHome(t);
    await h.install(harness);
    const shared = 'owner/mac-z/codex';
    h.befriendSide(harness, peerOf(X, shared));
    h.befriendSide(harness, peerOf(Y, shared));
    const client = await serve(t, harness, h);
    const auditBefore = h.dump(harness).audit.length;
    const friendsBefore = h.dump(harness).friends;

    const two = await change(client, { action: 'jobs', address: shared, start: 'at-once', code: codeText(X) });
    assert.equal(two.result.status, 'refused', two.result.text);
    assert.ok(two.result.text.startsWith('nothing was changed'), two.result.text);
    assert.deepEqual(two.sc.state.friends.filter((f) => f.address === shared).map((f) => f.code).sort(), [codeText(X), codeText(Y)].sort());

    const none = await change(client, { action: 'jobs', address: 'owner/nowhere/codex', start: 'at-once', code: codeText(X) });
    assert.equal(none.result.status, 'refused', none.result.text);
    assert.ok(none.result.text.startsWith('nothing was changed'), none.result.text);

    assert.equal(h.dump(harness).audit.length, auditBefore, 'no audit row');
    assert.deepEqual(h.dump(harness).friends, friendsBefore, 'no setting changed');

    // The agent gives no code; its refusal stays as it was.
    const agent = await client.call('friends', { action: 'jobs', address: shared, start: 'at-once' });
    assert.equal(agent.isError, true);
    assert.equal(textOf(agent), `more than one friend at ${shared}; nothing was changed`);
  });

  test(`${harness}: panel_change offers code for jobs in its inputSchema`, T, async (t) => {
    const h = connectHome(t);
    await h.install(harness);
    const client = await serve(t, harness, h);
    const listed = (await client.request('tools/list')).result.tools.find((x) => x.name === 'panel_change');
    assert.equal(listed.inputSchema.properties.code?.type, 'string');
  });

  // ========================================================== A2: a saved change is reported as saved

  test(`${harness}: with this app's identity file gone after the page was drawn, panel_state gives the state with code null and codeProblem, and a switch is saved and reported as saved`, T, async (t) => {
    const h = connectHome(t);
    await h.installAll(harness, other);
    h.befriend(harness, other);
    const client = await serve(t, harness, h);
    const address = h.me(other).address;
    const code = h.me(other).code;
    const drawn = await state(client);
    assert.equal(drawn.codeProblem, null, 'codeProblem is null while the code can be read');
    assert.equal(drawn.code, h.me(harness).code);

    const file = path.join(h.dir(harness), 'identity.json');
    fs.renameSync(file, `${file}.away`);

    const without = await state(client);
    assert.equal(without.code, null);
    assert.equal(typeof without.codeProblem, 'string');
    assert.ok(without.codeProblem.length > 0);
    assert.equal(without.friends.find((f) => f.address === address)?.jobs, 'ask', 'the friends with their current settings');

    const pressed = await change(client, { action: 'jobs', address, start: 'at-once', code });
    assert.notEqual(pressed.r.isError, true, `a saved change is no error: ${textOf(pressed.r)}`);
    assert.deepEqual(pressed.result, { status: 'ok', text: `Jobs from ${address} now start at once.\n${AT_ONCE_LINE}` });
    assert.equal(textOf(pressed.r), pressed.result.text);
    assert.equal(jobsAudit(h, harness, h.me(other).idBytes).length, 1, 'committed, with one audit row');
    if (pressed.sc.state === null) {
      assert.equal(typeof pressed.sc.stateError, 'string');
    } else {
      assert.equal(pressed.sc.state.code, null);
      assert.equal(pressed.sc.state.friends.find((f) => f.address === address).jobs, 'at-once', 'the state shows the new setting');
    }
    // The setting as the store holds it: fresh tools would need the identity file that is away.
    assert.equal(h.friendRow(harness, h.me(other).id)?.jobs, 'at-once', 'the store holds at-once');
  });

  test(`${harness}: when the state cannot be read again after a saved change, panel_change answers the change's own status and text, with state null and stateError`, T, async (t) => {
    const h = connectHome(t);
    await h.installAll(harness, other);
    h.befriend(harness, other);
    const client = await serve(t, harness, h);
    const address = h.me(other).address;
    await state(client);

    // The mailboxes cannot be read: the table of chats is away for a moment.
    const db = new DatabaseSync(h.file(harness));
    const put = (sql) => db.exec(sql);
    put('ALTER TABLE chats RENAME TO chats_away');
    let pressed;
    try {
      pressed = await change(client, { action: 'jobs', address, start: 'at-once', code: h.me(other).code });
    } finally {
      put('ALTER TABLE chats_away RENAME TO chats');
      db.close();
    }
    assert.notEqual(pressed.r.isError, true, textOf(pressed.r));
    assert.deepEqual(pressed.result, { status: 'ok', text: `Jobs from ${address} now start at once.\n${AT_ONCE_LINE}` });
    assert.equal(textOf(pressed.r), pressed.result.text);
    assert.equal(pressed.sc.state, null);
    assert.equal(typeof pressed.sc.stateError, 'string');
    assert.ok(pressed.sc.stateError.length > 0);
    assert.equal(jobsAudit(h, harness, h.me(other).idBytes).length, 1, 'the change was saved');
    assert.equal((await listNow(h, harness)).friends.find((f) => f.address === address).jobs, 'at-once');
  });

  // ========================================================== A3: an address that is no longer this app's

  test(`${harness}: when config.json changed under the open server, panel_state is not connected, with no address and whoami's restart advice as the problem`, T, async (t) => {
    const h = connectHome(t);
    await h.install(harness);
    const client = await serve(t, harness, h);
    const before = await state(client);
    assert.equal(before.connected, true, 'set-up: connected');
    editConfig(h, harness, { machine: 'mac-z' });
    const who = await client.call('whoami', {});
    assert.ok(textOf(who).startsWith('refused: '), `set-up: whoami refuses: ${textOf(who)}`);
    const advice = textOf(who).slice('refused: '.length);
    const after = await state(client);
    assert.equal(after.connected, false);
    assert.equal(after.address, null);
    assert.equal(after.problem, advice);
  });
}

// ============================================================ A4: Orca's mailboxes write nothing

test('orca: friends mailboxes from the Home Chat of a bot before any home sync looks up no caller, writes no row in chats, and gives the rows as they are', T, async (t) => {
  const s = scratch(t, 'panel-review-orca-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  assert.equal(setChat(ctx.store, { chat: OWN_S, bot: 'kq', name: 'review', now: base - HOUR }).status, 'set');
  await ctx.seed([{ n: 1, toBot: 'qa', toChat: 'review', body: 'for qa/review' }], { now: base + 1000 });
  ctx.lease.release();
  const kqChats = chatsOf('kq', [{ id: HOME_S, home: true, title: 'Daily work' }, { id: OWN_S, home: false, title: 'Release notes' }]);
  const fake = fakeOrca({ ps: psOf([botHome(kq.path, 'kq', [ownChat(HOME_S), ownChat(OWN_S)])]), chats: { [KQ_ID]: kqChats, kq: kqChats } });
  const count = () => ctx.store.db.prepare('SELECT count(*) AS n FROM chats').get().n;
  assert.equal(count(), 1, 'set-up: only the named chat holds a row; no home is synced yet');

  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 20_000 });
  const server = await startOrcaToolServer({ home, env: { PATH: '/usr/bin:/bin', ORCA_AGENT_SESSION_ID: HOME_S }, orca: fake.orca, input, output, submitTimeoutMs: 300 });
  t.after(async () => {
    client.end();
    await within(server.closed, 10_000, 'the Orca tool server to close');
  });
  await client.initialize();

  const callsBefore = fake.calls.length;
  const r = await client.call('friends', { action: 'mailboxes' });
  assert.notEqual(r.isError, true, textOf(r));
  assert.equal(count(), 1, 'no row was written in chats');
  assert.ok(!ctx.store.db.prepare('SELECT 1 FROM chats WHERE chat_id = ?').get('orca-home:kq'), 'no home key was set');
  // The caller lookup asks Orca for the bot's open chats (bot chats without
  // --all); the list of the mailboxes needs no caller.
  const lookups = fake.calls.slice(callsBefore).filter((a) => a[0] === 'bot' && a[1] === 'chats' && !a.includes('--all'));
  assert.deepEqual(lookups, [], `no caller lookup: ${JSON.stringify(fake.calls.slice(callsBefore))}`);
  assert.equal(textOf(r), mailboxesText(listMailboxes(ctx.store, { fallback: 'main', now: Date.now() })), 'the rows as they are');

  // The contrast: whoami from the same chat does look up its caller and set the home.
  await client.call('whoami', {});
  assert.equal(count(), 2, 'whoami from the Home Chat sets the home, so the fake works');
});
