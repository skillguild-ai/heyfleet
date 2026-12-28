## Why

GitHub Copilot sometimes brings back a chat without starting the plugin's tool server: Heyfleet's hooks run, but the chat has none of Heyfleet's tools (seen in live tests from 2026-12-21; reported to Copilot). Since 0.6.0 the agent of such a chat is told, and it asks its user to type `/mcp reload`. That needs a person: a notice or a job that lands in such a chat waits until the user is back.

The maintainer asked on 2026-12-28 for a way around the gap that needs no step by the user, and said that its tests must not rest on a timer.

Probes on 2026-12-28 found such a way. A Copilot plugin can carry an extension, a small program that Copilot starts with each chat, also when it brings a chat back. The app's own Word, Excel and PowerPoint plugins carry one in the same place. The extension may use the chat's own controls for its tool servers: it can see whether a server runs, and start it. In the live app, a third-party probe extension ran with no question to the user, and after the probe's server was killed it started it again in about 0.1 s, with no turn; the next turn used the tool.

## What Changes

- The Copilot plugin gets a small extension. In each chat of the desktop app, once Copilot has finished loading the chat's tool servers, it looks whether Heyfleet's tool server runs. When it does not, and the user did not turn it off, it starts it for that chat, through the chat's own controls. When Heyfleet's server is not even listed for the chat, it reloads the chat's tool servers once, as `/mcp reload` does. It acts only on Copilot's own events (a load that ended, Heyfleet's server failing, a new message), at most once each time Copilot brings the chat back, and never on a timer.
- It does nothing in a healthy chat, in a chat whose user turned Heyfleet's server off, and where the plugin is off (Orca, the `copilot` command line). It reads nothing of Heyfleet's store and sends nothing. When it started the tools again, it writes one line to Heyfleet's log.
- The line that the agent of a resumed chat without the tools gets changes: Heyfleet tries to start the tools again by itself, so the agent looks for them once more first. Only when they are still missing does it ask its user to type `/mcp reload`, and then to open a new chat. The line stays for the case where the way around fails.
- The waker's log line, a while after a wake, stays as it is.
- Not here: a copy (fork) of the chat that takes over. It would add a chat to the user's side bar and move the name; the extension makes it unneeded unless the extension itself fails.

## Impact

- New: `plugins/copilot/com.github.copilot/extensions/heyfleet/extension.mjs` and shared code in `core/` for its decision, copied into `plugins/*/core/` by `npm run build`.
- Changed: the line in `plugins/copilot/scripts/session-start.js`.
- Each loaded Copilot chat runs one more small process while it is loaded (about 74 MB measured for the probe on 2026-12-28), next to Heyfleet's tool server.
- Texts: `docs/design.md` (the decision "No JS extension" of 2026-12-20 is replaced), `README.md`, `PRIVACY.md`, `docs/agent-setup.md`, `plugins/copilot/README.md`, the Copilot plugin's description and skill where they speak of the gap.
- No change to the wire format, the store, the tools, the commands or the other apps.
