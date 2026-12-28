## What Heyfleet knows today (checked 2026-12-28)

- **Own version:** `packageVersion()` in `core/tool-server.js` reads `version` from the plugin manifest (`../plugin.json`, `../.claude-plugin/plugin.json`, `../orca-plugin.json`) or `../package.json`, kept in sync by `scripts/build.js` (0.6.0 today), falling back to `'0.0.0'`.
- **What a sender knows of the receiver:** Only two capability flags from the `takes` Pub/Sub attribute on directory cards (`long,jobs`, added in 0.6.0, stored in `cards.takes` prefixed with `card.messageId`), plus `friends.reports_reading` (set to 1 once a `read` arrives from that friend). No Heyfleet version number is published on cards or stored anywhere. `send` only mentions the receiver's version indirectly when refusing a body over 500 characters (`!takesLong`) or downgrading a job (`!takesJobs`).
- **What a received notice carries:** Pub/Sub attributes `{ v: '1', k: 'notice', to: '<id>' }` (`v` is wire format version, not Heyfleet version) and sealed wire v1 signed bytes (`fromBot`, `toBot`, `toChat`, `replyTo`, `wake`, `body`). No Heyfleet software version is carried on any wire kind. `messages` has no version column; `wrapNotice` and the job choice show no version.
- **What `log` keeps:** Received entries read `messages`; sent entries read `outbox` payloads (`toAddress`, `fromAddress`, `body`, etc.) joined with `sent`. Neither side stores or displays the other side's Heyfleet version. `log` only infers from `takesJobs` whether a friend can report the end of a sent job.

## How it works

### Version format and own version

- A valid Heyfleet version string matches `/^[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}(?:-[0-9A-Za-z.-]{1,20})?$/` with total length at most 24 characters, and is not `'0.0.0'` (which `packageVersion()` uses only when no manifest can be read).
- Because it allows only ASCII digits, letters, `.` and `-` and at most 24 characters, a version string can never contain spaces, brackets, line breaks, or control characters, cannot spoof `[heyfleet notice` or `[heyfleet report` lines, and has a strict byte bound for the 10,240-byte `inbox` answer limit.
- Any missing, empty, `'0.0.0'`, or malformed `heyfleet` attribute on an incoming card or message is ignored and treated as `null` (not known); it never refuses the message.

### On the wire (Pub/Sub attributes, wire format v1 unchanged)

- **Cards (`core/directory.js`):** `makeCard` includes `heyfleet: <version>` in Pub/Sub `attributes` alongside `v: '1'`, `k: 'card'`, `takes: 'long,jobs'` (omitted if own version is not valid). `readCard` parses and validates `attributes.heyfleet` into `card.version` (`string | null`).
- **All non-card messages (`core/publisher.js`):** `sealFramed` includes `heyfleet: <version>` in Pub/Sub `attributes` alongside `v: '1'`, `k: kind`, `to: idText(to.id)` (omitted if own version is not valid). `core/seal.js` associated data remains `heyfleet/1 ‖ v ‖ k ‖ to` only, and `core/wire.js` signed bytes and `unframe` 4-part framing remain unchanged.
- **Compatibility with older versions (0.6.0 and earlier):**
  - Older receivers check only `v`, `k`, `to` in `verifyMessage` (and `v`, `k`, absence of `to` in `readCard`) and ignore unknown Pub/Sub attributes. Every message and card from this version is accepted and displayed identically to today on 0.6.0 and earlier.
  - Older senders omit `heyfleet`. Receivers of this version accept them normally and record `null` (shown as not known).

### In `store.db` (`core/store.js`, `core/directory.js`, `core/friends.js`, `core/receive.js`, `core/sent.js`)

New nullable columns added via `ADDED_COLUMNS` in `core/store.js`:

- `cards.version TEXT`: stores `"${card.messageId} ${card.version ?? ''}"` (same pattern as `cards.takes`).
  - If an older local program overwrites `cards.data` with a newer card without updating `cards.version`, the prefix does not match `card.messageId`, so the stale value is ignored and `missesWords` (extended to check `cards.version` too) triggers one directory seek-back at the next mailroom startup.
  - `state['card-published']` also records `version`, so `refreshCard` publishes a fresh card immediately on startup after an update.
- `friends.peer_version TEXT`, `friends.peer_version_at INTEGER`: updated inside `receive.js` whenever a verified message (`notice`, `read`, `end`, `hello`, `accept`, `rotate`) is committed from that peer (including on promotion of a `waiting-notice` and on a duplicate if not yet recorded, only when `m.created >= COALESCE(peer_version_at, -1)` so older redeliveries never overwrite newer observations). A newer verified message without `heyfleet` sets `peer_version = NULL` at `m.created`, clearing a stale version after a rollback. Cleared to `NULL` by `removeFriend`.
- **Resolving a friend's current version (`peerVersion(store, peerId)`):**
  - Reads the friend's matching card (`cards.data` code equals `friends.code`, and `cards.version` starts with `${card.messageId} `) with timestamp `card.created`, and `friends.peer_version` with timestamp `friends.peer_version_at`.
  - Picks the observation with the newer signed creation timestamp (`card.created` vs `peer_version_at`, both from that peer's own clock; on a tie, prefers a non-null version, or the card). If neither exists or the winning observation has no version, returns `null` (not known).
- `messages.sender_version TEXT`: populated from the arriving message's validated `heyfleet` attribute when storing a `notice`, a promoted `waiting-notice` (carried in `pending.data`), or an `end` (`end-<jobId>`). Existing rows from before this update have `NULL`.
- `outbox.payload.toVersion`: recorded by `send` (`writeNoticeIn`) as `peerVersion(store, friend.id)` at send time (`string | null`), strictly for local `log` and `send` (never placed on the wire).
- `sent.peer_version TEXT`: updated in `noteRead` (when `peer_version IS NULL` and the `read` carries a valid version) and in `noteEnd` (when the `end` carries a valid version), recording the version that actually read or ended that sent message.

### What is shown where (all five apps)

- **`inbox` (all 5 apps) and Orca mail (Orca) (`wrapNotice` in `core/tools.js`):**
  - First line of every `message`, `for information`, `job`, and `end of job`:
    - Known: `[heyfleet notice — message <id>, from <addr>, Heyfleet <version>, ...]`
    - Not known: `[heyfleet notice — message <id>, from <addr>, Heyfleet version not known, ...]`
  - Placed right after `from <addr>, ` so it unambiguously names the sender's version (even when `reply to` is a third app or `for` names another addressee) and preserves `, from <addr>, ` matching.
  - Reports of Heyfleet itself (`[heyfleet report — ...]`) have no other side and carry no version.
  - **10,240-byte worst-case budget (`MAX_ANSWER_BYTES`):** Measured before this change on 2026-12-28, the worst-case waiting-job answer (7,500 bytes of 441 quoted lines, 320-byte account, longest 32-char address parts, failed login, 100 waiting, 100 open jobs, words fallback) was 10,226 bytes (14 bytes of headroom). Adding `, Heyfleet <24-char version>` adds up to 35 bytes. To keep every answer strictly under 10,240 bytes without lowering the 7,500-byte body limit, tighten `ASK_IN_WORDS` and `closeWaits` slightly (saving ~45 bytes while keeping every required meaning intact) and verify the worst case with a 24-character version string in tests.
- **Job choice (`choiceOf` in `core/tools.js`, `core/views.js`, `plugins/claude-code/hooks/mod.js`):**
  - `choice_state` adds `senderVersion: row.sender_version ?? null`.
  - `From` line appends ` · Heyfleet <version>` when known, or ` · Heyfleet version not known` when `null`, in both the MCP App page (Codex, Orca, Antigravity, GitHub Copilot) and the Claude Code mod.
- **`send` answer (`core/tools.js`):**
  - On `published` (plain notice, `fyi`, `job`, `retry`): adds one line before `id: <messageId>`:
    - Known: `receiver version: Heyfleet <version> (as far as Heyfleet knows)`
    - Not known: `receiver version: not known (older version or no card yet)`
  - Resolved from `sent.peer_version` (if this message already got a versioned `read`/`end`), else current `peerVersion(store, toId)` (if still a friend), else `payload.toVersion`, else `null`.
  - On `send` with `ends` when sent as `end` to a friend: appends the same `receiver version:` line. When falling back to an `fyi` notice for an older version, `sendResult` already includes it.
- **`log` (`core/log.js`):**
  - Received entry version: `row.sender_version ?? null`.
  - Sent entry version: `sentRow?.peer_version ?? payload.toVersion ?? null` (never retroactively overwritten by later upgrades of that friend, and retained if the friend is removed).
  - Summary line status list: `sender Heyfleet <version>` / `sender version not known` (received), `receiver Heyfleet <version>` / `receiver version not known` (sent).
  - Detail view (`log` with `id`): `sender version: Heyfleet <version>` / `sender version: not known` (received), `receiver version: Heyfleet <version>` / `receiver version: not known` (sent).

## Where a version can be stale or wrong, and how "not known" works

1. **Other side updated since its last card or message:** Until the updated app opens and publishes its new card (at startup) or sends a message, this side shows the previously recorded version for `send` (hence the wording "as far as Heyfleet knows"). Once a `read`, `end`, or new card arrives, it updates.
2. **Other side stepped back to an older version (0.6.0 or earlier):** Version 0.6.0 does not check a `version` field in `state['card-published']`, so if it starts within 24 hours of a card published by a newer version with the same `takes`, it may not republish its card for up to 24 hours. However, as soon as the older version sends any verified message (`notice`, `read`, `end`) or its next 24-hour card without `heyfleet`, the newer timestamp clears this side's stored version to `null` (not known).
3. **Two processes for one identity running different versions:**
   - The global `heyfleet` CLI (`setup` / `rotate`) reads `package.json`, while each app's plugin reads its own installed manifest. If one was updated before the other, cards or messages carry whichever process published them.
   - For GitHub Copilot, the Orca plugin's Copilot mailroom (`plugins/orca/bin/copilot.js`) uses the Orca plugin's copy of `core/` and manifest, while a Copilot chat's tool server uses the Copilot plugin's manifest; if those two plugins are at different versions, the published version reflects whichever mailroom held the lease.
   - An already-open app whose plugin files were updated on disk keeps running its old version in memory until restarted.
4. **Connected locally before cards arrive (`friends connect` / `heyfleet connect`):** No card has been pulled yet, so `send` honestly reports `not known (older version or no card yet)` until a card or verified message arrives from that app.
5. **Peer clock set back:** Because card vs message recency compares the peer's own signed `created` timestamps, if a peer's system clock is set back across an upgrade, the older timestamp temporarily loses until its clock advances.
6. **Unsigned attribute:** Like `takes` on cards, `heyfleet` is not signed or encrypted; it grants no permission and affects no security check.
7. **How Heyfleet tells "not known":** Heyfleet never guesses a version number from `takes` (`long,jobs`) or `reports_reading`. Whenever no valid `heyfleet` attribute was observed (older version 0.6.0 or earlier, no card or message received yet, or a message stored before this update), the stored value is `NULL` and displayed explicitly as `not known` / `Heyfleet version not known`.

## Decisions

- **Carry version as an unsigned Pub/Sub attribute `heyfleet` on cards and messages, not wire format v2** (2026-12-28, AI — for maintainer confirmation). Why: stays 100% compatible with 0.6.0 and earlier without per-peer wire negotiation, avoids duplicating all 7 wire kinds and encoding fixtures, and matches the `takes` pattern already used on cards since 0.6.0. Drawback: the Heyfleet version string is visible to Google (and anyone with access to the GCP project) unencrypted on messages as well as cards, and is not covered by the message signatures; mitigated by documenting it in `PRIVACY.md`, strictly validating the string format, and never using it for trust or permission decisions. Else possible: wire format v2 (signed and sealed inside every payload), or card-only (stale or missing on first messages after an update or `connect`).
- **Learn a friend's version from both cards and verified messages, newest signed `created` wins, and never guess a version number from `takes`** (2026-12-28, AI). Why: learning from `notice`/`read`/`end`/`hello`/`accept`/`rotate` eliminates staleness right after `connect` or an update before the directory catches up, and clears a stale version after a rollback to 0.6.0 as soon as a versionless message or card arrives; refusing to guess "0.6.0" from `takes: long,jobs` avoids printing a fabricated version. Drawback: adds two nullable columns on `friends` and depends on the peer's own clock being monotonic across updates. Else possible: card-only lookup (simpler, but slower to update and misses `connect` before card pull); inferring `<= 0.5.2` or `0.6.x` from `takes` (risks wrong labels).
- **Show sender version in the job choice as well as `inbox`, Orca mail, `send` and `log`; leave `friends list`, panel and `whoami` unchanged** (2026-12-28, AI — for maintainer confirmation). Why: the choice is how the user reads a waiting job directly in the chat across all five apps, whereas `friends list`, the panel and `whoami` are outside messages and leaving the panel untouched avoids conflicts with concurrent panel work. Drawback: users cannot see a friend's version in `friends list` or the panel before sending a first message. Else possible: also add version to `friends list` and the panel; or omit it from the choice too.
- **Tighten waiting-job wrapper wording slightly to keep the 10,240-byte `inbox` worst-case budget** (2026-12-28, AI). Why: the existing worst-case `inbox` answer is 10,226 bytes (only 14 bytes of headroom); shortening `ASK_IN_WORDS` and `closeWaits` by ~45 bytes preserves the 7,500-byte body limit and every required meaning while accommodating a 24-character version string. Drawback: minor wording adjustment to the fallback waiting-job prompt line and its test constants. Else possible: lowering `MAX_TEXT_BYTES` below 7,500 (breaks existing text-limit promise).
- **Omit `'0.0.0'` fallback when publishing** (2026-12-28, AI). Why: `packageVersion()` returns `'0.0.0'` only when no manifest could be read; omitting the attribute lets the other side report "not known" honestly instead of printing a fake `0.0.0`. Drawback: none. Else possible: sending `'0.0.0'`.
