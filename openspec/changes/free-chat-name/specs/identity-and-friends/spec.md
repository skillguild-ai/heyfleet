## ADDED Requirements

### Requirement: A chat's name can be freed

Any chat of an app SHALL be able to free any held name of that app via `friends` `free` (`mailbox`: `<name>` or `<name>/<chat>`, default `/home`), except Orca `<bot>/home` while the bot exists. Freeing SHALL run locally (zero network traffic), atomically delete the `chats` row and stale Claude process metadata, preserve pending wake rows, friends, keys, config and records, log the free to `chats.log` after commit, stop new selections for that chat, and leave it temporary.

#### Scenario: Freeing self or another chat via friends free

- **WHEN** a chat in Claude Code, Codex, Antigravity, GitHub Copilot, or Orca calls `friends` with `action` `free` and `mailbox` `test-1` (defaulting to `test-1/home`) or `kq/review`, whether the mailbox is held by the calling chat or by another active, closed, or archived chat of the same app
- **THEN** that mailbox's `chats` row SHALL be deleted, the tool answer SHALL name the chat id that held it (with no chat title and no notice text), and the freed chat SHALL hold no identity and return to a normal temporary chat

#### Scenario: Unread notices and unfinished read jobs stay and re-route

- **WHEN** a held mailbox `kq/review` (or `kq/home`, or `<fallback>/home`) is freed while unread notices (including unread jobs) and unfinished read jobs of any age (including jobs read more than 7 days ago, outside `listOpenJobs()`'s 7-day inbox list window) are routed to it
- **THEN** freeing SHALL succeed immediately without deleting or altering `messages`, `sent`, `outbox`, `audit`, `announced`, `attempts`, `friends`, keys, `cards`, or `config.json`, dynamic routing SHALL immediately route those unread messages and unfinished read jobs to `<name>/home`, `<fallback>/home`, or leave them waiting until a chat takes the name (unread messages can expire while read jobs stay open until ended), and the answer SHALL report the release-time snapshot counts of waiting unread messages and all routed unfinished read jobs and where they now route

#### Scenario: Local cleanup stops new selections while preserving pending wake rows and in-flight work

- **WHEN** a held mailbox is freed in any of the five apps
- **THEN** the SQLite transaction that deletes the `chats` row SHALL delete stale Claude process metadata (`claude-code/chat/<id>`) and SHALL preserve pending wake and waiter rows (`codex-wake-chat:<id>`, `codex-wake-again:<id>`, `codex-active:<id>`, `copilot-wake-chat:<id>`, `copilot-wake-again:<id>`, `claude-code/waiter/<id>`), `claude-code/reopen/<local_id>`, `codex-untold:*`, `announced`, `attempts`, and Pub/Sub subscriptions; any new announcement, wake selection, hint, or reopen check reading `chats` after the commit SHALL skip the freed chat (with a live Claude waiter exiting on its next successful poll if still nameless and clearing its own row, and a trusted Codex prompt hook blocking any stale wake line while retiring only that matching started line and preserving any other unstarted line and its submission ID); Orca's Claude Code reopener SHALL re-check the chat's Home binding after its asynchronous idle check immediately before calling `open`, restoring the attempt and ending the pass without opening if the binding disappeared; if the same chat immediately takes another mailbox while a Codex or Copilot reminder still waits (including after a first Codex line started while nameless while a retry line still waits), neither waker SHALL queue or send a duplicate second line, and Codex stale-wake withdrawal SHALL still find any remaining unstarted line's submission ID; and already-dispatched or already-accepted in-flight work (such as an accepted Orca delivery marking read and queueing its genuine read receipt, an Orca reopener `open` call already started, or a Copilot line moving into a turn) SHALL NOT be recalled and no genuine read receipt SHALL be suppressed

#### Scenario: Already unheld mailbox is handled plainly

- **WHEN** `friends` `free` is called for a valid mailbox name that no chat holds
- **THEN** the call SHALL change nothing, write no line to `chats.log`, and answer plainly that no chat holds that mailbox

#### Scenario: Invalid mailbox argument refused

- **WHEN** `friends` `free` is called with a missing or malformed `mailbox` (not `<name>` or `<name>/<chat>` with each part matching `[a-z0-9-]{1,32}`)
- **THEN** the call SHALL be refused, change nothing, and write no line to `chats.log`

#### Scenario: Orca bot home is refused while named chats are allowed

- **WHEN** `friends` `free` is called in Orca for `<bot>/home` (or `<bot>`) while that Orca bot holds `orca-home:<bot>`, versus for an Orca bot's named chat `<bot>/<chat>` (`chat !== 'home'`) from any Orca chat
- **THEN** `<bot>/home` SHALL be refused with a plain explanation that an Orca bot's Home Chat holds `<bot>/home` while the bot exists and nothing SHALL change, while `<bot>/<chat>` SHALL be freed without requiring `callerOf()` or requiring the calling chat to belong to that bot

#### Scenario: Freed name reused immediately by an eligible chat with zero remote impact

- **WHEN** chat 1's name `kq/home` (or `kq/review` in Orca) is freed and a nameless chat eligible to take that name (including chat 1 itself, while Orca workers still cannot take names and another Orca bot's chat still cannot take `kq/review`) later calls `whoami` with that name
- **THEN** that eligible chat SHALL take the name immediately, and remote friends SHALL see zero key-pin mismatch, directory card change, friend change, or protocol change

#### Scenario: Freed chat calls whoami or inbox afterwards

- **WHEN** `kq/home` is freed from chat 1, appending `<ISO> kq/home freed from chat <chat 1>` to `chats.log` (mode `0600`) after the SQLite transaction commits, and chat 1 later calls `whoami` without a name or `inbox`
- **THEN** the answer SHALL say that chat 1 has no name and that `kq/home` was freed from this chat and when, SHALL NOT show any older move line from before the free, SHALL NOT offer a step to take a name, and if `chats.log` is unreadable or has no valid move or free line for chat 1 SHALL say only the standard nameless answer

## MODIFIED Requirements

### Requirement: A name that moves is said on both sides

When a chat takes with `whoami` a name and chat name that another chat of the same app on this computer holds (see "A chat's identity, set once with whoami"), the answer of that `whoami` SHALL say, besides what it says today: that the name was held by another chat, named by its id in the app, since when that chat held it, that the name now belongs to this chat, and that the other chat receives nothing under it any more. The chat that lost the name SHALL be told when it next asks: as long as it holds no name, each of its calls of `whoami` without a name and of `inbox` SHALL say, besides what it says today, that its name moved to another chat, named by its id in the app, and when. It SHALL NOT be told to take a name; "An answer fits the chat that asked" holds as it is. Nothing else SHALL change: the name SHALL still move to the chat that takes it last, with no guard and no question; no message SHALL be sent and no chat SHALL be woken for it. A chat SHALL be named in these answers only by what Heyfleet already holds: its id in the app and the times of the move. No title of a chat and nothing else of another chat SHALL go into a tool answer, and no plugin SHALL read another app's files for it. "Since when" SHALL be the time at which the other chat took the name, read from its row in the same transaction that moves the name. What a chat that lost its name is told SHALL come from the last move or free line for it in `chats.log` (see "A chat's name can be freed"), so a later free hides an older move; if none exists or the log cannot be read, its answers stay as today. Nothing new SHALL be kept for it. In Orca, an Orca bot's `<bot>/home` belongs to its Home Chat and does not move, so this SHALL hold for a named chat of an Orca bot that moves from one of the bot's own chats to another, each named by its Orca chat id; a worker holds no name and SHALL be told nothing of it.

#### Scenario: The name moves

- **WHEN** chat 1 of an app has held `kq/home` since 09:00, and chat 2 of the same app calls `whoami` with name `kq`
- **THEN** chat 2 SHALL hold `kq/home`, and its answer SHALL say that chat 1, by its id in the app, held `kq/home` since 09:00, that the name now belongs to chat 2, and that chat 1 receives nothing under it any more

#### Scenario: The chat that lost it asks

- **WHEN** chat 1 then calls `inbox`, or `whoami` without a name
- **THEN** the answer SHALL say that chat 1 has no name, and that `kq/home` moved to chat 2, by its id in the app, and when; it SHALL NOT tell chat 1 to take a name, and `inbox` SHALL mark nothing read

#### Scenario: Taken back on the user's word

- **WHEN** the user of chat 1 asks for the name back, and chat 1 calls `whoami` with `kq`
- **THEN** chat 1 SHALL hold `kq/home` again, its answer SHALL say that chat 2 held it and since when, and chat 2 SHALL be told as chat 1 was

#### Scenario: No question and no message

- **WHEN** a name moves from one chat to another
- **THEN** no question SHALL be asked, no message SHALL be sent, and no chat SHALL be woken for it

#### Scenario: A named chat of an Orca bot

- **WHEN** one chat of the Orca bot `kq` holds `kq/review`, and another chat of `kq` calls `whoami` with `kq` and chat name `review`
- **THEN** both chats SHALL be told as above, each naming the other by its Orca chat id

#### Scenario: No title in an answer

- **WHEN** chat 2 takes `kq/home` from chat 1, whose app shows chat 1 with the title "Release notes"
- **THEN** no answer SHALL contain "Release notes", and no plugin SHALL have read a file of the app for it

#### Scenario: No line in the log

- **WHEN** a chat that holds no name calls `inbox`, and `chats.log` cannot be read or has no valid move or free line for that chat
- **THEN** the answer SHALL say only what it says today

#### Scenario: A later free supersedes an earlier move in chats.log

- **WHEN** chat 1 lost `kq/home` to chat 2 by a move, later took `qa/home`, then had `qa/home` freed, and later calls `whoami` without a name or `inbox`
- **THEN** chat 1 SHALL hear that `qa/home` was freed from this chat and when, and SHALL NOT hear the earlier move of `kq/home` to chat 2
