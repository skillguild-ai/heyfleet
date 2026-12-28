## Context

Copilot's waker (`core/copilot-waker.js`) and Codex's waker (`plugins/codex/scripts/waker.js`) share one shape. For each chat that holds a name, a round takes the unread notices that have no attempt on the waker's channel yet, records one attempt for each, reserves them in `announced`, sets the chat's hold (`copilot-wake-chat:<chat>` or `codex-wake-chat:<chat>`, a JSON `{chat, at}`) and sends one fixed line. A successful `inbox` call of the chat clears the hold in its own transaction. A hold younger than 15 minutes stops every further wake of that chat. A notice with one attempt is never due again.

A reproduction at 0.6.0 (2026-12-28), driving each waker's `wakeDue` with an injected clock, a stand-in send that ends well and a chat that never calls `inbox`: notice A comes at minute 2 and is woken at minute 3; notice B comes at minute 5.

- Copilot: B is woken at minute 18; A is never woken again.
- Codex, the line's start seen by the prompt hook: B is woken at minute 19.
- Codex, no hook ran in the woken turn: B is not woken before minute 59, the end of the run; the hold stays "waiting" until the one-hour rule for a lost line.

## Goals / Non-Goals

**Goals:** a notice that came while its chat could not read reaches it soon after; no notice is announced again and again to a chat that does not read.

**Non-Goals:** finding out why the apps start a chat without the tools or the hooks (that is the apps'); a change for Antigravity, Claude Code or Orca; a change of the 20-second wait at Copilot's start.

## Decisions

1. **The read is the sign, for both apps (AI, 2026-12-28).** A wake counts as read when its chat calls `inbox`, which already clears the hold. Why: what matters is the read, and both apps already report it. Copilot's start record of a chat's tool server and Codex's prompt hook each say only that one part worked; the 2026-12-25 cases show a chat that had the app's turn but could still not read. Drawback: a chat that reads in another way (its user calls `inbox` in a later turn) is the same; a chat whose agent decides not to call `inbox` gets one more line. Else possible: release the hold when Copilot's 10-second check finds no tool server of the chat (does not cover the line that ran no turn, and does nothing for Codex); a longer wait at the start (the cases were at 25 and 100 seconds, and a "few minutes" later the tools were there, so no fixed wait is known to be enough).
2. **One repeat, after 5 minutes (AI, 2026-12-28; the repeat itself waits for the maintainer).** Why 5 minutes: a healthy wake is read within a minute (Copilot: the turn starts in about 3 s; Codex: a loaded idle chat starts the line in 6 to 9 s), and in the Copilot case of 2026-12-25 the tools were there "a few minutes" after the start. Why once: the third box of the report asks that no notice is announced again and again; two wakes are enough to get over a start, and a chat that misses both is not helped by a third. Drawback: after a start that takes longer than 5 minutes both wakes can be lost; a chat in a long turn in Copilot gets the second line moved into the same turn. Else possible: several repeats with a growing wait (more lines in a chat that does not read); a repeat only in the first minutes after a start (the dropped line came 100 s after the start, and the plugin cannot tell an app start from a chat that came back without its tools).
3. **The repeat is the hold's second stage (AI, 2026-12-28).** The hold row gets a stage: a first wake sets stage 1; a round finds a stage-1 hold that is 5 minutes old with an unread notice of fewer than two attempts, sends the second wake, records one more attempt for every unread notice that it counts, and sets stage 2, which holds for 15 minutes as today. A notice that is due for a first wake while a stage-1 hold runs waits for the second wake. So nothing new is kept but the stage. A hold that an older version wrote has no stage and counts as stage 2, so an update repeats nothing. An uncertain outcome marks its hold as stage 2 at once.
4. **Codex counts from the start of the line, else from the queueing or the opening (AI, 2026-12-28).** A line can wait behind a turn of the user's for long; the 5 minutes should not run then. When the prompt hook saw the line, the hold already holds that time. When no start was seen in 5 minutes after the line was queued or its chat was opened for it, whichever is later, the line counts as not read, and the second line is queued. Drawback: a turn of the user's that runs longer than 5 minutes without another prompt can get a second line queued behind it; when the first line then starts and reads, the prompt hook stops the second, which has nothing left to read. The opener may open the chat once for the second line, as for any line. The one-hour rule for a lost line stays for the second line.
5. **The second wake goes through the same checks (AI, 2026-12-28).** The Copilot `ready` question (the app runs and has for 20 s), the lease and the routing are asked again; a definite failure of the second wake releases nothing that the first claimed, logs its line, and keeps stage 2, so it is not tried a third time.

## Risks / Trade-offs

- [A chat that does not read gets two lines for one notice] → at most two, and never more for that notice.
- [A stored hold without a stage after the update] → read as stage 2: nothing is repeated that an older version woke.
- [Tests that wait on real time] → none: both wakers take `now` and a clock already; the tests drive them (the owner's rule of 2026-12-28).
