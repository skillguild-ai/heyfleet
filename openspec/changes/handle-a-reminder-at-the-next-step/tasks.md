## 0. Before the first step

- [x] 0.1 The maintainer agreed on 2026-12-28 to the four points of proposal.md as the whole change, with its one sentence on rare cases. Nothing else is built.
- [ ] 0.2 Once `copilot-starts-its-tools-again` and `announce-an-unread-wake-again` have both archived, rebase this folder on main. `announce-an-unread-wake-again` builds the reminder at once, the shared retry and the one line that waits. Check its merged behaviour, in its code (`core/copilot-waker.js`, `plugins/codex/scripts/waker.js`) and tests as well as its text, for both parts of point 3 in Copilot and Codex: the shared retry due 5 minutes after the earliest first reminder that still owes one, never moved later by a new notice; and at most one line of ours waiting in a chat's queue, in Copilot by reading the app's answer to the move and counting a line as waiting from its send until the check of the queue shows that our line is not in it, as in an idle chat where the send started a turn at once, or the move is confirmed, the chat reads its inbox, or the shared retry is due, with no new record beyond the rows of a wake. A part that is missing goes back to the maintainer before any step goes on. Meet the main requirements that `announce-an-unread-wake-again` changes: in message-delivery "Every notice wakes its chat", "A chat is told by a fixed hint, as the wake table says", "One message at a time" and "What it costs is small and said"; in harness-plugins "Codex plugin in the Codex app", "A Codex chat that is not loaded is woken too", "Copilot's mailroom in the Orca plugin", "A clock that was set back does not hold wakes for long", "Copilot plugin in the desktop app only" and "A wake that nobody read is retried once". Rebase this change's MODIFIED "Codex plugin in the Codex app" and "Setup and doctor" on the merged text, keeping only this change's sentences, and ask before anything beyond the four points is written. Then run `npm run spec:validate`, and get one review round by a model of another company. This pull request, the change folder, merges only after 0.2.
- Each step that changes code is one issue: one developer; tests from another author, written from the issue and the public interface, run red first; one review round by a model of another company than the author's; a live check with a test build; and the published release put back, with its installed version checked. Live checks run one at a time on the test Mac, in throwaway test chats, on the cheapest model, in as few turns as each needs. What a live check sees goes into the delta where it says "not yet seen". A result against the four points goes back to the maintainer before any code of that step.

## 3. Antigravity: the live check

- [ ] 3.1 Live check in a test chat on the user's own setting, without switching it: a notice during a model call with no tool, and a notice during the tool call that runs, with no tool after it.
- [ ] 3.2 Write what was seen into the delta, in place of "not yet seen". No code, unless the check shows that a reminder waits behind a turn that had a next step; that goes back to the maintainer first.

## 5. Orca: Orca's own way to steer a busy chat

- [ ] 5.1 Live check with fixed probe text in a throwaway test bot, in its Home Chat and in a named chat, each in a busy turn: Orca mail, and `orca agent send --now`. See which comes in at the next step, how its text shows, and what its answer proves. Name the way that was seen in the delta; if only `orca agent send` comes in, that goes back to the maintainer first, because it takes its text only on its command line.
- [ ] 5.2 A separate test author writes the tests from the delta: a notice for a chat in a turn goes by the chosen way; an idle chat gets Orca mail as today; the text starts with Heyfleet's first line, comes from a file, and stays under 10,240 bytes in UTF-8; the notices of one chat go one at a time, in order. Run them red.
- [ ] 5.3 `plugins/orca/lib/deliver.js` and `waker.js`; `npm run build`.
- [ ] 5.4 Run `npm test`, `npm run spec:validate`, and deliberate breaks in a scratch copy.
- [ ] 5.5 Answer the review; live check with a test build in a test bot chat in a turn; put the published release back.

## 7. Codex: a hook after each tool call

- [ ] 7.1 Live check with a throwaway spike plugin in a test chat: the hook's `additionalContext` reaches the model in the running turn; a notice that comes during the tool call that runs. Remove the spike plugin when the check ends.
- [ ] 7.2 A separate test author writes the tests from the delta: the hook shows the fixed hint once after a tool call for an unread notice that no reminder showed, also when its line waits; nothing at the next tool call before the retry is due; the retry shown once when it came due; nothing after the read; the retry counts from the hook's hint; a line that starts with nothing left to show is stopped before the model runs; nothing in a chat with no name, inside Orca or in the standalone command line; a busy store adds nothing within the time limit; the tool call and its result are never changed; no notice text; `doctor --harness codex` reports `trusted (3 hooks)` when all three hooks are on and trusted, and fails when the `PostToolUse` hook is missing, off or not trusted. Run them red.
- [ ] 7.3 `plugins/codex/hooks/hooks.json` with the new hook and its script, the prompt hook and the waker; the hook count and check of `doctor` in `core/setup.js`, with its tests (`test/core/codex-trust.test.js`, `test/agent-setup.test.js`); `npm run build`.
- [ ] 7.4 Run `npm test`, `npm run spec:validate`, and deliberate breaks in a scratch copy.
- [ ] 7.5 Answer the review; live check with a test build in a test chat in a turn, after trusting the hooks again in the Codex app; put the published release back.

## 9. Claude Code: a hook after each tool call

- [ ] 9.1 Live check with a throwaway spike plugin in a test chat: the hook's `additionalContext` reaches the model in the running turn; what the wake of a waiter from an earlier Stop does in a turn that the user started. If that wake waits behind the turn, that goes back to the maintainer before code. Remove the spike plugin when the check ends.
- [ ] 9.2 A separate test author writes the tests from the delta: the hook claims and tells a notice once after a tool call; a notice that the waiter or the prompt hook claimed first is not told again; the waiter armed at Stop does not wake the chat for a notice the hook told; nothing in a chat with no name, in the command line or inside Orca; a busy store adds nothing; the tool call is never changed. Run them red.
- [ ] 9.3 `plugins/claude-code/hooks/hooks.json` with the new hook and its script; `npm run build`.
- [ ] 9.4 Run `npm test`, `npm run spec:validate`, and deliberate breaks in a scratch copy.
- [ ] 9.5 Answer the review; live check with a test build in a test chat in a turn; put the published release back.

## 10. Texts, documents and the archive

- [ ] 10.1 The answer of `send` for Codex, and for Claude Code and Orca once each was seen live (both say today that the chat is woken after its running turn), the table in the five skills, the READMEs and `docs/design.md` say for each app what Heyfleet tries for a chat in a turn, only as far as it was seen, and the one sentence on rare cases.
- [ ] 10.2 Run `npm test` and `npm run spec:validate`; one review round; archive the change as the last commit.
