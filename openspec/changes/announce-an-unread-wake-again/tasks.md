## 1. Independent tests (red first)

- [x] 1.1 A separate test author writes tests from the report, this change and the public interface (`wakeDue`, `promptSeen`, `inboxRead`, `openWaiting`, the tool server's `inbox`, the prompt hook), with an injected clock and rounds driven one by one, never by real time:
  - the retry 5 minutes after a first wake that went out, and not before, in Copilot and in Codex (line start seen; no start seen, counted from the queueing or the opening, whichever is later)
  - a notice that came in the 5 minutes wakes the chat at once, and the two first wakes share one retry, due from the later one; a later wake that is not sent leaves the earlier retry as it was; the count is of all unread notices
  - the sequence A at 0, B at 2, their retry at 7, C at 21, C's retry at 26: A and B cause nothing after 7
  - the first wake's notices gone before 5 without a read (expired, routed to another chat, also to a second chat that then gets its own first wake): no retry
  - a report of Heyfleet itself as the only cause of a first wake: retried as a notice is
  - a read tied to the chat cancels the retry, also a partial read, and then a later notice wakes as after any read; a call with no ticket (the hooks did not run) does not cancel it; a Codex read while the line waits cancels the retry, and a later notice gets its own line in the next round
  - a read during the send or queue of the first wake (between its reservation and its end) cancels the retry, in both apps; the Codex prompt hook seeing the line start before the queue ends does not cancel it; both orders driven as explicit events
  - no retry after an uncertain first wake, a takeover before or during its send, a stop, or a crash before the retry is armed; a read between the send and the arming is not undone
  - the retry is used before it is sent: a takeover or a stop during the retry gives no third wake; Copilot's mailrooms hand it over and only one sends it
  - a retry that definitely fails: the notices first announced in it are released for the hint, the first wake's are not, the hold ends, nothing is tried a third time; also the Codex background log of that outcome
  - the line of a Codex retry: the one-hour rule for the opener when it never starts; both orders of the two lines with the prompt hook
  - no wait after a wake: a notice not yet announced gets its line or send in the next round after a first wake, a read, a retry, an uncertain or a failed wake, a lost line, and while an earlier Codex line waits, in order behind it
  - an uncertain retry: no further attempt and no hint of its own
  - the retry asks Copilot's `ready` and the lease again; a hold of an older version repeats nothing
- [x] 1.2 The test author brings the existing tests that pin the old promise (one announcement, a 15-minute hold after a first wake that went out) in line with this change, keeping every other check, and lists each one
- [x] 1.3 Run them before the code and read the expected failures

## 2. Implementation

- [x] 2.1 `core/copilot-waker.js` and `plugins/codex/scripts/waker.js`: the retry row and the retry; `npm run build`
- [x] 2.2 Update `docs/design.md`, `README.md`, `PRIVACY.md`, the plugin READMEs and the five skills

## 3. Checks

- [x] 3.1 Run `npm test` and `npm run spec:validate`
- [x] 3.2 Run deliberate breaks of the new code in a scratch copy and confirm each is caught by a test

## 4. Review and archive

- [ ] 4.1 Answer the review round
- [ ] 4.2 Live check with a test build in Codex and Copilot. In Codex, also: let a first line and its retry's line with the same count wait in one chat, let the first one start and the chat read, then let a new notice come before the retry's line starts, with the opener loading the chat once more behind another app. Check that the retry's line ends with "Again.", that the hook takes the first line's late start for the first line's (the new notice gets a line of its own behind the retry's line), and that the retry's line then starts its own turn. Repeat with the first line's hook missing, so that the one start seen is the retry's own. Record after a restart whether the tools and the hook are there, the order of the queue, which lines the hook stops, what stays visible with and without new mail, how many turns run, and what comes to the front after an opening. In Codex and in Copilot, while a turn runs and a message of the user waits in the chat's queue: in Codex, check that a new line goes behind the queued message and lines and does not stop the running turn, and that Codex starts them in order; in Copilot, that the line goes into the running turn and the user's message stays queued. Also see whether the app ever runs the prompt hook without the prompt's text: such a start counts as the waiting line's own, so a stale line's start without text would take the hold (fourth code review, 2026-12-28).
- [ ] 4.3 Archive this change as the last commit
