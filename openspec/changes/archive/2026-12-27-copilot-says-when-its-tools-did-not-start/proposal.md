## Why

GitHub Copilot sometimes brings back an idle chat without starting the plugin's tool server: Heyfleet's hooks run, but the chat has none of Heyfleet's tools (seen in live tests from 2026-12-21; reported to Copilot). The agent can then only say that the tools are missing, and its user does not know why or what to do. The notice that woke the chat stays unread, and nothing says so.

A study on 2026-12-27 found that typing `/mcp reload` in the chat's own message box starts the chat's plugin servers again, with no AI turn and no loss of the chat. Only the user can do that: sent from outside, the same text reaches the model as plain text. A new chat also gets around the gap, but loses the history.

## What Changes

- The Copilot plugin's tool server writes a small start record for its own chat when it starts (the chat's id that Copilot gives it, its process id, its start time), and drops the records of servers that are gone.
- When a chat that holds a name resumes, and no server of that chat runs, the session-start hook tells the agent so in one line: its user should type `/mcp reload` in this chat and send it, then try again, and open a new chat only if the tools are still missing. The hook looks a second time after about 1.5 s before it says so, and it never says so in a healthy chat.
- About 10 s after a wake was sent to a Copilot chat, the waker writes one line to its log when no server of that chat runs: the wake was sent, but Copilot did not start Heyfleet there, so its notices stay unread. Nothing else changes for that wake.
- Not here: a copy (fork) of the chat made by the waker, and a command-line way for an agent without the tools. Both change more of what Heyfleet does.

## Impact

- New shared code `core/copilot-starts.js`, copied into `plugins/*/core/` by `npm run build`.
- `plugins/copilot/scripts/server.js`, `plugins/copilot/scripts/session-start.js`, `core/copilot-server.js`, `core/copilot-waker.js`.
- `docs/design.md` and `plugins/copilot/README.md`.
- A new folder `servers/` inside Heyfleet's Copilot folder, with one small file per running tool server. No change to the wire format, the store, the tools or the commands.
