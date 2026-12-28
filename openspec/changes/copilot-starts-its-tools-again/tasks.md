## 0. Study and specification

- [x] 0.1 Probe the extension with a throwaway plugin, offline and in the live app, on a stand-in for the gap; weigh the other ways by the probes of 2026-12-27 (`/mcp reload` sent by the waker, a fork) and by reading (hooks, the app's command line) (2026-12-28; see design.md)
- [ ] 0.2 The maintainer says yes to this change of the specification

## 1. Independent tests (red first)

- [ ] 1.1 A separate test author writes tests from the issue, this change and the public interface, with an injected chat and explicit events, and no sleep, real timeout or race against a fixed time, and none of the probe's waits. Cases:
  - a start once after the load event, with Heyfleet's own entry failed, not configured or with no state; a reload once after the load event when both lists leave Heyfleet out;
  - nothing before the load event: a failure or a message first, then a healthy load; a failure first, then a load that still shows it failed (one start, after the load); a page-only chat that never loads;
  - nothing when the server runs or is connected, starting, turned off, waiting for a sign-in or stopped; when `enabled` is false; when two entries have the name, or the entry has another source or plugin; when an answer is not a list or misses a field; when a list holds a `pending` server (no reload); when Heyfleet is not set up; when the plugin is off or the off-switch cannot tell;
  - one attempt per load, in both orders (not listed, then listed and failed; listed and failed, then not listed); after a thrown call, a refused call and a call with no answer; after repeated load events, messages and a reload in the same load; two chats each with their own attempt; a new process (a new load) with a new attempt;
  - a Heyfleet status event during a look (for example the user turns it off): that look acts on nothing, and one more look follows with fresh answers; a failure during a healthy look leads to that one more look; overlapping events never give two calls at once;
  - shutdown during a look or during a call: no call after it, and the process can end;
  - the extension's line for each outcome (runs now, still does not run, no answer), with no message text in it, and nothing when it cannot be written;
  - the new agent line in the session-start hook, exactly
- [ ] 1.2 Update the existing exact checks so that they still catch a wrong layout or an unwanted line: the plugin layout test (one extension, `com.github.copilot/extensions/heyfleet/extension.mjs`, and nothing else in that folder), the agent-line tests and the checks that no unwanted line comes (they match the new line exactly, not by a part of the old one)
- [ ] 1.3 Run them before the code and read the expected failures

## 2. Implementation

- [ ] 2.1 Shared code in `core/` for the decision; `npm run build`
- [ ] 2.2 `plugins/copilot/com.github.copilot/extensions/heyfleet/extension.mjs`: join, hand over the chat and its events
- [ ] 2.3 The new line in `plugins/copilot/scripts/session-start.js`
- [ ] 2.4 Bring every text in line: `docs/design.md` (replace "No JS extension"), `README.md`, `PRIVACY.md`, `docs/agent-setup.md`, `plugins/copilot/README.md`, the Copilot plugin's description and skill, and the other plugins' pages and skills where they speak of this gap; each says what the extension may touch (a reload touches the chat's other tool servers), its memory, that Copilot decides its permission, and that it keeps nothing

## 3. Checks

- [ ] 3.1 Run `npm test` under the hard time limit and `npm run spec:validate`
- [ ] 3.2 Run deliberate breaks in a scratch copy and confirm each is caught by a test without the clock; a break that only hangs until the time limit does not count as caught
- [ ] 3.3 Live acceptance check with a test build in the GitHub Copilot app, with test-only evidence and no message text:
  - make the real gap happen in one chat, in the order of the live round of 2026-12-27 that made it happen; trace that chat from its unload through a wake whose hooks run with no usable Heyfleet server, the extension joining and passing its off-switch, Copilot's actual list and states, the one action, and then a Heyfleet tool call that works in that chat on the wake's own turn, with no person and no extra turn;
  - a healthy wake of another chat: the extension takes no action;
  - the extension's process ends at the idle unload and at an app quit;
  - if the gap cannot be made to happen: say so, keep the issue open, and claim nothing more than the bounded attempt
  - then the published release back in place, and its version checked

## 4. Review and archive

- [ ] 4.1 Answer the review round
- [ ] 4.2 Write the result with its date into `docs/design.md`
- [ ] 4.3 Archive this change as the last commit
