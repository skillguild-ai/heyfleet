## 0. Study and specification

- [x] 0.1 Probe the ways around the gap with a throwaway plugin, offline and in the live app, on stand-ins for the gap; measure the memory of each extension way and of Heyfleet's own tool server; probe the older spelling of the declaration and an eager start; weigh the other ways by the probes of 2026-12-27 and by reading (2026-12-28; see design.md)
- [x] 0.2 The maintainer says yes to this change of the specification, with each of its two points on its own: the start tool with no approval card, and the one tool listed where the plugin is off (2026-12-28)

## 1. Independent tests (red first)

- [x] 1.1 A separate test author writes tests from the issue, this change and the public interface, with an injected chat (its answers to `isServerRunning`, `listConfigured` and `startServer`, each a promise that the test settles, so that a pending call, a queued call and a shutdown can be put in any order), an injected process check, file lookup and environment, and explicit calls; no sleep, real timeout or race against a fixed time, and none of the probe's waits. Cases:
  - the declaration: `extension.json` holds exactly `version` 1, `initialization` `module` and one tool, `heyfleet_start_tools`, with no parameters (`additionalProperties` false) and `skipPermission` true, and no `$schema`, `schemaVersion`, commands or canvases; the extension registers the same name, description, parameters and `skipPermission` when it joins, and nothing else (no command, no tool server, no other tool);
  - the start mark: without `COPILOT_EXTENSION_INITIALIZATION=module` it ends without joining and calls nothing;
  - input: a call with another chat's id, another server's name, a configuration or any other input acts exactly as a call with none, on its own chat and on `heyfleet` only;
  - off: an `ORCA_` variable, the `copilot` command line, an ancestry that cannot be read; Heyfleet not set up, with each of the two files absent and with the lookup refused; the chat's record names another client, or one in a form the check cannot read: the off answer, no call to the chat's controls, no folder made, nothing written, nothing of the store opened; the record missing or its read refused on desktop ancestry: it goes on;
  - one start, by name, in the down state (a confirmed entry failed, not configured or with no state, and not running); then each answer after it (connected, starting, does not run, not confirmed) by the fresh answers, and the not-confirmed answer when the call is refused, throws or never settles before a shutdown report, and when the fresh answers disagree;
  - connected and starting only with a confirmed entry and an agreeing answer; starting, with no start, for a confirmed entry that is connected and running with `toolsLoaded` false; no answer ever says that the tools work; never connected or starting for an entry of another source or plugin, two entries of the name, or the disagreeing pairs (connected and not running, pending and running, failed, not configured or no state and running), each with its reason in the answer;
  - no start, with the reason, when the entry is turned off, waits for a sign-in or is stopped; when `enabled` is false; when an answer is not a list or misses a field; when Heyfleet's server is not listed; when a call throws before the start;
  - never a reload, a restart, a start with a configuration or a start of another server, in any case;
  - one start per process: after a thrown call, a refused call and a call with no answer, a later call in the down state gets the asked-before answer and no start; a later call in any other state gets the same answer as a first call would (connected, starting, or not confirmed with its reason: not listed, turned off, two entries, another source, answers disagree); a new process starts with its own;
  - two calls at once: one at a time, the second answered by fresh answers after the first, never two starts; a shutdown report while one call is out and one waits: both answered at once as not confirmed (the waiting one with `the chat is closing`, the one whose start was asked with the start not confirmed), no call to the chat's controls after the report, and when the test then settles the outstanding promises, nothing more happens (no call, no second answer, no second line);
  - the extension's line for each outcome after a start, with the chat's id and no input, server detail, error text or message text in it, and no line without a start, and nothing else when it cannot be written; the answers hold no input, server detail or error text either;
  - the new agent line in the session-start hook, exactly; the skill's instruction for a Heyfleet tool that is missing or fails, for the user's request or unread notices, at most once;
  - the Copilot setup notice in `core/cli.js` names the start tool, exactly
- [x] 1.2 Update the existing exact checks so that they still catch a wrong layout or an unwanted line: the plugin layout test (one extension, `com.github.copilot/extensions/heyfleet/` with `extension.json` and `extension.mjs` and nothing else), the agent-line tests, the setup notice test (`APPROVAL_NOTICE`), and the checks that no unwanted hook line comes (they match the new line exactly, not by a part of the old one). Keep the waker's check as it is, with its own line, and the page texts of the chat views as they are
- [x] 1.3 Run them before the code and read the expected failures

## 2. Implementation

- [x] 2.1 Shared code in `core/` for the decision and the answers; `npm run build`
- [x] 2.2 `plugins/copilot/com.github.copilot/extensions/heyfleet/extension.json` and `extension.mjs`: the start mark, join, register the tool, the shutdown listener, and on each call the checks, the look and the one start
- [x] 2.3 The new words of the line in `plugins/copilot/scripts/session-start.js`, the instruction in the Copilot plugin's skill, and the Copilot setup notice in `core/cli.js`
- [x] 2.4 Bring every text in line: `docs/design.md` (replace "No JS extension"), `README.md`, `PRIVACY.md`, `docs/agent-setup.md` (setup and the install ask: the start tool runs with no card), `plugins/copilot/README.md`, the Copilot plugin's description and skill, and the other plugins' pages and skills where they speak of this gap; each says that the tool only asks to start Heyfleet's own server, once per extension process, that with a version of Copilot that reads the declaration no process of it runs until an agent calls it, that any call, also in a healthy chat, brings its memory until the chat unloads, that a version that does not read it may ask for the launch and run it briefly at each chat load, that only the model judges the need, that skipping the tool's card does not skip Copilot's launch permission, that it is listed where the plugin is off and starts nothing there, that Copilot decides whether the extension may run, and that it keeps nothing. The manual `/mcp reload` stays in each text that has it

## 3. Checks

- [x] 3.1 Run `npm test` under the hard time limit and `npm run spec:validate`, the normal way, with `agy` and `claude` on the PATH; say which tests skipped
- [x] 3.2 Run deliberate breaks in a scratch copy and confirm each is caught by a test without the clock; a break that only hangs until the time limit does not count as caught
- [ ] 3.3 Live acceptance check with a test build installed as the plugin is installed for users (its real source and plugin name), in the GitHub Copilot app, on the cheapest model. Evidence is test-only and taken outside the plugin: `ps` (process ids, parents, exits), `footprint` of the extension's process, Copilot's own logs, the chat's event file read by event type, tool name and server fields only, Copilot's log for the extension's line, and a throwaway probe extension in the same chat that prints each listed server's name, source, `sourcePlugin`, `enabled` and state. No message text.
  - before any call, with the app's version of Copilot: the tool listed, the extension dormant, no launch and no `extension-launch` request, in a new chat, in chats that the app opens by itself at its start, and in a chat that comes back only for its page;
  - the real gap, in one chat set to ask for approval, in the order of the live round of 2026-12-27 that made it happen: trace that chat from its unload through a real wake whose hooks run with no usable Heyfleet server; the agent calling `heyfleet_start_tools` from the hook's line alone, with nothing told in a message; a cold first launch of the extension; Copilot's actual list and states; the one start; and then `inbox` working in that chat on the wake's own turn. No person at any point, the launch included: any card, prompt or question to the user, a missing listing, an instruction not followed, or an outcome that cannot be confirmed leaves the issue open. Record which state the gap showed;
  - after a call: the extension's process ends at the chat's idle unload and at an app quit;
  - where the plugin is off: in the `copilot` command line and in Copilot under Orca, whether the tool is listed; a call there answers off, and no server control, hook action, store or mailroom of Heyfleet runs (by `ps`, Copilot's logs and the store's files);
  - a launch that fails: the extension's file made unreadable in the test build, the call fails and the agent's answer names `/mcp reload`;
  - if the gap cannot be made to happen: say so, keep the issue open, and claim nothing more than the bounded attempt
  - then the published release back in place, and its version checked

## 4. Review and archive

- [ ] 4.1 Answer the review round
- [ ] 4.2 Write the result with its date into `docs/design.md`
- [ ] 4.3 Archive this change as the last commit
