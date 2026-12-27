// The Copilot tool server (docs/design.md "Copilot plugin", "Mailroom and lease"):
// core's tool server for the `copilot` identity, with the waker
// (copilot-waker.js) on the lease of its mailroom. A loaded Copilot chat runs
// it with that chat's MCP client (plugins/copilot/scripts/server.js); the Orca
// plugin runs it with no client, for the time when no chat is loaded
// (plugins/orca/bin/copilot.js).

import os from 'node:os';
import { startWaker, clearWake } from './copilot-waker.js';
import { heyfleetDir } from './identity.js';
import { readFallback } from './chats.js';
import { chatServerRuns } from './copilot-starts.js';
import { startToolServer } from './tool-server.js';
import { copilotOpenChat } from './copilot-app.js';
import { PANEL_PRESS_ON } from './panel.js';

const HARNESS = 'copilot';

export async function startCopilotServer({
  home = os.homedir(),
  input,
  output,
  stderr,
  pubsub,
  makePubSub,
  tokens,
  certs,
  send,
  // Asked before a wake is tried; see copilot-waker.js.
  ready,
  wakeEveryMs = 1000,
  holdMs,
  // The waker's clock; the mailroom has its own (mailroom.clock).
  clock,
  log,
  mailroom: mailroomOptions = {},
  // Gets each error of the waker, in place of mailroom.onError.
  onWakeError,
  submitTimeoutMs,
  // Test seam: called after each tool call, as core's onCall. No product
  // caller passes it; it lets a test act between a read and its return.
  onCall,
  // Overrides the switch of the choice (core/views.js), for tests and test builds.
  choice,
  // The press on a held mailbox row of the panel: the switch (core/panel.js),
  // on since the second round of live checks saw it open the right chat (off
  // with Copilot's panel from 2026-12-26, on again since 2026-12-27), and
  // the app's link ghapp://sessions/<chat id> (copilot-app.js; 2026-12-26).
  panelPress = PANEL_PRESS_ON[HARNESS] ?? false,
  openChat = copilotOpenChat(),
  // Whether a tool server of a chat runs, asked checkAfterMs after a wake
  // (copilot-waker.js; the start records of copilot-starts.js, 2026-12-27).
  serverRuns,
  checkAfterMs,
} = {}) {
  const dir = heyfleetDir(HARNESS, { home });
  let waker = null;
  let closing = false;
  let wakerStopping = null;
  const stopWaker = () => {
    closing = true;
    if (waker && !wakerStopping) wakerStopping = waker.stop();
    return wakerStopping;
  };

  const server = await startToolServer({
    harness: HARNESS,
    home,
    input,
    output,
    stderr,
    pubsub,
    makePubSub,
    tokens,
    certs,
    mailroom: mailroomOptions,
    submitTimeoutMs,
    // A chat that read its inbox may be woken again at once. The hold ends
    // inside the read's own transaction: a wake recorded after the read stays.
    onInboxRead: (store, chat) => clearWake(store, chat),
    onCall,
    onInputEnd: stopWaker,
    choice,
    panelPress,
    openChat,
  });
  // The waker runs with the mailroom's own lease on the mailroom's store, so
  // it writes and sends only while this process holds the lease. Not set up:
  // no mailroom, no waker.
  const lease = server.mailroom?.lease ?? null;
  if (lease && !closing) {
    waker = startWaker({
      store: lease.store,
      lease,
      send,
      ready,
      everyMs: wakeEveryMs,
      clock,
      holdMs,
      log,
      onError: onWakeError ?? server.onWakeError,
      fallback: () => readFallback(dir),
      serverRuns: serverRuns ?? ((chat) => chatServerRuns(dir, chat)),
      ...(checkAfterMs !== undefined ? { checkAfterMs } : {}),
    });
  }
  const closed = server.closed.then(() => stopWaker());
  return { closed, mailroom: server.mailroom };
}
