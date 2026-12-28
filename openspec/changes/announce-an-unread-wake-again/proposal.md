## Why

Right after the GitHub Copilot app or the Codex app was opened again, a wake can reach a chat that cannot read yet. Seen on 2026-12-25 with 0.5.2: in Copilot a notice woke its chat 25 seconds after the start, and that turn had none of Heyfleet's tools; a second notice later waited behind the first, and its wake, sent about 100 seconds after the app was opened again, was taken by the app (exit 0) and ran no turn at all. In Codex a notice woke its chat soon after the start, and the chat's `inbox` answered that the hooks had not run.

The code at 0.6.0 still does this, in both apps:

- A wake counts as done when the app takes it. Then the chat is held: no other wake goes to it until it calls `inbox` or 15 minutes have passed. A chat that could not read does not call `inbox`, so the next notice waits 15 minutes.
- Each notice is announced at most once per chat. The first notice is never announced again: when no other notice comes, it stays silent until somebody calls `inbox`.
- In Codex, when the woken turn ran without the plugin's hooks, the plugin cannot see that the line started. The line then counts as still waiting, and the chat gets no other line for an hour after it was opened for it.

The 20-second wait after the start of Copilot (since 2026-12-25) does not help here: the app was older than 20 seconds in both Copilot cases.

## What Changes

- In GitHub Copilot and Codex, a wake that went out and that its chat did not answer with `inbox` within 5 minutes is announced once more, in the same way, with the count of all the chat's unread notices. A notice that came in those 5 minutes is counted in that second wake, so it waits 5 minutes, not 15.
- Each notice is counted in at most two wakes of one chat. After the second wake the 15-minute hold of today follows, and a notice that is still unread stays unread for `inbox`, as today.
- In Codex, the 5 minutes count from the moment the line started a turn. When no start was seen (the hooks did not run), they count from the moment it was queued or its chat was opened for it, whichever is later. The one-hour rule for a lost line stays for the second line.
- A wake whose outcome is uncertain (a time limit, a signal, a stop, a lost lease) is still announced only once.
- Antigravity, Claude Code and Orca stay as they are.

## Impact

- `openspec/specs/harness-plugins` (the Codex and Copilot requirements, and a new requirement) and `openspec/specs/message-delivery` ("Each notice SHALL be announced at most once per chat").
- `core/copilot-waker.js`, `plugins/codex/scripts/waker.js`, and the copies under `plugins/*/core/` that `npm run build` writes.
- `docs/design.md` (the normative rules under the wake table, the Copilot and Codex wake bullets) and the plugin READMEs where they say a notice is announced once.
- No change to the wire, the tools, the commands or what is kept, but for one more field in the state row of a chat's hold.
