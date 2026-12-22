// Tests for issue 173, the log of Antigravity's mailroom: plugins/antigravity/
// sidecars/mailroom/main.js startAntigravityMailroom.
//
// Requirement: spec message-delivery "A Google login that ran out is shown", and
//   interface.md of issue 173 "Logs of the callers".
//
// A real store in a scratch home; Google in memory behind a gate that plays "no
// token" with the TokenError of the plugin's own core copy. No program runs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openStore } from '../../../core/store.js';
import { scratch, sleep, waitFor } from '../../core/helpers/procs.js';
import { certs } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { ENDED, STARTED, STEADY, NO_TOKENS, ACCOUNT, loginKey, within, gated } from '../../core/helpers/login-issue173.js';
import { antigravityStoreFile, checkRecorder, loadMailroom, makeHome, pluginDir, sendRecorder } from './helpers.js';

test('Antigravity\'s mailroom logs one line when the login fails and one when it works again', { timeout: 60_000 }, async (t) => {
  let sidecar;
  t.after(() => sidecar && within(sidecar.stop(), 10_000, 'stop()').catch(() => {}));
  const { startAntigravityMailroom } = await loadMailroom();
  const { TokenError } = await import(pathToFileURL(path.join(pluginDir, 'core', 'gcloud-tokens.js')).href);
  const s = scratch(t, 'issue173-agy-');
  const agy = makeHome(s, 'home', 'antigravity', { machine: 'mac-a', account: ACCOUNT });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${agy.id}`);
  google.addSubscription(`dir-${agy.id}`);
  let out = true;
  const lines = [];
  sidecar = await startAntigravityMailroom({
    home: agy.home,
    env: {},
    pubsub: gated(google.client('sidecar'), () => out, { TokenError }),
    tokens: NO_TOKENS,
    certs,
    checkChat: checkRecorder().checkChat,
    sendMessage: sendRecorder().sendMessage,
    wakeEveryMs: 50,
    log: (line) => lines.push(line),
    mailroom: { ...STEADY, loginTries: 2 },
  });
  assert.equal(sidecar.ready, true);
  const store = openStore(antigravityStoreFile(agy.home));
  s.onCleanup(() => store.close());
  await waitFor(() => lines.length > 0, { timeoutMs: 20_000, what: 'the start' });
  await sleep(200);
  assert.deepEqual(lines, [`heyfleet antigravity mailroom: ${STARTED}`]);
  assert.notEqual(loginKey(store), null);
  out = false;
  await waitFor(() => lines.length > 1, { timeoutMs: 20_000, what: 'the end' });
  await sleep(200);
  assert.deepEqual(lines, [`heyfleet antigravity mailroom: ${STARTED}`, `heyfleet antigravity mailroom: ${ENDED}`]);
  assert.equal(loginKey(store), null);
});
