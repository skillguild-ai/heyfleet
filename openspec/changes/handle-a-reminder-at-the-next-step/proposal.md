## Why

Heyfleet tells a chat of a new notice with a short reminder line. When that chat is in a turn, each app does something else today:

- GitHub Copilot moves our line into the running turn (seen 2026-12-22).
- Antigravity's line came in as a step of the running turn, in the one case tried (seen 2026-12-19).
- Codex starts our queued line only once the whole turn has ended (seen 2026-12-22).
- Orca's mail to a busy chat waits for its next turn, as Orca's texts said when the Orca plugin was built (not tested).
- Claude Code wakes a chat by a waiter that is armed when a turn ends, so a chat in a turn hears of the notice after that turn at the latest (what a waiter that still waits from an earlier turn does was not tried).

So the same notice reaches a busy chat at once in one app and only after a long turn in another. On 2026-12-28 the maintainer asked for one behaviour in all five apps: a reminder is handled at the chat's next step, and the work goes on. A wait behind the whole turn comes only where an app gives no other way. Notices keep their order, and nothing of Heyfleet reorders them.

A study of 2026-12-28 looked at what each app lets a program do with a chat in a turn (design.md, "Context"). Each app has a way.

## What Changes

The points to settle. Each is marked with who decided it, all on 2026-12-28.

The rule (maintainer):

- **P1. One rule in all five apps.** In Claude Code, Codex, Orca, Antigravity and GitHub Copilot, a reminder for a chat in a turn is handled at the chat's next step: after the action that runs now, and before the chat goes on. The running turn is not stopped. When the turn has no next step, a new turn starts right when the running one ends. An idle chat is woken at once, as today.
- **P2. A wait behind the whole turn only where the app gives no other way.** The spec names each such place.
- **P3. Order.** Notices are read in the order in which `inbox` gives them, the oldest first. Nothing of Heyfleet reorders notices. A reminder carries no notice text, so a reminder that comes earlier or later changes nothing of that order. A reminder may be handled before a message of the user that waits in that chat's queue.
- **P4. Live checks first.** Each app's step starts with a live check of the part that was not tried yet, in throwaway test chats only. The spec states what an app does only once it was seen. Until then it says "not yet seen", and nothing is built for that part.

Each app (maintainer):

- **P5. GitHub Copilot.** It keeps moving our line into the running turn (`github session queue send-now`). After that move, it removes our own older lines that still wait in that chat's queue (`github session queue remove`). A line carries no notice text, and the newer line counts every unread notice, so nothing is lost. It never touches an item that the user queued.
- **P6. Antigravity.** As today: the plain `agentapi send-message` came in at the next step while the chat waited on a tool (seen 2026-12-19). What happens during a model call with no tool is checked live before the spec states it.
- **P7. Orca.** A notice for a bot chat in a turn goes by Orca's own way to steer a busy chat: mail that steers, or `orca agent send --now`. A live check chooses the one that comes in during the turn, and sees how it shows. It must not pose as the user: the wrapped notice already says who sent it, another agent or Heyfleet itself.
- **P8. Codex.** A new `PostToolUse` hook adds the reminder to the running turn (`additionalContext`) after a tool call, when a notice waits for that chat that was not yet told there. The queued line (`codex queue`) stays, for an idle chat and for the end of the turn. The prompt hook still stops a line that finds nothing unread. The user trusts the plugin's hooks again in the Codex app after the update. The app's own late case stays: after the user stops a turn, a queued line does not start by itself until the user's next turn has ended (Codex's own test).
- **P9. Claude Code.** A new `PostToolUse` hook adds the reminder to the running turn (`additionalContext`). The waiter armed at Stop stays, for an idle chat and for the end of the turn. The late case stays: a chat whose process the app stopped waits for the reopener or the user.

What follows from them (AI; the maintainer agrees to these with this page):

- **P10. What "not yet told there" means.** A notice counts as told to a chat once a hint, a line of ours that started a turn there, or the hook told it to that chat's AI. A Codex line that still waits in the queue has told nothing. So in Codex a notice can be told twice: once by the hook in the running turn, and once more by its queued line after the turn, if it is still unread then. A line that finds every notice read is stopped before the model runs, as today. In Claude Code the hook, the waiter and the prompt hint share one claim, so each notice is told once there.
- **P11. A hook never gets in the way.** Each hook tells each notice at most once in a chat. It never stops, blocks or changes a tool call. It does nothing in a chat with no name, and nothing when it cannot read the store within its time limit; the notice then waits for the queued line or the waiter.
- **P12. The Orca text.** On either of Orca's ways, the text stays under 10,240 bytes in UTF-8, as an answer of `inbox` does, and reaches Orca only from a file, as today. `orca agent send` takes its text only as an argument. If the live check chooses it, that one point comes back to the maintainer before it is built.
- **P13. The texts.** The answer of `send`, the table in the five skills and the READMEs say for each app what it does for a chat in a turn, and only as far as it was seen.

## Open for the maintainer

Proposals only. Nothing here is settled, and this change builds none of it before the maintainer answers. The holds of a reminder that `announce-an-unread-wake-again` takes away (the 15 minutes after a wake, the hold while a Codex line waits, the hold after an uncertain outcome) and the cap of its Codex join are that change's, not this one's.

- **O1. A first wake that definitely failed is never tried again.** Its notice then waits for the hint at the chat's next turn or session start, which can be hours later. Proposal: try it once more after one minute. What it costs: one more run of the app's command; if that fails too, the hint as today.
- **O2. A failed Codex opening is not repeated for its line.** Proposal: try once more after one minute. What it costs: ChatGPT may come to the front once more, under the opener's rules on the front app and on input.
- **O3. A first wake whose outcome is uncertain gets no further wake.** An uncertain outcome is a time limit, a signal, a stop or a lost lease. With no later notice, its notice waits for `inbox`. `announce-an-unread-wake-again` does not cover this: its text says that a first wake whose outcome was uncertain is not retried. Proposal: give such a first wake the same one retry after 5 minutes with no read. What it costs: when the first wake did arrive, the chat is told twice; it is still at most two wakes per notice.
- **O4. Three holds stay.** Proposal: keep them. The Codex opener waits 5 minutes after the chat's last prompt, `inbox` call or name, because a turn may run there: at most 5 minutes and 30 seconds. It opens at most one chat each 30 seconds, so with many chats waiting the n-th waits n times 30 seconds. A notice gets at most two wakes, its first and one retry, as the maintainer agreed in `announce-an-unread-wake-again`. What it costs: these short waits remain.
- **O5. A choice, with no advice here.** The Codex opener opens a chat that the app has not loaded only while ChatGPT is not in front and nobody used the keyboard or the mouse for 5 seconds. With ChatGPT in front, or constant typing, the wait has no limit, and the line cannot start while the chat is not loaded.
  - Keep it: the opener never changes what the user sees, and never takes the focus while they work. But a reminder for a chat that is not loaded can come very late.
  - Add a limit, after which it opens all the same: the wait has an end. But ChatGPT can then come to the front, or show another chat, while the user works or types in it.
  The requirement "A Codex chat that is not loaded is woken too" stays as it is until the maintainer decides.

## Dropped

- Stopping the running turn: `turn/interrupt` in Codex, `github session stop` in Copilot, `--interrupt` in Orca. The maintainer wants the reminder handled without stopping the work, and one rule everywhere.
- Codex's `turn/steer`: our program cannot reach the app's own server, which talks over its standard input and output only (seen 2026-12-28).
- A `Stop` hook that keeps the turn going (`decision: "block"`, in Codex and Claude Code): it makes the user's turn longer, and the queued line or the waiter already serves the end of the turn.
- Antigravity's `PreInvocation` hook before every model call: not needed while the plain send comes in at the next step. It is looked at again only if the live check finds a gap.
- Removing our older Codex lines: Codex's command line can only add to the queue, and the prompt hook already stops a line that finds nothing unread.
- Reordering queued lines with Codex's experimental queue commands: it can reorder. Joining a new notice to a line of ours while that line is still queued: it holds a reminder back.
- A switch in `send` to queue or to interrupt: one rule everywhere, on the receiving side.

## Impact

- **Builds on `announce-an-unread-wake-again`, which merges first.** This change takes that change's text as it merges: one retry 5 minutes after a first wake that no read followed, `Again.` at the end of Codex's retry line, the notices of those 5 minutes announced in the retry, the three holds named under "Open for the maintainer" taken away, the Codex join capped at 5 minutes after the new notice, and Copilot's move into the running turn kept. It does not repeat any of it. At that change's head of 2026-12-28 (7b05d0b) the holds and the missing cap are still in its text; the steps here are built on the text that merges.
- **Written against main of 2026-12-28, rebased later.** The Copilot delta (`copilot-starts-its-tools-again` and `announce-an-unread-wake-again` each replace the whole requirement "Copilot plugin in the desktop app only"), and the requirements of message-delivery that `announce-an-unread-wake-again` also replaces ("A chat is told by a fixed hint, as the wake table says" and "One message at a time"), are written against main as it is today. They are rebased once both changes have archived: their text is kept, and only this change's sentences are added.
- **The Orca text limit.** `version-of-other-side` changes the first line of every notice in `inbox` and in Orca mail, and keeps both under 10,240 bytes. The Orca step keeps that limit on either way.
- **Code.** `core/copilot-waker.js`; `plugins/orca/lib/deliver.js` and `waker.js`; a new hook in `plugins/codex/hooks/hooks.json` with its script; a new hook in `plugins/claude-code/hooks/hooks.json` with its script, and the waiter if its live check asks for it; the `send` texts in `core/tools.js`; the copies that `npm run build` writes.
- **Documents.** `docs/design.md` (the wake table, the `send` texts, "A chat in a turn"), `README.md`, the plugin READMEs, the five skills, and `PRIVACY.md` if a new local record is kept.
- **Local records.** Each hook records which notices it told in which chat, with no notice text. No change to the wire, the tools, the commands or what goes to Google.
- **Cost.** No new turn: a chat in a turn gets its reminder in that turn instead of in a new turn after it, unless it does not read it then. Each hook runs once after every tool call in a chat of that app, for about the time it takes Node to start.
- **Codex.** The user trusts the plugin's hooks again after the update, as after every update of the Codex plugin. Until then the queued line works as before.
- **Known and not in this change.** Codex's background delivery can stop with no word; notices then wait until a Codex chat loads its tools, up to seven days. That wait is not about a busy chat. Its own issue carries it, after the fixes of the Codex mailroom.
