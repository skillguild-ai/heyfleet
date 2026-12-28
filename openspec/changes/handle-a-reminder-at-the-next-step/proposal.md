## Why

Heyfleet tells a chat of a new notice with a short reminder line. When that chat is in a turn, each app does something else today:

- GitHub Copilot moves our line into the running turn (seen 2026-12-22).
- Antigravity's line came in as a step of the running turn, in the one case tried, while the chat waited on a tool (seen 2026-12-19).
- Codex starts our queued line only once the whole turn has ended (seen 2026-12-22).
- Orca's mail to a busy chat waits for its next turn, as Orca's texts said when the Orca plugin was built (not tested).
- Claude Code wakes a chat by a waiter that is armed when a turn ends, so a chat in a turn hears of the notice after that turn at the latest.

So the same notice reaches a busy chat at once in one app and only after a long turn in another. The maintainer asked for one behaviour in all five apps, and on 2026-12-28 agreed to the four points below as the whole change. Nothing else is built.

## What Changes

The four points (maintainer, 2026-12-28):

1. **At the next step, in all five apps.** In Claude Code, Codex, Orca, Antigravity and GitHub Copilot, a reminder for a chat in a turn comes in at its next step and does not stop the turn. An idle chat is reminded at once.
2. **At once, once more, at most twice.** A new message gets its reminder at once. If it is still unread after 5 minutes, it gets one more, in GitHub Copilot and Codex, where that retry exists today; Claude Code, Antigravity and Orca keep none (the scope: AI, as it reads this point). Each message gets at most two reminders, and none after it is read.
3. **No string of reminders.** At most one line of ours waits in a chat's queue at a time, and it counts for every unread message, because the turn that it starts reads the whole inbox. The 5-minute retry is shared per chat: it is due 5 minutes after the earliest first reminder among the chat's unread messages that still owe one, a new message never moves it later, and when it comes it counts as the second reminder of every unread message whose first came before it.
4. **No new order.** Heyfleet does not reorder messages: `inbox` gives them as today. In Copilot, the move of our line into the running turn stays as it is today.

In a rare case a reminder can come late, but the message is not lost: it stays in the inbox, and the next reminder counts it. In GitHub Copilot, when the queue or the answer of the move cannot be read, a new notice's reminder can wait for that line or for the retry.

How each point is built (AI, inside the four points):

- Codex gets a `PostToolUse` hook that adds the fixed hint to the running turn after a tool call, when a reminder is due. What it shows counts as shown, so the queued line that starts later with nothing left to show is stopped before the model runs. It keeps what it showed in the rows that exist for a wake and its retry.
- Claude Code gets a `PostToolUse` hook that claims and tells a notice as the waiter and the prompt hook do, sharing their claim, so each notice is told once.
- Orca delivers a notice for a busy bot chat by Orca's own way to steer it, chosen by a live check: mail that steers, or `orca agent send --now`, never `--interrupt`, and never in a form that Orca shows as the user's own message.
- While a line of ours waits, a new message is covered by that line, and in a running Codex turn told at the next step by the hook; no second line is queued. That is how "at once" meets a line that already waits.
- The Codex prompt hook also stops a line of ours when the hook already showed every unread message of that chat and no retry is due, and `doctor` counts three Codex hooks.
- In Copilot, Heyfleet reads the app's answer to the move of our line into the running turn. A line of ours counts as waiting from its send until the check of the queue shows that our line is not in it, as in an idle chat where the send started a turn at once, or the move is confirmed, the chat reads its inbox, or the shared retry is due; while it waits, no new line is sent. The move itself stays as today, and nothing is kept beyond the rows of a wake. `announce-an-unread-wake-again` builds this.
- Antigravity stays as it is, and gets a live check of the cases not yet seen.
- The retry is due at the earliest first reminder that still owes one plus 5 minutes, so it never comes later than 5 minutes after a message's first reminder. For example, first reminders at minutes 0, 4, 8 and 12 with no read give retries at minutes 5 and 13.
- Each app's step starts with a live check of what was not seen yet, in throwaway test chats; the spec says "not yet seen" until then.

## Dropped (maintainer, 2026-12-28)

The special handling of rare cases, and the records kept only for them:

- a second try one minute after a send that definitely failed;
- one more reminder after a send whose outcome is uncertain;
- Orca's retry each minute of a refused mail, with newer mails waiting behind it;
- a second send of an Orca job after a mail with no receipt;
- in Codex and Claude Code, any handling of a line or a hook's answer that was not recorded or not seen;
- the Claude Code hint at the next session start;
- the Copilot removal of our older lines, and the proofs it needed, beyond today's move;
- a retry of its own for each message;
- a second try of a failed Codex opening.

In these cases the message is not lost: it stays in the inbox, and the next reminder counts it. Also left out: stopping the running turn, a switch in `send`, and a time limit for the Codex opener.

## Impact

- **Builds on `announce-an-unread-wake-again`, which merges first.** That change builds the reminder at once, the shared retry at the earliest due time and the one line that waits, in Copilot and Codex. This change adds the reminder in a running turn. Task 0.2 runs after both that change and `copilot-starts-its-tools-again` have archived, checks that the merged code and text have both parts of point 3, and brings back to the maintainer any part that is missing, before any step goes on.
- **Code.** A new hook in `plugins/codex/hooks/hooks.json` with its script, the Codex prompt hook and waker, and the hook count of `doctor` in `core/setup.js`; a new hook in `plugins/claude-code/hooks/hooks.json` with its script; `plugins/orca/lib/deliver.js` and `waker.js`; the copies that `npm run build` writes.
- **Documents.** The answer of `send` for Codex, Claude Code and Orca, each once seen live, the table in the five skills, the READMEs and `docs/design.md`.
- **Records.** No new record. The Codex hook writes into the rows that the plugin keeps for a wake and its retry, with ids and times only.
