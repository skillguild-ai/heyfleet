## ADDED Requirements

### Requirement: Codex records the opaque submission ID of a queued wake line

When `codex queue` exits 0 printing `Queued message <id> for thread <thread_id>.` for that chat and the same lease generation settles that still-pending, unstarted line, the plugin SHALL store only that opaque ID on `codex-wake-chat:<chat>` with no notice text. It SHALL write nothing on lease loss, record no ID if already started, keep unmatched stdout queued without an ID, and clear the ID on attempt, start, withdrawal, clear, or sweep.

#### Scenario: Queued wake records its opaque submission ID

- **WHEN** `codex queue` exits 0 for a chat printing `Queued message <id> for thread <thread_id>.` matching that chat, and the same lease generation settles that still-pending, unstarted line
- **THEN** the plugin SHALL store only that opaque `<id>` on the line record in `codex-wake-chat:<chat>` with no notice text, and SHALL remove it when the line's single withdrawal attempt runs or when the line starts, is withdrawn, clears, or is swept

#### Scenario: Lease change or early start suppresses ID capture

- **WHEN** `codex queue` exits 0 with a matching submission ID, either after another mailroom took over the lease during the queue or after `promptSeen` already marked that pending line started (including while unread notice IDs remain on it)
- **THEN** on lease takeover the old round SHALL write nothing more to the store, and on an early start settlement SHALL NOT store a submission ID on that already-started line

#### Scenario: Queued wake without a parseable matching ID still succeeds

- **WHEN** `codex queue` exits 0 for a chat, but stdout omits `Queued message <id> for thread <thread_id>.`, has no non-empty ID, or names a different thread ID
- **THEN** the wake SHALL still count as queued without a submission ID, no error SHALL be logged, and if the line later starts with nothing unread the prompt hook SHALL stop it before the model runs

### Requirement: Codex mailroom withdraws read wake lines in the background

When a chat with an unstarted, non-lost wake line holding an ID has 0 unread notices (`inbox` or sweep), the active Codex mailroom under its lease SHALL make at most one background withdrawal attempt per tracked ID (initial and retry alike) and clear each ID with no delete loop, never running in hooks, blocking `inbox`, or adding to `hooks.json`. A `{ deleted: true }` committed under the same lease SHALL end that line's wait; unrecorded deletes never repeat.

#### Scenario: Notice read mid-turn withdraws only Heyfleet's queued wake

- **WHEN** a notice arrives during a running Codex turn, `codex queue` records Heyfleet's submission ID while a user-queued message also waits on that thread, and the chat reads all unread notices via `inbox`
- **THEN** `inbox` SHALL return without waiting for withdrawal, the active Codex mailroom under its lease SHALL make one background attempt to delete only Heyfleet's submission ID, the user-queued message SHALL remain untouched, and when `{ deleted: true }` is committed under that same lease generation the withdrawn line SHALL be removed so a subsequent notice queues in the next round

#### Scenario: Multiple Heyfleet wake lines withdraw cleanly without touching user items

- **WHEN** a Codex chat carries tracked submission IDs for both an initial wake line and its 5-minute retry line (`Again.`) alongside a user-queued message, and unread notices reach 0
- **THEN** the active Codex mailroom SHALL recheck eligibility before each dispatch, attempt to delete each eligible Heyfleet submission ID once in the background, clear each ID so no retry loop occurs, remove each line whose `{ deleted: true }` result is committed under that same lease generation, and leave the user-queued message untouched

#### Scenario: Partial read does not withdraw the waiting wake line

- **WHEN** a Codex chat has two unread notices with a waiting wake line carrying a tracked submission ID, and the chat calls `inbox` once leaving one notice unread
- **THEN** the mailroom SHALL NOT withdraw that submission ID while unread notices remain, and SHALL withdraw it once the remaining unread notices reach 0

#### Scenario: Sweep withdraws when unread reaches zero without inbox

- **WHEN** a Codex chat has an unstarted, non-lost wake line carrying a tracked submission ID and a sweep or per-dispatch eligibility check finds 0 unread notices because notices expired, their sender was removed, or the chat lost its name
- **THEN** the active Codex mailroom under its lease SHALL clear that line's submission ID and stale notice IDs, make one background withdrawal attempt for that submission ID, and remove that withdrawn line when `{ deleted: true }` is committed under that same lease generation

#### Scenario: Already-started wake line triggers no withdrawal

- **WHEN** a queued wake line starts a turn in an idle Codex chat, the prompt hook marks that line started, and the chat then reads all unread notices via `inbox`
- **THEN** the mailroom SHALL NOT spawn `codex app-server` or attempt `thread/queue/delete` for that started line

#### Scenario: Lease loss or mailroom stop halts withdrawal cleanly

- **WHEN** the active Codex mailroom loses its lease generation (including takeover while `codex app-server` awaits `initialize` or standby yield) or stops before or during a background withdrawal attempt
- **THEN** it SHALL cancel any in-flight `codex app-server` child via its per-round lease/stop signal, terminate and reap that child with `SIGKILL`, send no `thread/queue/delete` after observed lease loss, start no new withdrawal, write nothing to the store after lease loss, and enter no retry loop

#### Scenario: Zero new Codex hooks

- **WHEN** this change is applied to the Codex plugin
- **THEN** `plugins/codex/hooks/hooks.json` SHALL remain unchanged with only the existing three hooks (`UserPromptSubmit`, `PreToolUse`, and `PostToolUse`)

### Requirement: Codex wake withdrawal calls only bundled app-server safely

Each withdrawal attempt SHALL invoke only the Codex app's bundled `codex app-server` over stdio with no shell and a hard kill timeout (`initialize` with `experimentalApi: true`, `initialized`, `thread/queue/delete` for only `{ threadId, queuedSubmissionId }`), rechecking the lease before delete and aborting on lease loss or stop. It SHALL skip if a local daemon socket exists, never open `queue_1.sqlite` directly, and never touch other queued items.

#### Scenario: Local app-server daemon socket skips stdio withdrawal

- **WHEN** a Codex chat reaches 0 unread notices with a tracked submission ID while the local Codex app-server control socket path exists under the resolved Codex home
- **THEN** the mailroom SHALL skip spawning stdio `codex app-server`, SHALL clear the tracked submission ID so it does not loop, SHALL log no wake error, and SHALL leave the existing `UserPromptSubmit` block as fallback

#### Scenario: Non-bundled executable or direct queue database access is forbidden

- **WHEN** the Codex mailroom evaluates a withdrawal attempt
- **THEN** it SHALL refuse to spawn any executable other than the Codex app's bundled `codex`, SHALL run without a shell under a hard timeout with `SIGKILL`, SHALL pass only that chat's `{ threadId, queuedSubmissionId }`, and SHALL never open `queue_1.sqlite` directly

### Requirement: Codex wake withdrawal falls back silently to the prompt hook

If `codex queue` printed no matching ID, a local daemon socket skipped withdrawal, or `thread/queue/delete` is unsupported, fails, times out, loses its reply or lease before commit, or returns `{ deleted: false }`, the plugin SHALL fail silently with no wake error logged and no retry loop. `UserPromptSubmit` SHALL remain the fallback on every path, and an unrecorded delete MAY delay a later notice without a tool call until its 5-minute retry.

#### Scenario: Delete racing with turn-end pop completes cleanly

- **WHEN** a background withdrawal calls `thread/queue/delete` for a tracked submission ID and Codex returns `{ deleted: false }` because the item was already popped at turn end or removed
- **THEN** the mailroom SHALL clear that submission ID with no retry and no wake error logged, and SHALL keep the line record without an ID so the prompt hook still matches queue order and blocks the stale wake if it starts

#### Scenario: Unsupported, failing, or timed-out delete falls back silently

- **WHEN** `thread/queue/delete` returns a JSON-RPC error (such as unsupported method or missing `experimentalApi`), `codex app-server` fails to spawn or exits with malformed output, or the call hits its hard timeout and is killed with `SIGKILL`
- **THEN** the mailroom SHALL clear the tracked submission ID with no retry loop and no wake error logged (and no `codex-untold:*` row written), and if that queued wake line later starts with nothing unread the existing `UserPromptSubmit` hook SHALL stop it before the model runs

#### Scenario: Unrecorded deletion after takeover or lost reply does not repeat delete

- **WHEN** `thread/queue/delete` deletes line A in Codex, but either a lease takeover prevents the local removal commit or the reply is lost, and notice B later arrives for that chat with no further tool call or chat opening
- **THEN** no second `thread/queue/delete` SHALL be sent, no wake error SHALL be logged, and B SHALL stay unread in the inbox and MAY be attached to A's retained record until its 5-minute retry (or expiry)
