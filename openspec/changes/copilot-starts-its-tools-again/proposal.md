## Why

GitHub Copilot sometimes brings back a chat without starting the plugin's tool server: Heyfleet's hooks run, but the chat has none of Heyfleet's tools (seen in live tests from 2026-12-21; reported to Copilot). Since 0.6.0 the agent of such a chat is told, and it asks its user to type `/mcp reload`. That needs a person: a notice or a job that lands in such a chat waits until the user is back.

The maintainer asked on 2026-12-28 for a way around the gap that needs no step by the user, and said that its tests must not rest on a timer.

Probes on 2026-12-28 found a way worth building and testing. A Copilot plugin can carry an extension, a small program that Copilot starts with each chat it loads, also when it brings a chat back. The app's own Word, Excel and PowerPoint plugins carry one in the same place. The extension may use the chat's own controls for its tool servers: it can see whether a server runs and start one by name. In the live app a probe extension ran with no question to the user; after the probe's own server was killed in a loaded chat, it started it again in about 0.1 s with no turn, and a later turn called the tool.

What the probes did not show: the real gap. It does not come on demand, and a killed server or a healthy wake is not the gap. So this change promises one bounded attempt, not a mended chat. Whether the attempt mends the real gap is settled only by the live acceptance check in the tasks; if the gap cannot be made to happen there, the issue stays open.

## What Changes

- The Copilot plugin gets a small extension. In a chat of the desktop app whose plugin is on and set up, after Copilot reports that the chat's tool servers have loaded, it looks at Heyfleet's tool server. Only when every answer of Copilot agrees that Heyfleet's own server is listed for this chat, comes from this plugin, is turned on and is not running (failed, not configured, or with no state) does it ask Copilot to start that one server by name. Any answer that says it runs, is starting, turned off, stopped or waiting for a sign-in, and any conflicting or unclear answer, means no action.
- It never reloads the chat's tool servers. When Copilot does not list Heyfleet's server at all, the extension cannot tell a gap from a deliberate exclusion, and a reload would restart every other tool server of the chat; that case stays with the user's `/mcp reload`.
- At most one start per extension process. In what was seen, Copilot started one extension process per chat load, so there it came to one start per load; that is not guaranteed. If Copilot starts a new extension process inside the same load (not seen; for example if its extensions are reloaded), that process may ask for one more start: a chat can then get more than one start of Heyfleet's server in one load, one per such process. Repeated events, messages or new tool servers in the same process give no other.
- It acts only on Copilot's own events, never on a timer. A chat that only shows a page and starts no tool server stays as it is.
- It does nothing in a healthy chat, in a chat whose user turned Heyfleet's server off, before Heyfleet is set up, and where the plugin is off (Orca, the `copilot` command line); there it does not even join the chat. After an attempt it writes one line with what it asked for and what it saw after, without saying who stopped the server.
- When the attempt does not help, the extension does nothing more in that process. A start that failed may have left Heyfleet's own server in a failed state; no other server is touched. The agent's line and `/mcp reload` stay the way for the user.
- The line that the agent of a resumed chat without the tools gets changes its words: the tools were not running when the chat came back, Heyfleet's extension may start them, so the agent looks once more first; only when they are still missing does it ask its user to type `/mcp reload`, and then to open a new chat. When the line comes stays as it is: only at a resume of a named chat with no running start record. A server that stops later in a loaded chat gets no line.
- The waker's log line, a while after a wake, stays as it is.
- Not here: a copy (fork) of the chat that takes over. It would add a chat to the user's side bar and move the name.

## What it costs and what it may touch

- **Only Heyfleet's own server.** The extension starts Heyfleet's tool server by name and nothing else. It stops and reloads nothing. In the rare case of a second extension process in one load, Heyfleet's server may be started a second time.
- **One more process per loaded chat.** Copilot starts the extension in every chat of the app that it loads with the plugin on, also in chats that the app opens by itself at its start (two seen live). It used about 74 MB of memory in one measurement (2026-12-28, one chat). Where the plugin is off it ends at once without joining. It ends when Copilot unloads the chat or the app quits, also while a call of it is still out.
- **Copilot decides whether it may run.** Copilot asks for a permission of kind `extension-launch` before it starts an extension; in the live app on 2026-12-28 nothing was shown to the user, but another setting or policy may ask or refuse. A refusal leaves the hooks, the tools and the agent's line as in 0.6.0. Heyfleet adds no automatic approval, no setting and no hook for it; the plugin's approval hook stays limited to its three tools.
- **What it sees and keeps.** The extension receives the chat's events, message events included, and the list of the chat's tool servers. It uses only the kind of each event and the name, source, plugin, on/off and state of each server. It keeps nothing of them, opens nothing of Heyfleet's store, reads no file's contents (it only looks whether Heyfleet's identity and settings files are there), writes nothing new to disk, and contacts no service itself. The server that it starts does its normal work. Its one line goes where the plugin's other lines go, into Copilot's own log, and holds the chat's id, as `PRIVACY.md` already says of such lines.

## Impact

- New: `plugins/copilot/com.github.copilot/extensions/heyfleet/extension.mjs` and shared code in `core/` for its decision, copied into `plugins/*/core/` by `npm run build`.
- Changed: the words of the line in `plugins/copilot/scripts/session-start.js`.
- Texts: `docs/design.md` (the decision "No JS extension" of 2026-12-20 is replaced), `README.md`, `PRIVACY.md`, `docs/agent-setup.md`, `plugins/copilot/README.md`, the Copilot plugin's description and skill where they speak of the gap.
- Tests whose exact checks change: the plugin layout (one extension, in its place), the agent's line, and the checks that no unwanted line comes; the waker's check stays as it is.
- No change to the wire format, the store, the tools, the commands or the other apps.
