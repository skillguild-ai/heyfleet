## Current state (verified in source, 2026-12-31)

- **Single local binding:** `store.db` table `chats(chat_id TEXT PRIMARY KEY, bot TEXT NOT NULL, name TEXT NOT NULL, set_at INTEGER, UNIQUE (bot, name))` (`core/store.js`, `core/chats.js`) is the sole mapping from harness chat ids to `(bot, name)`. Chat names and chat ids are strictly local and never appear in `friends`, directory cards, Pub/Sub subscriptions, or remote address books.
- **Orca Home Chat binding:** Each existing Orca bot holds `<bot>/home` under the synthetic key `orca-home:<bot>` (`plugins/orca/lib/bots.js`), maintained every second by `syncHomes` and on Home Chat tool calls by `callerOf()` (`ensureHome`). Named Orca chats (`<bot>/<chat>`, `chat !== 'home'`) store real Orca chat UUIDs. Orca workers cannot take names, and an Orca chat can only take a named chat of its own bot (`plugins/orca/bin/server.js`).
- **Dynamic routing and open jobs:** `messages` and `sent` store logical names (`to_bot`, `to_chat`, `tell_bot`, `tell_chat`) without `chat_id`. `ROUTE_SQL` (`core/chats.js`) recomputes the target chat on every announcement, read, `listOpenJobs`, `endJob`, and `listMailboxes` call. `listOpenJobs()` (`core/notices.js`) caps the inbox summary list to jobs read in the last 7 days from eligible friends, whereas read jobs have no end deadline (`message-delivery/spec.md`, `endJob` in `core/tools.js`): a read job older than 7 days remains open and can still be ended by whichever chat `ROUTE_SQL` picks after release.
- **`chats.log`:** `core/chats.js` logs moves as `<ISO> <bot>/<name> moved from chat <from> to chat <to>` (mode `0600`, appended best-effort after commit). `lastMoveAway(text, chat)` scans backwards for `moved from chat <chat>` and feeds `lostLine(chat)` in `whoami` (no args) and `inbox` (`core/tools.js`).
- **Per-chat `state` keys:** Audited across every `setState(` call in `core/` and `plugins/`:
  - Stale Claude process metadata safe to clear on release: `claude-code/chat/<id>` (re-recorded by `recordProcess` on the next prompt/Stop if the chat ever takes a name again).
  - Active/pending wake, waiter, and diagnostic keys that **must be preserved** on release:
    - `codex-wake-chat:<id>` and `codex-wake-again:<id>`: holds pending queued wake lines and submission IDs (`queueId` used by `codex-withdraws-read-wake`). Preserving it prevents Codex from queueing a duplicate second line if the same chat immediately takes another mailbox while a line still waits, and lets sweep withdraw a stale wake when freeing leaves zero unread. Note that `plugins/codex/scripts/hint.js` currently calls `clearWake` on the nameless prompt path, which deletes the whole row and would wipe a still-waiting second retry line and its `queueId` if the first line starts while nameless; updating `hint.js` (via a helper in `plugins/codex/scripts/waker.js`) to retire only the matching started line fixes that two-line gap.
    - `copilot-wake-chat:<id>` and `copilot-wake-again:<id>`: holds pending Copilot wake lines. Preserving it (with `core/copilot-waker.js` retaining a waiting `waits: true` line through its 5-minute waiting window) prevents Copilot from sending a duplicate second line if the same chat immediately takes another mailbox while a line still waits.
    - `codex-active:<id>`: last prompt/inbox activity timestamp for opener busy checks (never wakes a nameless chat).
    - `claude-code/waiter/<id>`: active Stop waiter record; leaving it intact prevents a second waiter from arming alongside a live waiter during immediate reuse, while a live waiter exits on its next successful poll if still nameless and clears its own record in `finally` (`plugins/claude-code/lib/plugin.js`).
    - `claude-code/reopen/<local_id>` (1-hour reopen rate limit) and `codex-untold:<message>:<chat_id>` (7-day stderr backlog; `tellUntold` already falls back to `'a name it no longer holds'`). Note that `plugins/orca/lib/reopen.js` (`lastChecks`) currently checks `chats` before `await idleMs()`, so freeing during `idleMs()` would still call `open()`; adding a final synchronous Home binding check right after `await idleMs()` (and the `STALE_MS` check) closes that gap.
- **Hook and panel layout:** Hook registrations (`hooks.json` / plugin hook definitions) auto-approve and attach `chat_ticket` only to `whoami`, `send`, and `inbox` across Claude Code, Codex, Antigravity, and GitHub Copilot; `friends` is never auto-approved and needs no `chat_ticket`. Codex ties hook trust to the whole installed plugin directory, so updating `core/`, `scripts/hint.js`, `scripts/waker.js`, or `SKILL.md` in the Codex plugin requires re-trusting the 3 existing hooks once in Codex **Settings > Hooks** (`plugins/codex/README.md`, `docs/design.md`). Panels exist across all five apps via three UIs: `core/panel.js` (Codex, GitHub Copilot, Antigravity), `plugins/claude-code/hooks/mod.js` (Claude Code desktop), and `plugins/orca/src/panel.tsx` + `plugins/orca/lib/panel.js` (Orca).

## How it works

### 1. Atomic core operation (`core/chats.js`)

Add `freeChat(store, { bot, name = HOME, expectedChat = null, rejectHomeKey = false, now = Date.now(), log = () => {} })`:

1. Validate `isName(bot)` and `isName(name)`.
2. Inside one `inTransaction(store, ...)` (`BEGIN IMMEDIATE`):
   - Query `SELECT chat_id, set_at FROM chats WHERE bot = ? AND name = ?`.
   - If missing -> return `{ status: 'not-held', chat: null, since: null }`.
   - If `rejectHomeKey` is true and `row.chat_id.startsWith('orca-home:')` -> return `{ status: 'home-chat', chat: row.chat_id, since: Number(row.set_at) }` without modifying anything.
   - If `expectedChat !== null` and `row.chat_id !== expectedChat` -> return `{ status: 'changed', chat: row.chat_id, since: Number(row.set_at) }` without modifying anything.
   - Delete the `chats` row (`DELETE FROM chats WHERE chat_id = ?`) and the stale Claude process metadata key `claude-code/chat/<id>` (`DELETE FROM state WHERE key = ?`).
   - Preserve `codex-wake-chat:<id>`, `codex-wake-again:<id>`, `codex-active:<id>`, `copilot-wake-chat:<id>`, `copilot-wake-again:<id>`, `claude-code/waiter/<id>`, `claude-code/reopen/<local_id>`, `codex-untold:*`, `friends`, keys, `cards`, `messages`, `sent`, `outbox`, `audit`, `announced`, `attempts`, `tickets`, and `config.json` untouched.
   - Return `{ status: 'freed', chat: row.chat_id, since: Number(row.set_at), logLine: ... }`.
3. Only **after** the outermost SQLite transaction commits (when `status === 'freed'`), append one line to `chats.log` (mode `0600` via `chatsLog(dir)`, best-effort with errors swallowed like `setChat`):
   ```text
   <ISO> <bot>/<name> freed from chat <chat_id>
   ```
   When `freeChat` runs standalone (not nested inside an outer transaction), `freeChat` calls `log(logLine)` after its own transaction commits; when called inside `freeMailbox`'s outer transaction, `freeMailbox` invokes `log(logLine)` only after the outer transaction commits.

### 2. `chats.log` loss tracking (`core/chats.js`, `core/tools.js`)

Add `lastChatLoss(text, chat)` scanning `chats.log` backwards for the latest well-formed line matching either:
- `<ISO> <bot>/<name> moved from chat <chat> to chat <to>` -> `{ kind: 'moved', at, bot, name, to }`
- `<ISO> <bot>/<name> freed from chat <chat>` -> `{ kind: 'freed', at, bot, name }`

Both require the exact ISO-8601 UTC millisecond timestamp (`new Date(at).toISOString() === match[1]`), valid `[a-z0-9-]{1,32}` names, valid `CHAT_ID` (`[A-Za-z0-9._:@-]{1,200}`), and strip trailing `\r`. Malformed lines are skipped.

- `lastMoveAway(text, chat)` stays exported for compatibility and returns `{ at, bot, name, to }` only when `lastChatLoss(text, chat)?.kind === 'moved'`, else `null` — preventing any caller from resurfacing an older move after a later free.
- `lostLine(chat)` in `core/tools.js` calls `lastChatLoss`:
  - `kind === 'moved'` -> `"<bot>/<name> moved from this chat to chat <to> at <localTime(at)>."` (unchanged)
  - `kind === 'freed'` -> `"<bot>/<name> was freed from this chat at <localTime(at)>."` (no step to take a name, no other chat's id or title)
  - `null` (no valid move or free line for `chat`) or unreadable `chats.log` -> `null` (standard nameless answer unchanged).

### 3. Snapshot counts for unread notices, all unfinished read jobs, and new routing (`core/notices.js`, `core/tools.js`)

Add `countOpenJobs(store, { chat, fallback })` in `core/notices.js` to count **all** unfinished read jobs currently routed to `chat`, independently of `listOpenJobs()`'s 7-day inbox list window and matching `endJob`'s exact eligibility (`core/tools.js`):
- `m.kind = 'notice' AND m.wake = 2 AND m.state = 'read' AND m.ended IS NULL AND m.removed IS NULL AND NOT (m.read_at IS NULL AND m.start IS NULL)` (the `countsAsJob` rule) `AND ROUTE_SQL` (with `COALESCE(m.to_chat, '') <> ''`, matching `FOR_CHAT`) `= :chat` (no 7-day `read_at` cutoff; unread jobs stay in `listUnread` and are not double-counted).

In `freeMailbox(mailbox, expectedChat = null)` inside one `inTransaction(store, ...)` (so the counts, deletion, and new routing form one consistent snapshot at release time):

1. Parse `mailbox`: accept `<name>` (defaults to `<name>/home`) or `<name>/<chat>` where every part matches `[a-z0-9-]{1,32}`; otherwise return `{ status: 'refused', text: 'give the mailbox as name or name/chat' }`.
2. Resolve `resolvedFallback = currentFallback(fallback)` and `now = clock()`.
3. Look up the current row in `chats` (`SELECT chat_id FROM chats WHERE bot = ? AND name = ?`):
   - Before deleting the row, if a row exists and is eligible to be freed (not `home-chat` and matches `expectedChat` if set), take the release-time snapshot:
     - `unread = listUnread(store, { chat: row.chat_id, fallback: resolvedFallback, now }).length` (includes unread notices, unread jobs, unread job ends, and unread reports)
     - `openJobs = countOpenJobs(store, { chat: row.chat_id, fallback: resolvedFallback })` (all routed unfinished read jobs of any age)
4. Call `freeChat(store, { bot, name, expectedChat, rejectHomeKey: harness === 'orca', now, log: () => {} })` (deferring the `chats.log` write until after the outer transaction commits):
   - `not-held` -> `{ status: 'not-held', text: 'Nothing was freed: no chat holds <bot>/<name>.' }` (non-error status so stale clicks and idempotent calls stay plain).
   - `home-chat` -> `{ status: 'refused', text: "refused: in Orca, <bot>/home belongs to the bot's Home Chat while the bot exists and cannot be freed" }`.
   - `changed` -> `{ status: 'refused', text: 'nothing was changed: another chat now holds <bot>/<name>; the panel now shows who holds it' }`.
5. When `status === 'freed'`, compute the post-free routing target inside the same transaction:
   - `next = routeChat(store, { bot, chat: name === HOME ? '' : name, fallback: resolvedFallback })`
   - Mathematical property of `ROUTE_SQL`: every notice and unfinished read job routed to `(bot, name)` before freeing falls through to the exact same post-free tier (`named` -> `home` -> `fallback` -> `null`), so `next` accurately describes the new destination of all `unread` messages and `openJobs`:
     - `next.via === 'home'` -> `${bot}/${HOME}`
     - `next.via === 'fallback'` -> `${resolvedFallback}/${HOME}`
     - `next.via === null` -> no chat holds a destination now: unread messages wait until a chat takes the name or fallback or until they expire, while unfinished read jobs stay open until a chat takes the name or fallback and ends them.
6. Format plain-language answer (no chat title, no notice body):
   - Zero unread and zero open jobs: `Freed <bot>/<name> from chat <chat_id>.`
   - With waiting unread messages and/or open jobs: include exact counts and destination, keeping unread expiry distinct from open-job persistence:
     - When `next.via !== null`: e.g. `Freed kq/review from chat <id>. 2 unread messages and 1 open job were waiting; they now route to kq/home.`
     - When `next.via === null`:
       - Unread only: `...; no chat holds a destination now, so they wait until a chat takes the name or they expire.`
       - Open jobs only: `...; no chat holds a destination now, so they stay open until a chat takes the name and ends them.`
       - Both: `...; no chat holds a destination now, so unread messages wait until a chat takes the name or they expire, and open jobs stay open until a chat takes the name and ends them.`
7. After the outer `inTransaction` commits, append `logLine` to `chats.log` (best-effort). Like `friends` `remove` and `friends` `mailboxes`, `free` is purely local and does not block on `configProblem()` (if `config.json` is unreadable, `readFallback` safely defaults to `'main'`).

### 4. MCP tool (`friends` `free`) and Orca tool server

- **`core/tool-server.js` (`TOOL_DEFINITIONS`):** Add `'free'` to `friends.inputSchema.properties.action.enum` and add `mailbox: { type: 'string', description: 'for free: the mailbox to free, name or name/chat (default home)' }`. Update the `friends` tool description plainly without instructing the agent to call it unprompted.
- **`core/tools.js` (`friends`):** Handle `action === 'free'` by calling `freeMailbox(mailbox)` (with `expectedChat = null`, so the user can ask the agent by mailbox name).
- **`plugins/orca/bin/server.js`:** Skip `callerOf()` for `friends` when `args.action === 'free'`, matching `args.action === 'mailboxes'`. Any Orca chat can free any Orca bot's named chat (`<bot>/<chat>`, `chat !== 'home'`), matching `friends` `mailboxes` and Orca's sidebar panel, without invoking `orca` CLI or triggering `ensureHome()`. Freeing `<bot>/home` (`orca-home:<bot>`) is still refused inside `freeMailbox`.
- **Unchanged hook registrations (Codex rollout note):** All five plugins keep their existing hook registrations unchanged (`hooks.json` untouched; zero new hooks; Codex remains at its 3 registered hooks, while `plugins/codex/scripts/hint.js` receives the targeted nameless single-line retirement fix described in Section 6). Because Codex ties hook trust to the whole installed plugin directory, updating the Codex plugin (`core/` copies via `npm run build`, `scripts/hint.js`, `scripts/waker.js`, `SKILL.md`, `README.md`) still marks those 3 existing hooks as modified and requires re-trusting them once in **Settings > Hooks** in the Codex app.

### 5. Panel `Free` button across all five apps (3 panel UIs)

- **`core/panel.js` (`PANEL_TOOL_DEFINITIONS`) & `core/tools.js` (`panelChange`):**
  - Add `'free'` to `panel_change.inputSchema.properties.action.enum`, update `mailbox` description to cover `open` and `free`, and add `chat: { type: 'string', description: 'for free: the id of the chat shown holding the mailbox' }`.
  - In `panelChange`, handle `action === 'free'` by requiring a non-empty `chat` string (refusing if missing/empty, matching `jobs`'s `code` check) and calling `freeMailbox(mailbox, chat)`. Return `{ status, text, structuredContent: { result, state } }` with the refreshed panel state.
- **Shared MCP App panel (`core/panel.js` — Codex, GitHub Copilot, Antigravity):**
  - Render each mailbox `<li>` as a flex row (`.mb-row`) containing the existing open-chat `<button class="mb">` (when `m.press` is true) or `<div class="mb">` (when `m.press` is false, e.g. Antigravity) on the left, and — when `m.chat !== null && !m.homeChat` — a sibling `<button type="button" class="quiet danger">Free</button>` on the right (never nested inside `<button class="mb">`).
  - Clicking `Free` calls `change({ action: 'free', mailbox: name, chat: m.chat })`, refreshing the mailbox list and displaying the result text in `#status` (same busy guard and footer status line as `Remove`).
- **Claude Code right-hand pane (`plugins/claude-code/hooks/mod.js`):**
  - For each held mailbox (`m.chat !== null && m.chat !== undefined && m.homeChat !== true`), wrap the row label (or `Link`) and `Button({ key: \`free:${name}:${m.chat}\`, label: 'Free', onPress: change({ action: 'free', mailbox: name, chat: m.chat }) })` inside `spread([...])` (matching `Remove` on friend rows). Unheld rows get no button.
  - Clicking `Free` runs `changePanel`, refreshing `panel.state` and writing the result text to `panel.note`.
  - **Text-only MCP error copy refresh:** When Claude Code supplies its model-copy response for an MCP error (`isError: true`, such as a stale-holder `refused` answer where `structuredContent` is stripped), `structured(result, 'panel_change')` returns `null`. `changePanel` MUST then set `panel.refreshWanted = true` (triggering `refreshPanel($)` in `finally` while keeping `panel.note = said`) so the stale holder is immediately replaced with current panel state rather than remaining painted until a later poll.
- **Orca native sidebar panel (`plugins/orca/lib/panel.js` + `plugins/orca/src/panel.tsx`):**
  - In `plugins/orca/lib/panel.js`, extend `panelChange` with `action === 'free'`, routing `{ mailbox, chat }` through the holder-checked panel path (`opened.tools.panel_change` or a shared `freeMailbox(mailbox, chat)` helper on `opened.tools` with `harness === 'orca'`, **not** `opened.tools.friends` which omits the `chat` holder check), enforcing both the `orca-home:` refusal and the shown-`chat` check, then returning `{ status, text, state }` via `stateOf`.
  - In `plugins/orca/src/panel.tsx`, add `| { action: 'free'; mailbox: string; chat: string }` to `Change`. In `MailboxRow`, when `!box.homeChat && typeof box.chat === 'string' && box.chat !== ''`, render a quiet `<Button variant="ghost" size="sm" disabled={read(busy)} onPress={() => change({ action: 'free', mailbox: `${box.bot}/${box.name}`, chat: box.chat })}>Free</Button>` beside `Open chat` (or alone when `box.press !== true`). Never render `Free` when `box.homeChat` is true or `box.chat` is null. Clicking `Free` refreshes state and shows `answer.text` in the footer `note`.

### 6. Preserving pending wake rows and handling in-flight work across all five harnesses

Verified directly in source on 2026-12-31:

| Harness | New selection after commit | Pending wake rows & immediate reuse | Already-in-flight / accepted work boundary |
|---|---|---|---|
| **Claude Code** | `heldBy(store, chat)` is `null`: Stop/SessionStart `waiter` exits 0 (`{ gone: true }`) on its next successful poll if still nameless and clears its own `claude-code/waiter/<id>` in `finally` (no wake, no 24 h renewal); `promptHook` and `toolHook` return empty. `plugins/orca/lib/reopen.js` skips nameless chats on `homeRows()`, in the attempt transaction, in `lastChecks()`, and in a final synchronous Home binding check (`SELECT name FROM chats WHERE chat_id = ?`, verifying `row?.name === HOME`) immediately after `await idleMs()` and the `STALE_MS` check, right before calling `open()` — returning `{ why }` so `putBack()` restores/removes the attempt and ends the pass with zero `open()` calls if the binding disappeared. | `claude-code/waiter/<id>` is preserved so immediate reuse before the next poll cannot arm a second concurrent waiter (if the chat takes a new name before the next poll, the live waiter continues serving it); `claude-code/chat/<id>` is deleted on free and rewritten by `recordProcess` on reuse. | Only an `open()` call already started by `plugins/orca/lib/reopen.js` cannot be recalled (freeing at any earlier point, including during `await idleMs()`, hits the final Home binding check, restores the attempt, and makes zero `open()` calls). |
| **Codex** | `heldChats(db)` and `chatToOpen(db)` read `chats` only, so no new line, retry, or open is selected while nameless. `tool-hint.js` (`toolSeen`) returns `null`. | `codex-wake-chat:<id>` (and `codex-active:<id>`) is preserved. `writeRow` already keeps unstarted non-lost lines even when `ids` is emptied by `sweep`. On the nameless prompt path, `plugins/codex/scripts/hint.js` replaces `clearWake(store, chat)` with a `waker.js` helper that retires only the oldest unstarted line matching `prompt` (and any earlier unstarted non-pending lines before it in FIFO queue order, or a legacy `text === null` line if no exact text matched) by marking it `started: now, ids: []`, clearing `shown`, and calling `writeRow` (which deletes the row only when no unstarted or pending lines remain). Thus if both an initial line and its 5-minute retry line are queued and the first line starts while nameless, the still-waiting retry line and its `queueId` survive: immediate same-chat reuse sees `waiting.length > 0` and queues zero duplicate third line, and `codex-withdraws-read-wake` still finds the retry's `queueId` on sweep when unread is 0. | An already-launched `codex queue` CLI call cannot be recalled; when hooks are trusted, `hint.js` blocks any stale wake line arriving in a nameless chat via `isWakeMessage(input.prompt)` before the model runs while retiring only that matching started line. |
| **GitHub Copilot** | `heldChats(db)` reads `chats` only (no new send or retry while nameless). `session-start.js` returns `{}` (`claimAnnouncements` is a no-op and `named` is `false`, so no `NO_TOOLS_LINE`). | `copilot-wake-chat:<id>` is preserved, and `core/copilot-waker.js` (`writeWakes` / `sweep` / `plan`) keeps a waiting `waits: true` wake record through its 5-minute waiting window (`within(RETRY_MS, at, wake.at)`) even after earlier notices route away (until `clearWake` on `inbox` or the 5-minute window passes), so immediate same-chat reuse sees `waiting.length > 0` and never sends a duplicate second line. | An already-sent line still running `moveIntoTurn` (`core/copilot-waker.js`) cannot be recalled (the fixed line carries no notice text, and `inbox` in the freed chat refuses as nameless). |
| **Antigravity** | `heldChats(db)` reads `chats` only; `claimForSend` re-checks `chatIdentity` inside `lease.commit` before sending; `pre-invocation.js` returns `{}`. | No per-chat wake row exists. | An already-launched `agentapi send-message` cannot be recalled (carries only the fixed hint, no notice text). |
| **Orca** | `heldChats(db)` reads `chats` only; `claimNext` re-checks `chatIdentity` inside `lease.commit` before dispatching. `syncHomes` only manages `orca-home:<bot>` and deleted-bot cleanup. | No per-chat wake row exists. | An Orca mail already dispatched to `deliver()` cannot be recalled; if Orca accepts it, the waker still marks that `message_id` read and queues its genuine `read` receipt per `harness-plugins` (never suppressed). |

### 7. Concurrency, edge cases, and known limits

- **Idempotent `not-held`:** Freeing a mailbox held by no chat (including a stale panel click after another chat already freed it) changes nothing, writes no `chats.log` entry, and returns a plain `not-held` message (panel refreshes cleanly).
- **Stale panel click after name move:** If chat 2 took `kq/home` after a panel rendered chat 1 holding `kq/home`, clicking `Free` sends `chat: <chat 1>`, which fails `expectedChat` inside `freeChat`'s transaction, leaves chat 2 holding `kq/home`, refreshes the panel to show chat 2 (including in Claude Code's text-only MCP error copy path), and explains that another chat now holds it.
- **Unheld row visibility in `mailboxes` / panel:** Per `core/mailboxes.js`, `<fallback>/home` always stays listed even with zero unread notices or after unread notices expire; any other freed mailbox disappears immediately when it has no current unread notices and stays listed as `held by no chat` only while unexpired unread notices remain for it.
- **Known rare limit — best-effort `chats.log` append (~1 in 1,000+):** Appending `<ISO> <bot>/<name> freed from chat <chat_id>` to `chats.log` runs after the SQLite transaction commits (matching `setChat` on moves and `identity-and-friends`'s "Nothing new SHALL be kept for it"). If that file append fails while an existing `chats.log` remains readable, the name is still freed in `store.db`, but an older `moved` line in `chats.log` could still appear if that freed chat later calls `whoami` (no args) or `inbox`.
- **Known rare limit — Orca pre-sync window (~1 in 1,000+):** If a user in Orca calls `friends` `free` on `<bot>/home` in the sub-second window before the Orca mailroom's first `syncHomes` or any Home Chat tool call has written `orca-home:<bot>`, `store.db` has no row yet and returns `not-held` without changing anything; once `syncHomes` runs, `orca-home:<bot>` is present and refused.
- **Known limit — Claude Code panel button:** A Claude Code chat that already called a Heyfleet tool in its history keeps the `Heyfleet` button above its prompt (`s.used` in `mod.js`) after its name is freed, consistent with name moves today.
- **Known limit — auto-approved tools:** Because `free` sits on `friends`, a chat configured to auto-approve all MCP tools can call it without a prompt if instructed — the same trust model as `friends` `remove` and `friends` `jobs` ("The buttons are a convenience, not a lock").

## Decisions

Each decision states what, why, its drawback, alternatives considered, date, and origin (`maintainer` or `AI`).

### 1. Support both agent MCP tool and quiet panel `Free` button across all five apps, protecting Orca `<bot>/home` (`maintainer`, 2026-12-31)

Users can free a held chat name either by asking the agent (`friends` `free`) or by pressing a quiet `Free` button on a held non-Orca-home mailbox row in the panel of any of the five apps. Orca `<bot>/home` never shows a `Free` button and is refused while the bot exists.

- Why: Users spot stale names directly in the panel (similar to `Remove` on friend rows) and also want to tell an agent in chat to clean up its own or an archived chat's name. Protecting `<bot>/home` prevents fighting Orca's `syncHomes`, which restores a bot's Home Chat row every second while the bot exists.
- Drawback: Touches all three panel UIs (`core/panel.js`, `plugins/claude-code/hooks/mod.js`, `plugins/orca/src/panel.tsx` + `lib/panel.js`) and narrows `chat-views` to allow freeing (while keeping taking, giving, and moving outside the panel).
- Alternatives considered: Agent MCP tool only (smaller diff, but requires switching back to a chat when tidying rows visible in the panel); panel button only (cannot ask the agent in chat).

### 2. Allow freeing immediately when unread notices or unfinished read jobs wait, keeping and re-routing them (`maintainer`, 2026-12-31)

Freeing succeeds immediately even if unread notices or unfinished read jobs exist. Nothing is deleted from `messages`, `sent`, `outbox`, `audit`, `friends`, keys, or `config.json`; dynamic routing (`ROUTE_SQL`) immediately re-routes waiting notices and unfinished read jobs, and the answer reports a snapshot of their counts and new destination.

- Why: Matches existing name-move and deleted-Orca-chat behavior, preserves message history without silent loss or fake read/end traffic, and avoids blocking cleanup of archived test chats that still have unread test notices.
- Drawback: Unread notices routed to `<name>/home` or `<fallback>/home` follow existing announcement and retry rules (waking or hinting that target chat only when not already announced there, while notices previously announced there stay unread for its inbox with no duplicate hint), and a freed non-fallback mailbox with unread notices stays listed as `held by no chat` until read or expired.
- Alternatives considered: Refusing to free while unread notices or open jobs exist (blocks tidying archived chats); dropping or auto-ending waiting items (breaks history preservation and "Nothing else SHALL count as an end").

### 3. Allow immediate reuse of a freed name by any eligible nameless chat with zero remote impact (`AI`, 2026-12-31)

Proposed default in the pre-spec options memo (unchanged when the maintainer settled the two product choices on 2026-12-31; presented on the sign-off summary for confirmation): once freed, a name can be taken immediately via `whoami` by any nameless chat eligible to take that name (respecting Orca's rules that workers take no name and another bot's chat cannot take a different bot's named chat), and the freed chat becomes a normal temporary chat again. No network message, key change, or friend change occurs.

- Why: Chat names are purely local to `store.db` while keys and friendships are harness-level; everyday names (`web`, `reviewer`, `test`, `main`) must be reusable immediately.
- Drawback: A different chat taking the same name later inherits any unread notices or unfinished read jobs still addressed to that name (identical to moving a name via `whoami` today).
- Alternatives considered: Permanently retiring freed names (breaks reuse of ordinary names); notifying remote friends (leaks local chat topology prohibited by `identity-and-friends`).

### 4. Place the agent action on `friends` (`action: 'free'`, `mailbox`) with unchanged hook registrations and harness-wide Orca scope (`AI`, 2026-12-31)

Add `action: 'free'` and `mailbox: '<name>[/<chat>]'` (defaulting `/home`) to `friends` (`core/tool-server.js`, `core/tools.js`), skipping `callerOf()` in `plugins/orca/bin/server.js` like `mailboxes`. Leave all five plugins' hook registrations (`hooks.json`) untouched (zero new hooks; Codex remains at its 3 registered hooks, while `plugins/codex/scripts/hint.js` receives the targeted nameless single-line retirement fix, and updating the Codex plugin directory still requires re-trusting those 3 existing hooks once in Codex settings).

- Why: Freeing archived/closed/deleted chats requires freeing another chat's mailbox, which a self-only `whoami` flag cannot do; widening `whoami` would weaken the auto-approve hook boundary on `whoami`/`send`/`inbox`. Skipping `callerOf()` in Orca matches harness-wide `friends` `mailboxes` and Orca's sidebar panel, lets any Orca chat clean up a deleted bot's named chat, and avoids `callerOf()`'s `ensureHome()` write side effect.
- Drawback: Adds one enum value and optional field to `friends`; any Orca bot chat can free another Orca bot's named chat (same trust boundary as `friends` `remove`/`jobs` and Orca's sidebar panel); releasing the updated Codex plugin still requires re-trusting its 3 existing hooks once because Codex hashes the entire plugin directory.
- Alternatives considered: `whoami({ free: true })` (cannot free archived chats); new dedicated `free_name` MCP tool (schema bloat on every turn); CLI-only command (unavailable in sandboxed chats without shell); restricting Orca `friends` `free` to the calling bot (blocks cleaning up deleted bots' named chats and diverges from Orca's sidebar panel).

### 5. Count all routed unfinished read jobs independently of the 7-day inbox list window (`AI`, 2026-12-31)

Add `countOpenJobs(store, { chat, fallback })` in `core/notices.js` using `endJob` / `countsAsJob`'s exact eligibility (`kind = 'notice'`, `wake = 2`, `state = 'read'`, `ended IS NULL`, `removed IS NULL`, not legacy recordless read, `ROUTE_SQL = :chat`) without `listOpenJobs()`'s 7-day `read_at` cap. Keep unread jobs in `listUnread` (unread count), and report both counts as a release-time snapshot.

- Why: Read jobs have no 7-day end deadline (`message-delivery/spec.md`, `core/tools.js` `endJob`); using `listOpenJobs().total` would report 0 for an 8-day-old unfinished job that still routes to Home and accepts an end from Home.
- Drawback: One small query helper beside `listOpenJobs` in `core/notices.js`.
- Alternatives considered: Reusing `listOpenJobs().total` (omits unfinished jobs read more than 7 days ago).

### 6. Preserve pending wake and waiter rows on release, retiring only the started Codex line when nameless (`AI`, 2026-12-31)

Inside `freeChat`'s `BEGIN IMMEDIATE` transaction, delete the `chats` row and stale Claude process metadata (`claude-code/chat/<id>`), while preserving `codex-wake-chat:<id>`, `codex-wake-again:<id>`, `codex-active:<id>`, `copilot-wake-chat:<id>`, `copilot-wake-again:<id>`, `claude-code/waiter/<id>`, `claude-code/reopen/<local_id>`, `codex-untold:*`, `announced`, and `attempts`. Update `core/copilot-waker.js` so a waiting `waits: true` wake record survives its 5-minute waiting window even when earlier notices route away, and update `plugins/codex/scripts/hint.js` (via `waker.js`) so its nameless prompt path retires only the matching started line (and any earlier unstarted non-pending lines in FIFO order) instead of calling `clearWake`.

- Why: Deleting `codex-wake-chat:<id>` or `copilot-wake-chat:<id>` — or letting `hint.js` call `clearWake` when the first of two queued Codex lines starts while nameless — forgets still-waiting reminders and retry submission IDs, causing duplicate lines on immediate same-chat reuse and breaking `codex-withdraws-read-wake`'s sweep withdrawal. Leaving `claude-code/waiter/<id>` prevents two concurrent waiters during immediate reuse while a live waiter exits on its next successful poll if still nameless and clears its own row in `finally`.
- Drawback: Pending wake rows remain in `state` until settled by each waker's existing sweep/timeout/clearWake/retire rules (up to 5 min in Copilot, up to 1 h or withdrawal in Codex, or next successful poll for a live nameless Claude waiter), and `plugins/codex/scripts/hint.js` + `waker.js` need a focused change.
- Alternatives considered: Deleting all seven per-chat `state` keys in `freeChat`, or leaving `hint.js`'s `clearWake` unchanged (both rejected after reviews showed duplicate-wake and `codex-withdraws-read-wake` breakage).

### 7. Re-check Orca reopener binding right before `open()`, reserving in-flight cutoff for already-started dispatches (`AI`, 2026-12-31)

Freeing stops any new announcement, wake selection, hint, or reopen check that reads `chats` after the transaction commits. In `plugins/orca/lib/reopen.js`, add a final synchronous Home binding check (`SELECT name FROM chats WHERE chat_id = ?`, verifying `name === HOME`) after `await idleMs()` and the `STALE_MS` check, immediately before calling `open()`, taking the existing `putBack()` failure path if the binding disappeared. Reserve the in-flight exception strictly for already-started or already-accepted dispatches (`open()` already started, Orca `deliver()`, Copilot `moveIntoTurn`, or launched `codex queue`/`agentapi`), and never suppress a genuine `read` receipt for an already-accepted Orca mail.

- Why: `harness-plugins` forbids reopening a chat with no identity and requires a failed final check to restore the attempt and end the pass; checking again after `await idleMs()` leaves zero async gap before `open()`. Preserving genuinely accepted Orca deliveries keeps `harness-plugins`'s read-receipt guarantee intact.
- Drawback: One small synchronous SQLite read in `plugins/orca/lib/reopen.js`, and in a sub-second race after `open()` or `deliver()` has already started, that single in-flight call can still finish after the release snapshot.
- Alternatives considered: Treating `reopen.js` past its pre-`idleMs()` binding check as already dispatched (rejected in Round 2 review because `open()` has not started yet and freeing during `idleMs()` violated `harness-plugins`), or suppressing read receipts on accepted Orca mail (violates `harness-plugins` and causes false 30-minute unread reports).

### 8. Append `freed` lines to `chats.log` after commit and parse both `moved` and `freed` in `lastChatLoss` (`AI`, 2026-12-31)

Log `<ISO> <bot>/<name> freed from chat <chat_id>` (mode `0600`) to `chats.log` after the outer SQLite transaction commits, introduce `lastChatLoss(text, chat)`, and update `lastMoveAway` so a later `freed` line hides any earlier `moved` line.

- Why: Prevents a stale-move bug where a chat that lost name A by move, took name B, and freed name B would falsely hear that name A moved away, without adding new database storage ("Nothing new SHALL be kept for it").
- Drawback: Adds a second line format to `chats.log` (requiring `PRIVACY.md` update); best-effort post-commit append means a rare file-append failure on a still-readable `chats.log` could leave an older move visible.
- Alternatives considered: Not logging frees (triggers the stale-move bug); storing last-loss state in `store.db` (violates "Nothing new SHALL be kept for it" and duplicates `chats.log`).

### 9. Guard panel `Free` clicks with the shown `chat` id across all three panel UIs, refreshing Claude Code on text-only refusals (`AI`, 2026-12-31)

All three panel UIs send `{ action: 'free', mailbox, chat }` on `Free` clicks, and `panel_change` (including Orca's `lib/panel.js`) refuses without deleting if another chat now holds that mailbox. When Claude Code returns a text-only MCP error copy lacking structured state on a refusal, `hooks/mod.js` triggers `refreshPanel` so the stale holder is replaced immediately.

- Why: Mirrors `panel_change` `jobs`'s `shown` `code` guard (`core/tools.js`). Without `chat`, a stale panel row showing an archived chat could accidentally free a brand-new active chat that took the same name between render and click; without the Claude Code refresh fallback, a redacting hook would leave the stale holder painted until a later poll.
- Drawback: Requires one extra `chat` field in `panel_change` and Orca panel change payloads, plus one follow-up `panel_state` call in Claude Code only when a refusal arrives without structured state.
- Alternatives considered: Freeing by mailbox name alone from the panel (vulnerable to silent wrong-chat eviction on stale clicks).

### 10. Guard Orca `<bot>/home` via `isHomeKey(row.chat_id)` and render quiet non-nested `Free` buttons (`AI`, 2026-12-31)

When `harness === 'orca'`, refuse freeing any `chats` row whose `chat_id` starts with `orca-home:`, while returning `not-held` when no `chats` row exists. In all three panel UIs, render `Free` as a quiet sibling button (never nested inside an open-chat `<button>`) using the existing footer status area with no confirmation dialog, and split implementation into ordered PR groups (Group 0 spec -> Group 1 core & agent tool -> Group 2 panels, docs, live checks, archive).

- Why: `isHomeKey` is atomic inside SQLite with zero `orca` CLI latency and truthfully reports `not-held` for non-bot fallback names like `main/home`; sibling buttons avoid invalid nested `<button>` HTML in `core/panel.js` and match `Remove` UX; ordered small PRs keep separate-author tests, hand mutation checks, and reviews focused.
- Drawback: Sub-second pre-`syncHomes` window in Orca returns `not-held` instead of `refused` (still changes nothing); no confirmation modal (mitigated by immediate reversibility via `whoami` and zero data loss); two implementation PRs instead of one.
- Alternatives considered: Unconditionally refusing `name === 'home'` in Orca (inaccurate for non-bot fallback names); calling `orca worktree ps` inside `friends` `free` (slow, breaks atomicity); single combined PR.
