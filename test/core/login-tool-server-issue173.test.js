// Tests of a Google login that ran out, the tool server
// (core/tool-server.js): its log lines,
// and that every chat's server says it, whichever process runs the mailroom.
//
// Requirement: spec message-delivery "A Google login that ran out is shown"
//   (scenarios "Login ran out overnight", "Login works again" and "Another
//   process runs the mailroom").
//
// Tool servers in process, on one scratch home, over MCP streams, with the
// in-memory Google behind a gate. The last test runs the real program with a
// stand-in for gcloud on its PATH; it never gets a token, so it asks Google
// nothing.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startToolServer } from '../../core/tool-server.js';
import { loadOrCreateIdentity } from '../../core/identity.js';
import { openStore } from '../../core/store.js';
import { scratch, repoRoot, waitFor, sleep } from './helpers/procs.js';
import { certs } from './helpers/messages.js';
import { idText } from './helpers/peers.js';
import { fakeGoogle } from './helpers/google.js';
import { mcpStreams, mcpClient } from './helpers/mcp-client.js';
import {
  PROBLEM, ENDED, STARTED, STEADY, NO_TOKENS, ACCOUNT, MARKER, loginKey, within, gated, standInGcloud,
} from './helpers/login-issue173.js';

// Only an upper limit: on 2026-12-22 a busy runner took more than 20 s for a step
// that is due after a few seconds.
const LONG = 60_000;
const T = { timeout: 180_000 };
const SEND = { from: 'kb-a', reply_to: 'owner/mac-a/claude-code/kb-a', to: 'owner/mac-b/codex/kb', body: 'hello' };
const NOT_FRIENDS = 'not sent: not friends yet';
const NO_INBOX = 'this chat has no identity, so it has no inbox: set a name for this chat with whoami';

function world(t) {
  const servers = [];
  t.after(() => Promise.all(servers.map((x) => x.end().catch(() => {}))));
  const s = scratch(t, 'issue173-server-');
  const home = path.join(s.dir, 'home');
  const dir = path.join(home, '.heyfleet', 'claude-code');
  const id = idText(loadOrCreateIdentity(dir).id);
  const config = { v: 1, harness: 'claude-code', person: 'owner', machine: 'mac-a', project: 'heyfleet-test', account: ACCOUNT, robot: null };
  fs.writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify(config)}\n`);
  const google = fakeGoogle({ emptyWaitMs: 10 });
  google.addSubscription(`inbox-${id}`);
  google.addSubscription(`dir-${id}`);
  const start = async ({ gate = () => false, mailroom = {} } = {}) => {
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output);
    const log = [];
    const pubsub = gated(google.client('server'), gate);
    const server = await startToolServer({
      harness: 'claude-code', home, input, output, pubsub, tokens: NO_TOKENS, certs,
      stderr: { write: (text) => log.push(text) },
      mailroom: { ...STEADY, loginTries: 2, ...mailroom },
    });
    const one = {
      server, client, log, pubsub,
      end: () => {
        client.end();
        return within(server.closed, 10_000, 'the server to close');
      },
    };
    servers.push(one);
    await client.initialize();
    return one;
  };
  return { s, home, dir, id, start };
}

const active = (one) => waitFor(() => one.server.mailroom.state === 'active', { timeoutMs: LONG, what: 'the server to run the mailroom' });

// What `send` and `inbox` answer in a chat of this server.
async function answers(client) {
  const send = await client.call('send', SEND);
  const inbox = await client.call('inbox');
  assert.equal(send.isError, true, 'the send was refused, as ever');
  assert.equal(inbox.isError, false);
  return [send.content[0].text, inbox.content[0].text];
}
const USUAL = [NOT_FRIENDS, NO_INBOX];
const FAILED = [`${NOT_FRIENDS}\n${PROBLEM}`, `${PROBLEM}\n\n${NO_INBOX}`];

describe('a Google login that ran out: the tool server', { concurrency: true }, () => {
  test('one line on stderr when the failure starts and one when it ends; send and inbox say it in between, also in another chat\'s server', T, async (t) => {
    const w = world(t);
    let out = true;
    const one = await w.start({ gate: () => out });
    await active(one);
    const two = await w.start(); // another chat's server: it waits for the lease
    assert.deepEqual(await answers(two.client), USUAL);
    await waitFor(() => one.log.length > 0, { timeoutMs: LONG, what: 'the line at the start' });
    assert.deepEqual(await answers(one.client), FAILED);
    assert.deepEqual(await answers(two.client), FAILED);
    assert.ok(!(await two.client.text('whoami')).includes(PROBLEM), 'whoami stays as it is');
    await waitFor(() => one.pubsub.count('pull', `inbox-${w.id}`) >= 3, { timeoutMs: LONG, what: 'a third failed try' });
    assert.deepEqual(one.log, [`heyfleet tool server: ${STARTED}\n`]);
    out = false;
    await waitFor(() => one.log.length > 1, { timeoutMs: LONG, what: 'the line at the end' });
    await sleep(200);
    assert.deepEqual(one.log, [`heyfleet tool server: ${STARTED}\n`, `heyfleet tool server: ${ENDED}\n`]);
    assert.deepEqual(await answers(one.client), USUAL);
    assert.deepEqual(await answers(two.client), USUAL);
    assert.deepEqual(two.log, [], 'the server without the mailroom logs nothing');
    assert.equal(two.pubsub.tries.length, 0);
    assert.deepEqual(one.client.checkOnlyJsonLines(), [], 'only MCP on standard output');
  });

  test('after the server that saw the login fail has ended, a new chat\'s server still says it', T, async (t) => {
    const w = world(t);
    const one = await w.start({ gate: () => true });
    await waitFor(() => one.log.length > 0, { timeoutMs: LONG, what: 'the line at the start' });
    await one.end();
    // Someone else holds the lease from here on, so the new server never runs
    // the mailroom itself.
    const store = openStore(path.join(w.dir, 'store.db'));
    w.s.onCleanup(() => store.close());
    store.db.prepare(`UPDATE lease SET holder = 'someone else', heartbeat = ?`).run(Date.now());
    const two = await w.start();
    assert.deepEqual(await answers(two.client), FAILED);
    assert.equal(two.server.mailroom.state, 'standby');
    assert.notEqual(loginKey(store), null);
  });

  test('a caller\'s own mailroom.onLogin gets both calls, and stderr gets no line', T, async (t) => {
    const w = world(t);
    let out = true;
    const told = [];
    const one = await w.start({ gate: () => out, mailroom: { onLogin: (...args) => told.push(args) } });
    await waitFor(() => told.length > 0, { timeoutMs: LONG, what: 'the start' });
    out = false;
    await waitFor(() => told.length > 1, { timeoutMs: LONG, what: 'the end' });
    assert.deepEqual(told, [[PROBLEM, STARTED], [null, ENDED]]);
    assert.deepEqual(one.log, []);
  });

  test('the real program with a gcloud that prints the account and fails: after about 15 s one line on standard error, and send and inbox say it; nothing gcloud printed gets out', {
    timeout: 90_000,
    skip: process.platform === 'win32' ? 'the stand-in for gcloud is a shell script' : false,
  }, async (t) => {
    const w = world(t);
    const gcloud = standInGcloud(w.s.dir, 'fail');
    const child = spawn(process.execPath, [path.join(repoRoot, 'core', 'tool-server.js'), '--harness', 'claude-code', '--home', w.home], {
      cwd: w.s.dir,
      env: { HOME: w.home, PATH: `${gcloud.bin}${path.delimiter}/usr/bin${path.delimiter}/bin` },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (text) => { stderr += text; });
    const client = mcpClient(child.stdin, child.stdout);
    await client.initialize();
    assert.deepEqual(await answers(client), USUAL, 'nothing yet');
    await waitFor(() => stderr.includes('\n'), { timeoutMs: 60_000, what: 'a line on standard error' });
    assert.deepEqual(await answers(client), FAILED);
    await sleep(500);
    assert.equal(stderr, `heyfleet tool server: ${STARTED}\n`);
    assert.ok(gcloud.runs().length >= 5, `gcloud ran ${gcloud.runs().length} times`);
    assert.ok(!client.raw.includes(MARKER) && !stderr.includes(MARKER), 'nothing gcloud printed');
    assert.ok(!stderr.includes(ACCOUNT), 'no account in the log');
    client.end();
    assert.equal(await within(exited, 10_000, 'the exit'), 0);
  });
});
