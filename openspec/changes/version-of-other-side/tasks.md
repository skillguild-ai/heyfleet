## 1. Specification (before code)

- [x] 1.1 Write proposal, design (with Decisions), tasks and spec deltas in `openspec/changes/version-of-other-side/`
- [x] 1.2 Validate with `npm run spec:validate`, commit on branch `version-of-other-side`, and send for cross-company review
- [x] 1.3 Address first spec review findings (unverified marking and display-only requirement, rollback and `read`/`end` precedence, pending paths / duplicates / 0.6.0 remover, single narrow grammar and startup capture, proposal disclosures, exact worst-case size measurement), revalidate and commit for second look
- [x] 1.4 Address second spec review blockers and notes (tie `friends.peer_version` to local `removed_at` via `peer_version_removed_at` for peer clock skew, separate `send` answers from `log` entries for >500-char refusals / native `end`s / fallback `fyi` notices / initial post-removal fallback, neutral `no valid version received` vs `no observation recorded` labels and "when valid" card promise, mandatory separate 24-char check, startup version passed across lease acquisitions, legacy null-metadata pending rows and successful-`noteEnd` guard, 24-char size example and `waitsLine` wording), revalidate and commit for third look

## 2. Independent tests (red first, after maintainer's go)

- [ ] 2.1 A separate test author (subagent) writes tests from the issue, this spec and the public interface, with **no real timers** (fixed timestamps and injected clocks only):
  - Single grammar validation (`0.6.0`, `0.7.0-test.1`, `1.0.0-rc.2`, 24-char `9999.9999.9999-alpha.999` accepted; `0.0.0`, `01.2.3`, `1.2.3-a..b`, `1.2.3-verified`, `1.2.3+build.1`, `1.2.3-test.0`, `123456.2.3`, 25-char `9999.9999.9999-alpha.9999`, spaces/brackets/newlines rejected) across cards, messages and manifests, plus startup-only capture passed through subsequent lease acquisitions (disk manifest edit after start and lease loss + re-acquisition do not change published attribute)
  - Cross-version compatibility in **both directions**: old 0.6.0 / 0.5.2 reader (`readCard`, `receiveBatch`) accepting new output on supported kinds, AND new reader accepting old 0.6.0 / 0.5.2 output without `heyfleet`
  - Display-only invariant: absent, replaced, and well-formed implausibly high version (such as `999.999.999`) leave 500-char limit, job downgrade, `end` handling, and explicit start / "From now on always start" decisions unchanged (`takes` alone governs capabilities)
  - Card refresh on version change and single directory re-seek when an older local store saved a current card without version metadata
  - Pending paths, removal, clock skew, duplicates and repeated `end`s: `waiting-hello` / `waiting-accept` before card (keeping raw 4-part `pending.data` unchanged for 0.6.0), `kept-hello` before `addFriend`, `waiting-notice` before friendship, applying version only after verification and matching friendship; old pending rows with `NULL` metadata preserving `not recorded` without clearing a known peer; duplicates ignored for peer updates; repeated `end` updating versions only after a successful `noteEnd`; `remove` + `add` again (both new remover and simulated 0.6.0 remover leaving new columns set), including the peer clock-skew case (pre-removal peer `created` ahead of local `removed_at`, no matching versioned card, followed by a post-re-add observation with an earlier timestamp) and duplicate redelivery
  - Rollback, retry and `read`/`end` precedence with fixed timestamps: newer versionless card or message overrides older known version and is NOT resurrected by `retry`; `retry` live answer vs original `at send` snapshot in `log`; `read` and `end` in both arrival orders, with and without versions (`end` > `read` > `at send` > `not recorded`); `no observation recorded` (no recorded card or verified message) vs `no valid version received` (recorded card or message with omitted, unreadable-manifest, or malformed `heyfleet`)
  - Display across surfaces and `send`/`log` separation: `inbox` and Orca mail showing `Heyfleet <version> (unverified)`, `Heyfleet: no valid version received`, or `Heyfleet version not recorded` on `message`, `fyi`, `job` and `end` (none on reports); worst-case `inbox` and Orca mail byte size under 10,240 with full 24-char `9999.9999.9999-alpha.999` + `(unverified)` and 4-digit counts; job choice (`choice_state`, MCP App page, Claude Code mod) showing the same in `From`; `send` showing `receiver version:` on every identified-receiver answer (`published`, `outcome unknown`, confirmed-friend `not-sent` including >500-char refusal queuing nothing, native `end` updating received job with no sent-notice log entry, fallback `fyi` notice using actual `reply_to` destination for both answer and sent-notice log, and historical fallback on both initial post-removal answer and post-removal `retry`) and omitting it on unidentified answers; `log` (summary and detail, both sides) showing unverified version, source labels and retention after removal
- [ ] 2.2 Run the new tests before the implementation and capture the expected red failures

## 3. Implementation

- [ ] 3.1 Add `core/version.js` (single grammar with separate 24-char check, once-at-startup capture helper, display formatting) and store columns (`cards.version`, `pending.sender_version`, `friends.peer_version`, `friends.peer_version_at`, `friends.peer_version_removed_at`, `messages.sender_version`, `sent.read_version`, `sent.end_version`) in `core/store.js`; enforce the same grammar in `scripts/build.js`
- [ ] 3.2 Publish and read `heyfleet` attribute on cards (`core/directory.js`, `core/mailroom.js` passing startup version across lease acquisitions, `core/setup.js`, `core/rotate.js`) and on non-card messages (`core/publisher.js`, `core/receive.js`, `core/friends.js`, `core/sent.js`) with full pending-path preservation, legacy-null pending handling, duplicate and no-op repeated-`end` ignore, and `peer_version_removed_at` null-safe match
- [ ] 3.3 Show unverified sender and receiver versions in `inbox` / Orca mail, job choice, `send` (all identified-receiver answers, including initial and retry post-removal historical fallback and actual `reply_to` destination for fallback `end` notices) and `log` (`core/notices.js`, `core/tools.js`, `core/log.js`, `core/views.js`, `core/tool-server.js`, `plugins/claude-code/hooks/mod.js`), shortening only `waitsLine` (retaining "jobs from this friend" and tying manual `inbox start` to a yes in words) to keep worst-case `inbox` under 10,240 bytes
- [ ] 3.4 Run `npm run build` and commit the updated plugin copies under `plugins/*/core/`
- [ ] 3.5 Bring documents, skills, tool descriptions and plugin pages in line: `README.md`, `PRIVACY.md`, `docs/agent-setup.md`, `docs/design.md`, all five `plugins/*/README.md`, all five `plugins/*/skills/heyfleet/SKILL.md`, manifests' descriptions, and `orca-catalog.json`

## 4. Checks

- [ ] 4.1 Run full `npm test` under `limit 900` and `npm run spec:validate`
- [ ] 4.2 Run hand mutation checks in a scratch copy (at least four distinct breaks in the new logic) and confirm each is caught by a test

## 5. Review, live check and archive

- [ ] 5.1 Answer the code review round from a model of another company
- [ ] 5.2 Live check in all five apps (by coordinator or named worker), recording the result and date in `docs/design.md`
- [ ] 5.3 Archive this change as the last commit
