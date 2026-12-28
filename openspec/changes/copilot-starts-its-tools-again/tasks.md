## 0. Study and specification

- [x] 0.1 Probe the ways around the gap with a throwaway plugin, offline and in the live app, on stand-ins for the gap; measure the memory of each extension way and of Heyfleet's own tool server; weigh the other ways by the probes of 2026-12-27 and by reading (2026-12-28; see design.md)
- [ ] 0.2 The maintainer says yes to this change of the specification, the start tool with no approval card included

## 1. Independent tests (red first)

- [ ] 1.1 A separate test author writes tests from the issue, this change and the public interface, with an injected chat (its answers to `isServerRunning`, `listConfigured` and `startServer`), an injected process check and file lookup, and explicit calls; no sleep, real timeout or race against a fixed time, and none of the probe's waits. Cases:
  - the declared tool: `extension.json` beside `extension.mjs` declares exactly one tool, `heyfleet_start_tools`, with `skipPermission` true and `initialization` `module`, and the extension registers the same name with `skipPermission` when it joins; it subscribes to no event;
  - off: an `ORCA_` variable, the `copilot` command line, an ancestry that cannot be read; Heyfleet not set up, with each of the two files absent and with the lookup refused; the chat's record names another client, or one in a form the check cannot read: the off answer, no call to the chat's controls, no folder made, nothing written; the record missing or its read refused on desktop ancestry: it goes on;
  - one start, by name, with Heyfleet's own entry failed, not configured or with no state, and every answer agreeing; then the started answer when Copilot answers that it runs, and the still-down answer when it does not, or when the call or that question fails;
  - the runs answer (runs, or listed connected) and the starting answer (listed starting), with no start;
  - no start, with the answer that asks for `/mcp reload`, when any answer says turned off, waiting for a sign-in or stopped; when `enabled` is false; when two entries have the name, or the entry has another source or plugin; when answers disagree (listed failed and `isServerRunning` says running; listed connected and `isServerRunning` says not running); when an answer is not a list or misses a field; when Heyfleet's server is not listed; when a call throws before the start;
  - never a reload, a restart, a start with a configuration or a start of another server, in any case;
  - one start per process: after a thrown call, a refused call and a call with no answer; a second call with the server down again gets the already-started answer; a new process starts with its own;
  - two calls at once: one at a time, the second answered by fresh answers after the first, never two starts;
  - the extension's line for each outcome, with no message text in it, and nothing else when it cannot be written;
  - the new agent line in the session-start hook, exactly; the skill's instruction for a missing or failing Heyfleet tool
- [ ] 1.2 Update the existing exact checks so that they still catch a wrong layout or an unwanted line: the plugin layout test (one extension, `com.github.copilot/extensions/heyfleet/` with `extension.json` and `extension.mjs` and nothing else), the agent-line tests and the checks that no unwanted hook line comes (they match the new line exactly, not by a part of the old one). Keep the waker's check as it is, with its own line
- [ ] 1.3 Run them before the code and read the expected failures

## 2. Implementation

- [ ] 2.1 Shared code in `core/` for the decision and the answers; `npm run build`
- [ ] 2.2 `plugins/copilot/com.github.copilot/extensions/heyfleet/extension.json` and `extension.mjs`: join, register the tool, and on each call the checks, the look and the one start
- [ ] 2.3 The new words of the line in `plugins/copilot/scripts/session-start.js`, and the instruction in the Copilot plugin's skill
- [ ] 2.4 Bring every text in line: `docs/design.md` (replace "No JS extension"), `README.md`, `PRIVACY.md`, `docs/agent-setup.md` (setup and the install ask: the start tool runs with no card), `plugins/copilot/README.md`, the Copilot plugin's description and skill, and the other plugins' pages and skills where they speak of this gap; each says that the tool only starts Heyfleet's own server, that no process of it runs until an agent calls it, its memory after that, that Copilot decides whether the extension may run, and that it keeps nothing

## 3. Checks

- [ ] 3.1 Run `npm test` under the hard time limit and `npm run spec:validate`, the normal way, with `agy` and `claude` on the PATH; say which tests skipped
- [ ] 3.2 Run deliberate breaks in a scratch copy and confirm each is caught by a test without the clock; a break that only hangs until the time limit does not count as caught
- [ ] 3.3 Live acceptance check with a test build in the GitHub Copilot app, on the cheapest model. Evidence is test-only and taken outside the plugin: `ps` (process ids, parents, exits), Copilot's own logs, the chat's event file read by event type, tool name and server fields only, Copilot's log for the extension's line, and a throwaway probe extension in the same chat that prints each listed server's name, source, `sourcePlugin`, `enabled` and state. No message text.
  - make the real gap happen in one chat, in the order of the live round of 2026-12-27 that made it happen; trace that chat from its unload through a wake whose hooks run with no usable Heyfleet server, the agent calling `heyfleet_start_tools` from the hook's line alone, Copilot's actual list and states, the one start, and then a Heyfleet tool call that works in that chat on the wake's own turn, with no person and no extra turn; record which state the gap showed, also when it is a missing listing, where the tool does not start;
  - a healthy chat and a chat that the app opens at its start: no process of Heyfleet's extension;
  - a chat that asks for approval: no card for the start tool; what the app shows for the extension's launch;
  - after a call: the extension's process ends at the chat's idle unload and at an app quit;
  - if the gap cannot be made to happen: say so, keep the issue open, and claim nothing more than the bounded attempt
  - then the published release back in place, and its version checked

## 4. Review and archive

- [ ] 4.1 Answer the review round
- [ ] 4.2 Write the result with its date into `docs/design.md`
- [ ] 4.3 Archive this change as the last commit
