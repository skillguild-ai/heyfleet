## Why

GitHub Copilot sometimes brings back a chat without starting the plugin's tool server: Heyfleet's hooks run, but the chat has none of Heyfleet's tools (seen in live tests from 2026-12-21; reported to Copilot). Since 0.6.0 the agent of such a chat is told, and it asks its user to type `/mcp reload`. That needs a person: a notice or a job that lands in such a chat waits until the user is back.

The maintainer asked on 2026-12-28 for a way around the gap that needs no step by the user, and said that its tests must not rest on a timer.

Probes on 2026-12-28 found a way worth building and testing. A Copilot plugin can carry an extension, a small program that Copilot starts with each chat it loads, also when it brings a chat back. The app's own Word, Excel and PowerPoint plugins carry one in the same place. The extension may use the chat's own controls for its tool servers: it can see whether a server runs, start one by name, and reload them all. In the live app a probe extension ran with no question to the user; after the probe's own server was killed in a loaded chat, it started it again in about 0.1 s with no turn, and a later turn used the tool.

What the probes did not show: the real gap. It does not come on demand, and a killed server or a healthy wake is not the gap. So this change promises one bounded attempt, not a mended chat. Whether the attempt mends the real gap is settled only by the live acceptance check in the tasks; if the gap cannot be made to happen there, the issue stays open.

## What Changes

- The Copilot plugin gets a small extension. In a chat of the desktop app whose plugin is on and set up, after Copilot reports that the chat's tool servers have loaded, it looks at Heyfleet's tool server. Only when Copilot's answers clearly say that Heyfleet's own server is listed, turned on and not running (failed, not configured, or with no state) does it ask Copilot to start that one server. Only when Copilot's answers clearly say that Heyfleet's server is not listed at all does it ask Copilot to reload the chat's tool servers, as `/mcp reload` does. Any unclear answer means no action.
- One attempt per chat load: from the moment Copilot loads the chat until it unloads it, the extension asks for at most one start or one reload, never both, and never a second, also when the call is refused or its outcome is unknown. Repeated events, messages, a reload or new tool servers in the same load do not give it another.
- It acts only on Copilot's own events, never on a timer. A chat that only shows a page and starts no tool server stays as it is.
- It does nothing in a healthy chat, in a chat whose user turned Heyfleet's server off, before Heyfleet is set up, and where the plugin is off (Orca, the `copilot` command line). After an attempt it writes one line with what it asked for and what it saw after, without saying who stopped the server.
- The line that the agent of a resumed chat without the tools gets changes: the tools were not running when the chat came back, Heyfleet's extension may start them, so the agent looks once more first; only when they are still missing does it ask its user to type `/mcp reload`, and then to open a new chat. The line comes only when the chat resumes: a server that stops later in a loaded chat gets no line. The line stays for every case where the extension does not help.
- The waker's log line, a while after a wake, stays as it is.
- Not here: a copy (fork) of the chat that takes over. It would add a chat to the user's side bar and move the name.

## What it costs and what it may touch

- **A reload touches every tool server of the chat.** When Heyfleet's server is not listed, the one reload restarts every other tool server of that chat too, and a call of another server that runs at that moment can be cut, even when Heyfleet's server still does not come back. A reload that fails part way may have restarted some of them. This happens at most once per chat load. A start by name touches only Heyfleet's server.
- **One more process per loaded chat.** Copilot starts the extension in every chat of the app that it loads with the plugin on, also in chats that the app opens by itself at its start (two seen live). It used about 74 MB of memory in one measurement (2026-12-28, one chat). It ends when Copilot unloads the chat or the app quits, also while a call of it is still out.
- **Copilot decides whether it may run.** Copilot asks for a permission of kind `extension-launch` before it starts an extension; in the live app on 2026-12-28 nothing was shown to the user, but another setting or policy may ask or refuse. A refusal leaves the hooks, the tools and the agent's line as in 0.6.0. Heyfleet adds no automatic approval, no setting and no hook for it; the plugin's approval hook stays limited to its three tools.
- **What it sees and keeps.** The extension receives the chat's events, message events included, and the list of the chat's tool servers. It uses only the kind of each event and the name, source, plugin, on/off and state of each server. It keeps nothing of them, opens nothing of Heyfleet's store, writes nothing new to disk, and contacts no service itself. A server that it starts or reloads does its normal work, Heyfleet's server included. Its one line goes where the plugin's other lines go, into Copilot's own log, and holds the chat's id, as `PRIVACY.md` already says of such lines.

## Impact

- New: `plugins/copilot/com.github.copilot/extensions/heyfleet/extension.mjs` and shared code in `core/` for its decision, copied into `plugins/*/core/` by `npm run build`.
- Changed: the line in `plugins/copilot/scripts/session-start.js`.
- Texts: `docs/design.md` (the decision "No JS extension" of 2026-12-20 is replaced), `README.md`, `PRIVACY.md`, `docs/agent-setup.md`, `plugins/copilot/README.md`, the Copilot plugin's description and skill where they speak of the gap.
- Tests whose exact checks change: the plugin layout (one extension, in its place), the agent's line, and the checks that no unwanted line comes.
- No change to the wire format, the store, the tools, the commands or the other apps.
