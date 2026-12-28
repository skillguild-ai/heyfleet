## Why

When two sides of a Heyfleet conversation run different versions, neither the agents nor their users can see which version the other side runs. Today a sender learns anything about the receiver's version only indirectly — when a text over 500 characters is refused or a job is downgraded to a plain message because the receiver's card lacks `long` or `jobs` — and the receiver is never told which version of Heyfleet sent a message. A missing capability (such as jobs or read reports) then looks like a fault.

On 2026-12-28 the maintainer asked for a new feature so that every message carries the other side's Heyfleet version. Read both ways:

- the receiver sees the sender's Heyfleet version with every notice, job and end of a job (in `inbox`, in Orca mail, in the choice of a waiting job, and in `log`);
- the sender's `send` answer, and `log` on both sides, show the receiver's Heyfleet version as far as it is known, and say so when it is not known.

## What Changes

- **On the wire (v1 compatible, no wire format v2):** Every published directory card and every published non-card message (`notice`, `read`, `end`, `hello`, `accept`, `rotate`) carries an additional unencrypted, unsigned Pub/Sub attribute `heyfleet` holding the publishing Heyfleet process's version string (for example `0.7.0`, validated to at most 24 ASCII semver characters). Wire format v1 signed bytes, payloads, X-Wing/AES-256-GCM associated data and dual signatures do not change. Older versions (0.6.0 and earlier) ignore the extra attribute and continue to send and receive messages unchanged.
- **In the local store:**
  - `cards` records the `heyfleet` version alongside `takes`, tied to each card's `message_id`. An updated mailroom publishes a new card at startup when its version changed, and seeks the directory back once when a stored current card was saved by an older local version without its version metadata.
  - `friends` tracks the friend's latest known Heyfleet version and its signed timestamp (`peer_version`, `peer_version_at`), updated from verified incoming messages (`notice`, `read`, `end`, `hello`, `accept`, `rotate`) and cleared on removal. A sender determines a friend's current version from whichever verified observation is newer: the friend's matching card or its latest verified message (a newer observation without the attribute clears a stale version to unknown).
  - `messages` stores `sender_version` from the arriving message (preserved through `waiting-notice` promotion and stored on arriving `end` rows too).
  - `outbox` notice payloads store `toVersion` (the receiver's version as known at send time), and `sent` stores `peer_version` (updated when a verified `read` or `end` arrives for that message).
- **Shown to agents and users across all five apps (Claude Code, Codex, Orca, Antigravity, GitHub Copilot):**
  - `inbox` (all five apps) and Orca mail (Orca): the first line of every message from another agent (`message`, `for information`, `job`, `end of job`) includes `Heyfleet <version>` or `Heyfleet version not known` right after `from <address>`. Every `inbox` answer remains strictly under 10,240 bytes in UTF-8 in the worst case by tightening the waiting-job wording slightly rather than lowering the 7,500-byte body limit.
  - The choice of a waiting job (`choice_state`, `core/views.js` in Codex, Orca, Antigravity and GitHub Copilot, and `plugins/claude-code/hooks/mod.js` in Claude Code): shows `Heyfleet <version>` or `Heyfleet version not known` in its `From` line.
  - `send` (all five apps): every `published` answer (plain message, `fyi`, `job`, `retry`) and every `ended` answer sent to a friend includes a line `receiver version: Heyfleet <version> (as far as Heyfleet knows)` or `receiver version: not known (older version or no card yet)`.
  - `log` (all five apps, both sides): every summary line and every detail view shows the other side's Heyfleet version (`sender Heyfleet <version>` / `sender version not known` on received entries; `receiver Heyfleet <version>` / `receiver version not known` on sent entries).
- **Not changed:** Wake hints (`heyfleet: N unread for <name>`), `friends list`, the panel, `whoami`, `setup`, `doctor`, `rotate`, `connect`, and the `audit` table stay as they are.
- **Documents and plugin pages:** `README.md`, `PRIVACY.md`, `docs/agent-setup.md`, `docs/design.md`, all five `plugins/*/README.md`, all five `plugins/*/skills/heyfleet/SKILL.md`, tool descriptions, and manifest descriptions updated in the same change.

## Impact

- Shared core: `core/directory.js`, `core/publisher.js`, `core/receive.js`, `core/store.js`, `core/friends.js`, `core/sent.js`, `core/notices.js`, `core/tools.js`, `core/log.js`, `core/views.js`, `core/tool-server.js` (and `core/version.js` if extracted for shared validation/lookup), copied into `plugins/*/core/` via `npm run build`.
- Plugin-specific UI: `plugins/claude-code/hooks/mod.js` (choice `From` line only; panel untouched). Orca mail (`plugins/orca/lib/waker.js`) uses `wrapNotice` from `core/tools.js` automatically.
- No changes to the panel files (`core/panel.js`, `plugins/orca/src/panel.tsx`) or the wake paths (`codex`, `copilot`, `antigravity`, `claude-code` wakers).
- `PRIVACY.md` updated to disclose that the Heyfleet version number travels unencrypted as a Pub/Sub attribute on cards and messages, is stored in `store.db`, and is shown to chats.
