## 0. Before the first step

- [ ] 0.1 The maintainer has agreed to this page, points P1 to P13. The proposals O1 to O5 stay out of every step until the maintainer answers them.
- [ ] 0.2 Once `announce-an-unread-wake-again` and `copilot-starts-its-tools-again` have archived, rebase the Copilot delta and the MODIFIED requirements "A chat is told by a fixed hint, as the wake table says" and "One message at a time" onto main: keep their whole new text, and add only this change's sentences and scenarios. Run `npm run spec:validate`.
- Every step below is one issue: one developer; tests from another author, written from the issue and the public interface, run red first; one review round by a model of another company than the author's; a live check with a test build; and the published release put back, with its installed version checked. Live checks run one at a time on the test Mac, in throwaway test chats, on the cheapest model, in as few turns as each needs.
- Each step starts with its live check. What was seen goes into design.md, and into the delta where the delta says "not yet seen". A result against the rule of this change goes back to the maintainer before any code of that step.

## 1. GitHub Copilot: remove our older lines after the move

- [ ] 1.1 Live check: with a turn running in a test chat, queue one message as the user and two test lines; list the queue with `github session queue <chat> --json` and note the order; remove the older test line with `github session queue remove`, and see that the user's item stays; `send-now` a test line while the model writes with no tool, and see whether it waits for the next model request or for the end of the turn; then `github session stop`, and see whether the queue starts by itself.
- [ ] 1.2 A separate test author writes the tests: after a move that ended well, every other item whose text is word for word a fixed line of ours, of any count and any name, is removed by its id; the user's items stay; nothing is removed after a failed move, a stop or a lost lease; a removal that fails, times out or gives an answer that cannot be read ends the removals, changes nothing else and is not logged; an idle or unloaded chat removes nothing. Run them and read the red failures.
- [ ] 1.3 `core/copilot-waker.js`; `npm run build`.
- [ ] 1.4 Run `npm test`, `npm run spec:validate`, and deliberate breaks of the new code in a scratch copy.
- [ ] 1.5 Answer the review; live check with a test build (an older line of ours and an item of the user in one queue, then a new notice); put the published release back.

## 2. Antigravity: the live check

- [ ] 2.1 Live check: one plain sidecar send to a test chat while it writes a long answer with no tool. The user's setting "Queued Messages" is not switched for it.
- [ ] 2.2 Write what was seen into design.md and into "A reminder for a chat in a turn comes at its next step": a scenario for a model call, or a place where the line waits. A line that was lost, or that waited for the end of the turn, goes back to the maintainer. No code; if code turns out to be needed, it goes as the other steps do, with tests from another author and a review.
- [ ] 2.3 Answer the review of the text.

## 3. Orca: Orca's own way to steer a busy chat

- [ ] 3.1 Live check, with a throwaway test bot made and deleted in Orca's window: while its chat runs `sleep 60`, send it one handoff test mail and see whether it comes into that turn or after it; then send one `orca agent send <test chat> <text> --now` and see the same, and whether its text shows as the user's own message. Write the way chosen, and what was seen, into design.md and the delta. If only `orca agent send` comes in during the turn, bring its text as an argument (proposal, P12) to the maintainer before any code. If neither does, name the place in message-delivery and tell the maintainer.
- [ ] 3.2 A separate test author writes the tests: the chosen way for a chat in a turn; never `--interrupt`; the text from a file and under 10,240 bytes in UTF-8 in the worst case; read once Orca took it; a refusal, a result that cannot be read and a stop as today; an idle chat as today. Run them red.
- [ ] 3.3 `plugins/orca/lib/deliver.js` and `plugins/orca/lib/waker.js`; `npm run build`.
- [ ] 3.4 Run `npm test`, `npm run spec:validate`, and deliberate breaks in a scratch copy.
- [ ] 3.5 Answer the review; live check with a test build in a test bot chat in a turn; put the published release back.

## 4. Codex: a hook after each tool call

- [ ] 4.1 Live checks: a throwaway test plugin whose `PostToolUse` hook returns a fixed `additionalContext`, one turn with one tool, and whether the model quotes the text in that turn; a turn that runs `sleep 60` with one test line queued, stopped in the app and watched for 2 minutes for whether the line starts, and what the app's window offers for it; a follow-up typed as the user and a test line queued in one chat, and their order. Trusting the test plugin's hooks is the maintainer's own click in the Codex app. Remove the test plugin when the checks end.
- [ ] 4.2 A separate test author writes the tests, with no real time: the hook tells a notice that waits behind a queued line that has not started; it tells each notice once in a chat; it tells nothing that a hint or a started line of ours told; a new notice in a turn that our line started is told; nothing in a chat with no name, outside the app or inside Orca; a busy store adds nothing within the time limit; the tool call and its result are never changed; the queued line after the turn is stopped when everything was read, and starts when a notice is still unread. Run them red.
- [ ] 4.3 `plugins/codex/hooks/hooks.json` and a new script in `plugins/codex/scripts/`; `npm run build`.
- [ ] 4.4 Run `npm test`, `npm run spec:validate`, and deliberate breaks in a scratch copy.
- [ ] 4.5 Answer the review; live check with a test build, after the maintainer has trusted the hooks again in the Codex app; put the published release back, and the maintainer trusts the hooks of that release again.

## 5. Claude Code: a hook after each tool call

- [ ] 5.1 Live checks: in a test chat whose waiter waits, start a turn that runs `sleep 60` and send it one test notice meanwhile, and see whether the wake comes into that turn, right after it, or not at all; a throwaway test plugin whose `PostToolUse` hook returns a fixed `additionalContext`, one turn with one tool; and whether Stop runs after the stop button. Remove the test plugin when the checks end.
- [ ] 5.2 Choose (a) or (b) of design decision 8 by what was seen, and write it into design.md and the delta.
- [ ] 5.3 A separate test author writes the tests, with no real time: the hook claims and tells a notice once; the waiter and the prompt hook do not tell it again; nothing in a chat with no name, in the command line or inside Orca; a busy store adds nothing; the tool call is never changed; with (b), the waiter claims nothing while a mark of the chat's live process stands, and a mark of a process that ended counts for nothing. Run them red.
- [ ] 5.4 `plugins/claude-code/hooks/hooks.json`, a new script in `plugins/claude-code/scripts/`, and `waiter.js` and `prompt.js` for (b); `npm run build`.
- [ ] 5.5 Run `npm test`, `npm run spec:validate`, and deliberate breaks in a scratch copy.
- [ ] 5.6 Answer the review; live check with a test build; put the published release back.

## 6. Texts, documents and the archive

- [ ] 6.1 A separate test author writes the tests of the `send` texts. Then change `core/tools.js`, the table in the five skills, `README.md`, the plugin READMEs, `docs/design.md` (the wake table, the `send` texts and what they say of a chat in a turn, "A chat in a turn") and `PRIVACY.md` if a hook keeps a new kind of record; each only for an app whose check was seen.
- [ ] 6.2 Run `npm test` and `npm run spec:validate`.
- [ ] 6.3 Answer the review, then archive this change as the last commit.
