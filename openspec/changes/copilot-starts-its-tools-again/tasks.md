## 0. Study and specification

- [x] 0.1 Probe the extension with a throwaway plugin, offline and in the live app, on a stand-in for the gap; weigh the other ways by the probes of 2026-12-27 (`/mcp reload` sent by the waker, a fork) and by reading (hooks, the app's command line) (2026-12-28; see design.md)
- [ ] 0.2 The maintainer says yes to this change of the specification

## 1. Independent tests (red first)

- [ ] 1.1 A separate test author writes tests from the issue, this change and the public interface, with an injected chat, an injected process check and file lookup, and explicit events, and no sleep, real timeout or race against a fixed time, and none of the probe's waits. Cases:
  - off before joining: an `ORCA_` variable, the `copilot` command line, an ancestry that cannot be read: zero joins; Heyfleet not set up, with each of the two files absent and with the lookup refused: zero joins, no folder made, no record written, no call; a chat check that says off or cannot tell after joining: zero event subscriptions and no call;
  - a start once after the load event, with Heyfleet's own entry failed, not configured or with no state, and every other answer agreeing;
  - nothing before the load event: a failure or a message first, then a healthy load; a failure first, then a load that still shows it failed (one start, after the load); a page-only chat that never loads;
  - nothing when any answer says the server runs or is connected, starting, turned off, waiting for a sign-in or stopped; when `enabled` is false; when two entries have the name, or the entry has another source or plugin; when answers disagree (the list says failed and the load event says connected; the list says failed and `isServerRunning` says running; the load event says disabled); when an answer is not a list or misses a field; when Heyfleet's server is not listed, also when both lists leave it out and nothing is starting; when the user turns it off and a later list leaves it out;
  - never a reload, a restart or a start with a configuration, in any case;
  - one attempt per process: after a thrown call, a refused call and a call with no answer; after repeated load events and messages; two chats each with their own attempt; a second process in the same load (no shutdown between): at most one start of its own, as the spec says; a new load after a shutdown: one start of its own;
  - a Heyfleet status event during a look (for example the user turns it off): that look acts on nothing, and one more look follows with fresh answers; a failure during a healthy look leads to that one more look; overlapping events never give two calls at once;
  - shutdown during a look or during a call: no call after it, the line with "the chat closed before an answer" for an outstanding call, and nothing that holds up the end;
  - the extension's line for each outcome (runs now, still does not run, no answer, the chat closed), with no message text in it, and nothing else when it cannot be written;
  - the new agent line in the session-start hook, exactly
- [ ] 1.2 Update the existing exact checks so that they still catch a wrong layout or an unwanted line: the plugin layout test (one extension, `com.github.copilot/extensions/heyfleet/extension.mjs`, and nothing else in that folder), the agent-line tests and the checks that no unwanted hook line comes (they match the new line exactly, not by a part of the old one). Keep the waker's check as it is, with its own line
- [ ] 1.3 Run them before the code and read the expected failures

## 2. Implementation

- [ ] 2.1 Shared code in `core/` for the decision; `npm run build`
- [ ] 2.2 `plugins/copilot/com.github.copilot/extensions/heyfleet/extension.mjs`: the process and setup checks, join, the chat check, then hand over the chat and its events
- [ ] 2.3 The new words of the line in `plugins/copilot/scripts/session-start.js`
- [ ] 2.4 Bring every text in line: `docs/design.md` (replace "No JS extension"), `README.md`, `PRIVACY.md`, `docs/agent-setup.md`, `plugins/copilot/README.md`, the Copilot plugin's description and skill, and the other plugins' pages and skills where they speak of this gap; each says that the extension only starts Heyfleet's own server, its memory, that Copilot decides its permission, and that it keeps nothing

## 3. Checks

- [ ] 3.1 Run `npm test` under the hard time limit and `npm run spec:validate`, with `agy` off the PATH; say which tests skipped
- [ ] 3.2 Run deliberate breaks in a scratch copy and confirm each is caught by a test without the clock; a break that only hangs until the time limit does not count as caught
- [ ] 3.3 Live acceptance check with a test build in the GitHub Copilot app. Evidence is test-only and taken outside the plugin: `ps` (process ids, parents, exits), the chat's event file read by event type and server fields only, Copilot's log for the extension's line, and a throwaway probe extension in the same chat that prints each listed server's name, source, `sourcePlugin`, `enabled` and state. No message text.
  - make the real gap happen in one chat, in the order of the live round of 2026-12-27 that made it happen; trace that chat from its unload through a wake whose hooks run with no usable Heyfleet server, the extension joining and passing its off-switch, Copilot's actual list and states, the one start, and then a Heyfleet tool call that works in that chat on the wake's own turn, with no person and no extra turn; record which state the gap showed, also when it is a missing listing, where the extension does not act;
  - a healthy wake of another chat: the extension joins (seen by `ps` and the probe) and takes no action;
  - the extension's process id across `/mcp reload` and across a reload of the extensions in one load, told apart from an unload; then its end at the idle unload and at an app quit, and with a call out where that can be made to happen (else say it was not seen);
  - if the gap cannot be made to happen: say so, keep the issue open, and claim nothing more than the bounded attempt
  - then the published release back in place, and its version checked

## 4. Review and archive

- [ ] 4.1 Answer the review round
- [ ] 4.2 Write the result with its date into `docs/design.md`
- [ ] 4.3 Archive this change as the last commit
