## Why

Right after the GitHub Copilot app or the Codex app was opened again, a wake can reach a chat that cannot read yet. Seen on 2026-12-25 with 0.5.2: in Copilot a notice woke its chat 25 seconds after the start, and that turn had none of Heyfleet's tools; a second notice later waited behind the first, and its wake, sent about 100 seconds after the app was opened again, was taken by the app (exit 0) and ran no turn at all. In Codex a notice woke its chat soon after the start, and the chat's `inbox` was answered that the hooks had not run, so Heyfleet could not tell which chat called.

The code at 0.6.0 still does this, in both apps:

- A wake counts as done when the app takes it. Then the chat is held: no other wake goes to it until it reads its inbox or 15 minutes have passed. A chat that could not read does not read, so the next notice waits 15 minutes.
- Each notice is announced at most once per chat. The first notice is never announced again: when no other notice comes, it stays silent until somebody calls `inbox`.
- In Codex, when the woken turn ran without the plugin's hooks, the plugin cannot see that the line started. The line then counts as still waiting, and the chat gets no other line for an hour after it was opened for it.

The 20-second wait after the start of Copilot (since 2026-12-25) does not help here: the app was older than 20 seconds in both Copilot cases.

## What Changes

- In GitHub Copilot and Codex, a first wake that went out and that no read of its chat followed within 5 minutes is retried once, in the same way, with the count of all the chat's unread notices. A read is an `inbox` call that Heyfleet ties to that chat; a call that Heyfleet answers without knowing the chat does not count.
- Only the notices that caused the first wake cause its retry, while one of them is still unread and routed to that chat. A notice that comes in those 5 minutes wakes the chat at once, and the two first wakes share one retry, due 5 minutes after the later one. So each notice causes at most two wakes of a chat; a later wake for another notice may still count it.
- In Codex, the 5 minutes count from the moment the line started a turn. When no start was seen (the hooks did not run), they count from the moment it was queued or its chat was opened for it, whichever is later. A read while the line still waits cancels the retry.
- A wake whose outcome is uncertain (a time limit, a signal, a stop, a lost lease) is not retried. A retry that definitely failed releases the notices that it announced first, for the hint, and ends the hold; nothing is tried a third time.
- No wake waits any more for a read, for an earlier wake or for the retry: the 15 minutes after a wake, the wait behind a Codex line that has not started, and the hold after an uncertain wake go. In Codex a new line goes behind any earlier one and never stops a running turn; Copilot keeps moving its line into the running turn.
- A retry that starts a turn costs one more turn of that chat's AI, and so can a wake for a later notice. Antigravity, Claude Code and Orca stay as they are.

## Impact

- `openspec/specs/harness-plugins` (the Codex and Copilot requirements, Copilot's mailroom in the Orca plugin, the clock rule, and a new requirement) and `openspec/specs/message-delivery` (one wake for several notices, at most one announcement per chat, one message at a time, and the cost of one turn per message).
- `core/copilot-waker.js`, `plugins/codex/scripts/waker.js` (and the hook and log paths they share), and the copies under `plugins/*/core/` that `npm run build` writes.
- `docs/design.md`, `README.md`, `PRIVACY.md`, the plugin READMEs and the skills of Copilot and Codex.
- One more kind of state row in each app's store, `copilot-wake-again:<chat>` and `codex-wake-again:<chat>`, which holds a time, notice ids and a random local marker (in Codex also the count and the name that the first line named, and that line's first start; and the marker of a later first wake while it is being sent) until the retry is used or the chat reads; once none of the notices is left, an unsent row goes in the next round and a sent one when its 5 minutes are over. In Codex the retry's line ends with `Again.`, and its hold has a mark that it waits for that line. No change to the wire, the tools or the commands.
