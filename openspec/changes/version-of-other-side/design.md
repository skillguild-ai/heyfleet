## What Heyfleet knows today (checked 2026-12-28)

- **Own version:** `packageVersion()` in `core/tool-server.js` reads `version` from the plugin manifest (`../plugin.json`, `../.claude-plugin/plugin.json`, `../orca-plugin.json`) or `../package.json` on each call, synced by `scripts/build.js` (0.6.0 today), falling back to `'0.0.0'`.
- **What a sender knows of the receiver:** Only two capability flags from the `takes` Pub/Sub attribute on directory cards (`long,jobs`, added in 0.6.0, stored in `cards.takes` prefixed with `card.messageId`), plus `friends.reports_reading` (set to 1 once a `read` arrives from that friend). No Heyfleet version number is published on cards or stored anywhere. `send` only mentions the receiver's version indirectly when refusing a body over 500 characters (`!takesLong`) or downgrading a job (`!takesJobs`).
- **What a received notice carries:** Pub/Sub attributes `{ v: '1', k: 'notice', to: '<id>' }` (`v` is wire format version, not Heyfleet version) and sealed wire v1 signed bytes (`fromBot`, `toBot`, `toChat`, `replyTo`, `wake`, `body`). No Heyfleet software version is carried on any wire kind. `messages` has no version column; `wrapNotice` and the job choice show no version.
- **What `log` keeps:** Received entries read `messages`; sent entries read `outbox` payloads (`toAddress`, `fromAddress`, `body`, etc.) joined with `sent`. Neither side stores or displays the other side's Heyfleet version. `log` only infers from `takesJobs` whether a friend can report the end of a sent job.

## How it works

### Single version grammar and startup capture (`core/version.js`)

- One grammar governs cards, messages, `packageVersion()`, and `scripts/build.js` manifest syncing:
  ```
  ^(?:0|[1-9][0-9]{0,3})\.(?:0|[1-9][0-9]{0,3})\.(?:0|[1-9][0-9]{0,3})(?:-(?:test|alpha|beta|rc)\.[1-9][0-9]{0,3})?$
  ```
  with total length at most 24 ASCII characters and not `'0.0.0'`.
- Valid examples: `0.6.0`, `0.7.0`, `1.0.0`, `12.3.45`, `0.7.0-test.1`, `1.0.0-rc.2`, `0.8.0-alpha.1`, `0.8.0-beta.12`.
- Invalid examples (treated as absent / not sent): `0.0.0`, `01.2.3` (leading zero), `1.2.3-a..b` (double dot), `1.2.3-verified` (word-like prerelease label), `1.2.3+build.1` (build metadata), `1.2.3-test.0` (zero prerelease number), `123456.2.3` (over 4 digits), anything over 24 characters, or anything containing spaces, brackets, line breaks or control characters.
- Because the grammar allows only digits, dots, hyphen and four fixed prerelease tags (`test`, `alpha`, `beta`, `rc`) within 24 ASCII bytes, an incoming value cannot spoof `[heyfleet notice` / `[heyfleet report` headers, cannot inject misleading words such as `verified` onto the job approval screen, and has a strict byte ceiling for the 10,240-byte `inbox` answer limit.
- **Captured once at startup:** Each publisher, mailroom, card refresher, and CLI run (`createPublisher`, `startMailroom`, `startCardRefresh`, `setup`, `rotate`) captures `packageVersion()` once when it starts (or takes an explicit validated `version` override in tests), rather than re-reading the manifest from disk on every publish call. Updating plugin files on disk while an app still runs therefore cannot cause the older in-memory process to claim the newer version.
- Any missing, empty, `'0.0.0'`, or malformed `heyfleet` attribute on an incoming card or message is never a refusal: it is treated as explicitly observed with no valid version (`''`).

### On the wire (Pub/Sub attributes, wire format v1 unchanged)

- **Cards (`core/directory.js`):** `makeCard` includes `heyfleet: <version>` in Pub/Sub `attributes` alongside `v: '1'`, `k: 'card'`, `takes: 'long,jobs'` (omitted if own version is not valid). `readCard` parses and validates `attributes.heyfleet` into `card.version` (`string | null`, where `null` means absent or invalid).
- **All non-card messages (`core/publisher.js`):** `sealFramed` includes `heyfleet: <version>` in Pub/Sub `attributes` alongside `v: '1'`, `k: kind`, `to: idText(to.id)` (omitted if own version is not valid). `core/seal.js` associated data remains `heyfleet/1 ‖ v ‖ k ‖ to` only, and `core/wire.js` signed bytes and `unframe` 4-part framing remain unchanged.
- **Compatibility with older versions (0.6.0 and earlier):**
  - Older receivers check only `v`, `k`, `to` in `verifyMessage` (and `v`, `k`, absence of `to` in `readCard`) and ignore unknown Pub/Sub attributes. Every message of a kind supported by that older version — and every card — is accepted and displayed identically to today (0.5.2 ignores extra attributes on cards, notices, hellos, accepts, rotates and reads, while still refusing `end` and `wake=2` jobs as before).
  - Older senders omit `heyfleet`. Receivers of this version accept them normally and record `''` (no version sent).
- **Display-only invariant:** `heyfleet` is unsigned and unencrypted, so it is an unverified claim for display only. Only `takes` (`long`, `jobs`) decides the 500-character limit, job downgrade to a plain message, and `end` fallback. No permission, trust setting, or start decision depends on `heyfleet`.

### In `store.db` (`core/store.js`, `core/directory.js`, `core/friends.js`, `core/receive.js`, `core/sent.js`)

New nullable columns added via `ADDED_COLUMNS` in `core/store.js`, using a 3-state encoding (`'<ver>'` = valid unverified claim; `''` = observed by this version with no valid version; `NULL` = not recorded / written by an older local program):

- `cards.version TEXT`: stores `"${card.messageId} ${card.version ?? ''}"` (same prefix guard as `cards.takes`).
  - If an older local program overwrites `cards.data` with a newer card without updating `cards.version`, the prefix does not match `card.messageId`, so the stale value is ignored (counts as not observed) and `missesWords` (extended to check `cards.version` too) triggers one directory seek-back at the next mailroom startup.
  - `state['card-published']` also records `version`, so `refreshCard` publishes a fresh card immediately on startup after an update.
- `pending.sender_version TEXT`: stores `'<ver>'` or `''` for `waiting-hello`, `waiting-accept`, `kept-hello`, and `waiting-notice` without changing `pending.data` at all (`waiting-hello` and `waiting-accept` keep the exact raw 4-part plaintext Buffer that 0.6.0 expects; `kept-hello` and `waiting-notice` keep their existing JSON shapes).
  - `settleWaiting` passes `row.sender_version` to `apply` only after card lookup, code match, dual-signature verification, and expiry checks pass.
  - `receiveHello` copies `sender_version` onto the `kept-hello` row when the peer is not yet added, and updates `friends` only when the peer becomes/is a friend and passes all `FRIEND_REFUSALS` checks.
  - `addFriend` applies a consumed `kept-hello`'s `sender_version` (at `kept.created`) to `friends` only after checking expiry and both current codes and recording the friendship (skipping if `sender_version === null`, meaning an older local version stored that kept hello).
  - `promoteNotices` copies `row.sender_version` to `messages.sender_version` and updates `friends` only after pinned-key signature, text, expiry, and removal checks succeed.
- `friends.peer_version TEXT`, `friends.peer_version_at INTEGER`:
  - Updated only on a **newly committed, fully verified** non-duplicate message from that friend (`notice`, `read`, `end`, `hello`, `accept`, `rotate`, promoted `waiting-notice`, or consumed `kept-hello`) when `m.created > COALESCE(peer_version_at, -1)` (or on equal timestamp when `peer_version` is empty and the new value is non-empty).
  - **Duplicates are ignored** for peer version updates: `receive.js` returns `DUPLICATE` before removal and current-key checks, so a duplicate never touches `friends.peer_version` or `sent`.
  - **Removal and older local remover:** Our `removeFriend`, `addFriend` (new add), and `connectFriend` (new non-friend connection) clear `peer_version = NULL, peer_version_at = NULL`. In addition, every read of `friends.peer_version` requires `peer_version_at IS NOT NULL AND peer_version_at > COALESCE(removed_at, -1)` (the same guard `friendJobs` uses for `jobs_since`), so a removal performed by an older 0.6.0 local program that does not know the new columns cannot leave stale pre-removal observations active.
- **Resolving a friend's current version (`peerVersion(store, peerId)`):**
  Returns `{ state: 'known' | 'unknown' | 'unseen', version: string | null }`:
  - Card observation exists iff `cards` holds a card matching `friends.code` whose `cards.version` starts with `"${card.messageId} "` (value `'<ver>'` or `''`, timestamp `card.created`).
  - Message observation exists iff `friends.peer_version !== null` and `friends.peer_version_at !== null` and `friends.peer_version_at > COALESCE(friends.removed_at, -1)` (value `'<ver>'` or `''`, timestamp `friends.peer_version_at`).
  - If neither exists -> `{ state: 'unseen', version: null }` (never heard from yet).
  - If only one exists -> `'known'` if non-empty, `'unknown'` if `''` (no version sent).
  - If both exist -> strictly larger signed creation timestamp wins (`card.created` vs `peer_version_at`, both from the peer's own clock); on equal timestamp, prefer non-empty over `''` (and card if tied). A newer `''` observation beats an older known version and returns `{ state: 'unknown', version: null }`.
- `messages.sender_version TEXT`: stores `'<ver>'` or `''` on every newly stored `notice`, promoted `waiting-notice`, and arriving `end` (`end-<jobId>`). Pre-existing rows from 0.6.0 and earlier have `NULL` (not recorded).
- `outbox.payload.toVersion` (`string | null`) and `outbox.payload.toVersionState` (`'known' | 'unknown' | 'unseen'`): captured by `send` (`writeNoticeIn`) from `peerVersion(store, friend.id)` in the same transaction that queues the notice, strictly for local history (never placed on the wire). Pre-existing outbox rows from 0.6.0 and earlier lack `toVersionState` (not recorded).
- `sent.read_version TEXT` and `sent.end_version TEXT`:
  - `noteRead` records `read_version` (`'<ver>'` or `''`) on the first `read` only (when `read_at IS NULL`, matching `read_at = COALESCE(read_at, ?)`).
  - `noteEnd` records `end_version` (`'<ver>'` or `''`) on the first `end` (the only one `noteEnd` accepts, `WHERE ended IS NULL`).
  - **Historical precedence for a sent message (independent of arrival order):**
    1. If `sent.end_version !== null` -> use `end_version` with source `from job end` (`Heyfleet <v> (unverified, from job end)` or `no version sent (from job end)`).
    2. Else if `sent.read_version !== null` -> use `read_version` with source `from read report` (`Heyfleet <v> (unverified, from read report)` or `no version sent (from read report)`).
    3. Else if `payload.toVersionState` is present -> use send-time snapshot with source `at send` (`Heyfleet <v> (unverified, at send)`, `no version sent (at send)`, or `not heard yet (at send)`).
    4. Else (written by an older local version before this update) -> `not recorded`.
  - This precedence holds whether `read` arrives before `end` or `end` arrives before `read`, and whether either carries a version or omits it (a versionless `end` after a versioned `read` reports `no version sent (from job end)` and never resurrects the earlier version). Note that each report's version is the version claimed by the process that published that `read` or `end`, not proof of which chat plugin handled the turn.

### What is shown where (all five apps)

- **`inbox` (all 5 apps) and Orca mail (Orca) (`wrapNotice` in `core/tools.js`):**
  - First line of every `message`, `for information`, `job`, and `end of job`, right after `from <addr>, `:
    - Known (`'<ver>'`): `Heyfleet <version> (unverified)`
    - Explicitly absent (`''`): `Heyfleet version not sent`
    - Pre-update row (`NULL`): `Heyfleet version not recorded`
  - Reports of Heyfleet itself (`[heyfleet report — ...]`) have no other side and carry no version.
  - **10,240-byte worst-case budget (`MAX_ANSWER_BYTES`):**
    - Measured before this change (2026-12-28): worst-case `inbox` waiting-job answer (7,500 bytes of 441 quoted lines, 320-byte account, longest 32-char address parts, failed login, 100 waiting, 100 open jobs, words fallback) was 10,226 bytes (14 bytes headroom); worst-case Orca mail was 9,997 bytes.
    - Worst-case version insertion `, Heyfleet 9999.9999.999-alpha.99 (unverified)` adds 48 bytes.
    - To keep every answer strictly under 10,240 bytes without lowering `MAX_TEXT_BYTES` (7,500) or touching `closeWaits`, `JOB_END`, `TEXT_BELOW` or `TEXT_BELOW_MAIL`, shorten only `waitsLine` (`TELLS_SENDER`, `ASK_IN_WORDS`, `SHOW_CHOICE`, and the start/refuse tail):
      - `TELLS_SENDER`: `'Heyfleet tells the sender it waits. '`
      - `ASK_IN_WORDS`: `'Ask your user whether to start it (you may add one line that this friend can be set to start at once in the panel or here). '`
      - `SHOW_CHOICE`: `'Call show_choice with this id, then wait; your user may also answer in words. '`
      - `waitsLine`: `'Job waits for your user; do not start it. ' + (told ? TELLS_SENDER : '') + (choice ? SHOW_CHOICE : ASK_IN_WORDS) + 'If yes, call inbox with start set to this id, then do it; if no, end it as refused.'`
    - This preserves every required point (instruction to wait, sender-told notice, panel option, user's decision, job id, and untouched `closeWaits` warning against contrary claims).
    - **Verified final worst-case measurements (2026-12-28, with 24-char version + `(unverified)`):**
      - `inbox` waiting job (words fallback, 100 waiting, 100 open): **10,210 bytes** (30 bytes headroom).
      - `inbox` waiting job (words fallback, 9999 waiting, 9999 open): **10,212 bytes** (28 bytes headroom).
      - `inbox` waiting job (`show_choice`, 9999 waiting, 9999 open): **10,166 bytes** (74 bytes headroom).
      - `inbox` `fyi` message (ask sender, 9999 waiting, 9999 open): **10,134 bytes** (106 bytes headroom).
      - Orca mail waiting job (words fallback): **9,981 bytes** (259 bytes headroom).
      - Orca mail waiting job (`show_choice`): **9,935 bytes** (305 bytes headroom).
- **Job choice (`choiceOf` in `core/tools.js`, `core/views.js`, `plugins/claude-code/hooks/mod.js`):**
  - `choice_state` includes `senderVersion: string | null` and `senderVersionState: 'known' | 'none' | 'unrecorded'`.
  - `From` line appends ` · Heyfleet <version> (unverified)`, ` · Heyfleet version not sent`, or ` · Heyfleet version not recorded` in both the MCP App page (Codex, Orca, Antigravity, GitHub Copilot) and the Claude Code mod.
- **`send` answers (`core/tools.js`):**
  - Every answer with an **identified confirmed receiver** includes one `receiver version:` line (before `id:` when `id:` is present):
    - `published` (plain notice, `fyi`, `job`, `retry`),
    - `outcome unknown` (timeout, connection break, 5xx, or `retry` with unknown outcome),
    - `not-sent` for an identified confirmed friend (including >500-char refusal and publisher refusals such as offline, no token, Google 4xx, expired, or removed-after-written),
    - `send` with `ends` when sent to a friend (`end` kind or `fyi` fallback).
  - Answers **without** an identified confirmed receiver (malformed arguments, not set up, config changed, temporary chat without `reply_to`, `not friends yet`, ambiguous duplicate address, unknown `retry` id, refused `ends`, or `ends` after sender removed) stay unchanged with no `receiver version:` line.
  - For a currently confirmed friend, `send` reads `peerVersion(store, toId)`:
    - `known` -> `receiver version: Heyfleet <version> (unverified, as far as Heyfleet knows)`
    - `unknown` -> `receiver version: no version sent (older version)` (honors a newer versionless card/message; never falls back to stale `payload.toVersion`)
    - `unseen` -> `receiver version: not heard yet`
  - For a `retry` whose receiver is no longer a confirmed friend (removed since sending), `send` uses the message's historical record (`end_version` > `read_version` > `at send` > `not recorded`) with its source label, so a removed friend's history is neither lost nor mislabeled as live.
- **`log` (`core/log.js`):**
  - Received entry:
    - Summary status: `sender Heyfleet <version> (unverified)`, `sender version not sent`, or `sender version not recorded`.
    - Detail line: `sender version: Heyfleet <version> (unverified)`, `sender version: not sent`, or `sender version: not recorded`.
  - Sent entry (using the historical precedence rule above):
    - Summary status: `receiver Heyfleet <version> (unverified, from job end|from read report|at send)`, `receiver no version sent (from job end|from read report|at send)`, `receiver not heard yet (at send)`, or `receiver version not recorded`.
    - Detail line: `receiver version: Heyfleet <version> (unverified, from job end|from read report|at send)`, `receiver version: no version sent (from job end|from read report|at send)`, `receiver version: not heard yet (at send)`, or `receiver version: not recorded`.

## Where a version can be stale or wrong, and how "not known" works

1. **Other side updated since its last card or message:** Until the updated app opens and publishes its new card (at startup) or sends a message, this side shows the previously recorded version for `send` (hence `(unverified, as far as Heyfleet knows)`). Once a `read`, `end`, `notice`, or new card arrives, it updates.
2. **Other side stepped back to an older version (0.6.0 or earlier):** Version 0.6.0 does not check a `version` field in `state['card-published']`, so if it starts within 24 hours of a card published by a newer version with the same `takes`, it may not republish its card for up to 24 hours. As soon as the older version sends any verified message (`notice`, `read`, `end`, `hello`, `accept`, `rotate`) or its next 24-hour card without `heyfleet`, the newer timestamp sets this side's current observation to explicit unknown (`no version sent`), which immediately overrides the older known version (including on `retry`).
3. **Two processes for one identity running different versions:**
   - The global `heyfleet` CLI (`setup` / `rotate`) reads `package.json`, while each app's plugin reads its own installed manifest.
   - For GitHub Copilot, the Orca plugin's Copilot mailroom (`plugins/orca/bin/copilot.js`) uses the Orca plugin's copy of `core/` and manifest, while a Copilot chat's tool server uses the Copilot plugin's manifest; the published version is that of whichever mailroom process published the card or message.
   - An already-open app whose plugin files were updated on disk keeps its startup-captured version until restarted.
4. **Connected locally before cards arrive (`friends connect` / `heyfleet connect`):** Neither card nor message has arrived yet, so `send` reports `not heard yet` (distinct from `no version sent (older version)`).
5. **Peer clock set back:** Because card vs message recency compares the peer's own signed `created` timestamps, if a peer's system clock is set back across an update, the older timestamp temporarily loses until its clock advances.
6. **Unsigned attribute:** Like `takes` on cards, `heyfleet` is not signed or encrypted; it is visibly labeled `(unverified)` everywhere, grants no permission, and affects no capability or trust decision.
7. **No guessing:** Heyfleet never infers a version number from `takes` (`long,jobs`) or `reports_reading`.

## Decisions

- **Carry version as an unsigned Pub/Sub attribute `heyfleet` on cards and messages, not wire format v2, and visibly mark it `(unverified)` for display only** (2026-12-28, AI — for maintainer confirmation). Why: stays compatible with 0.6.0 and earlier on all kinds they support without per-peer wire negotiation or duplicating all 7 wire kinds and fixtures, matching the `takes` pattern on cards; marking `(unverified)` everywhere prevents users and models from mistaking an unsigned outer attribute for a signed fact, and keeping it display-only ensures `takes` alone controls capabilities and trust stays unchanged. Drawback: Google and any reader of the `messages` or `directory` topics/subscriptions in the project can see the version number unencrypted (including on pre-friendship `hello`s), and someone able to alter outer Pub/Sub attributes before acceptance could change the displayed label. Else possible: wire format v2 (signed and sealed inside payloads, requiring negotiation and v1 fallback for unknown/older peers); a separate signed companion message (extra traffic and matching); or card-only (misses first messages after update or `connect`).
- **One narrow release-and-test grammar across cards, messages and manifests, captured once at publisher startup** (2026-12-28, AI). Why: `X.Y.Z` with optional `-(test|alpha|beta|rc).N` (no leading zeros, max 4 digits per number, max 24 chars, never `0.0.0`) covers every release and test build Heyfleet ships while rejecting malformed SemVer (`01.2.3`, `1.2.3-a..b`), build metadata, and word-like prerelease labels (such as `0.7.0-verified`) that could mislead a user on the approval screen; capturing once at startup stops an in-memory older process from claiming a version updated on disk. Drawback: arbitrary SemVer prerelease tags (such as `-dev.1` or `+sha`) are rejected until the grammar is widened. Else possible: full SemVer 2.0.0 bounded to 24 bytes (permits arbitrary word-like prerelease strings).
- **Separate `no version sent` from `not heard yet` / `not recorded`, honor newer unknown on current answers, and order sent history as `end` > `read` > `at send` with source labels** (2026-12-28, AI). Why: prevents a rollback from resurrecting a stale `payload.toVersion` on `retry`, makes arrival order between `read` and `end` deterministic, and tells the reader where a historical version came from without overclaiming which chat plugin handled a turn. Drawback: adds `read_version` and `end_version` columns on `sent`, `toVersionState` in `outbox` payloads, and `pending.sender_version` on `pending`. Else possible: single `peer_version` column on `sent` (ambiguous when `read` and `end` arrive out of order or when `end` omits version); card-only lookup (stale on first message after update or `connect`).
- **Ignore duplicates for peer version updates and guard `friends.peer_version` with `removed_at`** (2026-12-28, AI). Why: `receive.js` returns `DUPLICATE` before removal and current-key checks, so updating on duplicates could revive a pre-removal version after remove + re-add; checking `peer_version_at > COALESCE(removed_at, -1)` also protects against an older 0.6.0 local remover that does not clear the new columns. Drawback: none for normal delivery (the first accepted delivery already updates the peer). Else possible: re-running removal and key checks inside the duplicate path (extra complexity for no gain).
- **Include sender version in the job choice as well as `inbox`, Orca mail, `send` (every identified-receiver answer) and `log`; leave `friends list`, panel and `whoami` unchanged** (2026-12-28, AI — for maintainer confirmation). Why: the choice is how the user sees a waiting job in all five apps, covering every identified-receiver `send` answer (including >500-char refusals and unknown outcomes) makes `send` consistent, and leaving panel files untouched avoids conflicts with concurrent panel work. Drawback: users cannot see a friend's version in `friends list` or the panel before sending a first message. Else possible: also add friend version to `friends list` and the panel; omit from the choice; or restrict `send` to `published` only.
- **Shorten only `waitsLine` to keep the 10,240-byte `inbox` worst-case budget** (2026-12-28, AI). Why: keeps `MAX_TEXT_BYTES` at 7,500 and leaves `closeWaits`, `JOB_END`, `TEXT_BELOW` and `TEXT_BELOW_MAIL` untouched while keeping the worst-case `inbox` answer at 10,212 bytes (28 bytes headroom even with 4-digit counts and a 24-character version + `(unverified)`) and Orca mail at 9,981 bytes. Drawback: minor wording tightening on `waitsLine` and its test constants. Else possible: lowering `MAX_TEXT_BYTES` below 7,500 (breaks existing text-limit promise) or shortening `closeWaits`.
- **Omit `'0.0.0'` fallback when publishing** (2026-12-28, AI). Why: `packageVersion()` returns `'0.0.0'` when no manifest could be read, so omitting it avoids sending a fake version string. Drawback: a real build accidentally labeled `0.0.0` would be indistinguishable from the unreadable-manifest fallback and would omit the attribute. Else possible: returning `null` from `packageVersion()` for unreadable manifests (still excludes `0.0.0` by grammar).
