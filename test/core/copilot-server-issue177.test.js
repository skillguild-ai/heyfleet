// Tests of core/copilot-server.js startCopilotServer, core's tool
// server for `copilot` with the waker on the lease of its mailroom. The Copilot
// plugin's server is the off-switch plus this function; everything it did
// before is tested through it, in test/plugins/copilot/server.test.js. Here:
// that core's function works alone, and its `ready`.
//
// The spawn guard of test/plugins/copilot/server-helpers.js: no program runs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { attemptCount } from '../../core/notices.js';
import { scratch, waitFor, repoRoot } from './helpers/procs.js';
import { certs } from './helpers/messages.js';
import { notSetUp } from './helpers/not-set-up.js';
import { TOKENS, TOOL_NAMES } from '../plugins/codex/helpers.js';
// Since the panel of an app (2026-12-25) and the choice on in GitHub Copilot
// after the first round of live checks (2026-12-26), Copilot lists the three
// panel tools and the three choice tools beside the five, once the app turns
// the server on.
const ON_TOOLS = [...TOOL_NAMES, 'choice_press', 'choice_state', 'open_panel', 'panel_change', 'panel_state', 'show_choice'].sort();
import { CHAT_1, setIdentity } from '../plugins/copilot/helpers.js';
import { sendRecorder } from '../plugins/copilot/waker-helpers.js';
import { STEADY, copilotWorld, googleFor, homeState, leaseHolder, noticeState, spawnAttempts, withServers } from '../plugins/copilot/server-helpers.js';

const load = () => import(pathToFileURL(path.join(repoRoot, 'core', 'copilot-server.js')).href);
const T = { timeout: 60_000 };
const LONG = 20_000;

async function start(openWith, { home, google, ...options }) {
  const { startCopilotServer } = await load();
  const recorder = sendRecorder(true);
  const pubsub = google.client('copilot');
  const one = await openWith(
    ({ input, output }) =>
      startCopilotServer({ home, input, output, pubsub, tokens: TOKENS, certs, send: recorder.send, wakeEveryMs: 20, log: () => {}, mailroom: STEADY, ...options }),
    'startCopilotServer',
  );
  return { ...one, pubsub, sent: recorder.calls };
}

test('startCopilotServer gives the five tools, the three panel tools and the three choice tools, runs the mailroom and wakes; with ready it waits for a yes, without it it asks nobody; its close gives the lease back', T, async (t) => {
  for (const withReady of [true, false]) {
    await t.test(withReady ? 'with ready' : 'without ready', async (st) => {
      const w = copilotWorld(st, 'issue177-core-server-');
      await setIdentity(w.store, CHAT_1, 'kq');
      const [due] = await w.seed([{ n: 1, toBot: 'kq', wake: true }]);
      w.ctx.lease.release();
      let open = false;
      let asked = 0;
      await withServers(async (_open, openWith) => {
        const one = await start(openWith, { home: w.b.home, google: w.google, ...(withReady ? { ready: async () => { asked += 1; return open; } } : {}) });
        assert.ok(one.server.mailroom, 'a mailroom');
        await one.client.initialize();
        assert.deepEqual((await one.client.request('tools/list')).result.tools.map((x) => x.name).sort(), ON_TOOLS);
        if (withReady) {
          await waitFor(() => asked >= 5, { timeoutMs: LONG, what: 'five rounds' });
          assert.deepEqual(one.sent, []);
          assert.equal(attemptCount(w.store, { messageId: due.id, chat: CHAT_1, channel: 'send' }), 0);
          open = true;
        }
        await waitFor(() => one.sent.length > 0, { timeoutMs: LONG, what: 'the wake' });
        assert.equal(one.sent[0][0], CHAT_1);
        assert.equal(noticeState(w.store, due.id), 'unread');
        assert.deepEqual(spawnAttempts, [], 'no ps');
        await one.close();
        assert.equal(one.sent.length, 1);
      });
      assert.equal(leaseHolder(w.store), null);
    });
  }
});

test('startCopilotServer in a home that is not set up: mailroom null, a call says to run setup, nothing is created', T, async (t) => {
  const s = scratch(t, 'issue177-core-server-');
  const home = path.join(s.dir, 'bare');
  fs.mkdirSync(home);
  const before = homeState(home);
  await withServers(async (_open, openWith) => {
    const one = await start(openWith, { home, google: googleFor() });
    assert.equal(one.server.mailroom, null);
    await one.client.initialize();
    assert.equal(await one.client.text('whoami'), notSetUp('copilot'));
    await one.close();
    assert.deepEqual(one.pubsub.calls, []);
    assert.deepEqual(one.sent, []);
  });
  assert.deepEqual(homeState(home), before);
});
