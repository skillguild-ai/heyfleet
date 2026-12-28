## 1. Specification (before code)

- [x] 1.1 Write proposal, design (with Decisions), tasks and spec deltas in `openspec/changes/version-of-other-side/`
- [x] 1.2 Validate with `npm run spec:validate`, commit on branch `version-of-other-side`, and send for cross-company review
- [x] 1.3 Address spec review findings (unverified marking and display-only requirement, rollback and `read`/`end` precedence, pending paths / duplicates / 0.6.0 remover, single narrow grammar and startup capture, proposal disclosures, exact worst-case size measurement), revalidate and commit for second look

## 2. Independent tests (red first, after maintainer's go)

- [ ] 2.1 A separate test author (subagent) writes tests from the issue, this spec and the public interface, with **no real timers** (fixed timestamps and injected clocks only):
  - Single grammar validation (`0.6.0`, `0.7.0-test.1`, `1.0.0-rc.2` accepted; `0.0.0`, `01.2.3`, `1.2.3-a..b`, `1.2.3-verified`, `1.2.3+build.1`, `1.2.3-test.0`, `123456.2.3`, >24 chars, spaces/brackets/newlines rejected) across cards, messages and manifests, plus startup-only capture (disk manifest edit after start does not change published attribute)
  - Cross-version compatibility in **both directions**: old 0.6.0 / 0.5.2 reader (`readCard`, `receiveBatch`) accepting new output on supported kinds, AND new reader accepting old 0.6.0 / 0.5.2 output without `heyfleet`
  - Display-only invariant: absent, replaced, and well-formed implausibly high version (such as `999.999.999`) leave 500-char limit, job downgrade, `end` handling, and explicit start / "From now on always start" decisions unchanged (`takes` alone governs capabilities)
  - Card refresh on version change and single directory re-seek when an older local store saved a current card without version metadata
  - Pending paths and removal: `waiting-hello` / `waiting-accept` before card (keeping raw 4-part `pending.data` unchanged for 0.6.0), `kept-hello` before `addFriend`, `waiting-notice` before friendship, applying version only after verification and matching friendship; duplicates ignored for peer updates; `remove` + `add` again (both new remover and simulated 0.6.0 remover leaving new columns set) + redelivery of pre-removal message
  - Rollback, retry and `read`/`end` precedence with fixed timestamps: newer versionless card or message overrides older known version and is NOT resurrected by `retry`; `read` and `end` in both arrival orders, with and without versions (`end` > `read` > `at send` > `not recorded`), plus `not heard yet` vs `no version sent`
  - Display across surfaces: `inbox` and Orca mail showing `Heyfleet <version> (unverified)`, `Heyfleet version not sent`, or `Heyfleet version not recorded` on `message`, `fyi`, `job` and `end` (none on reports); worst-case `inbox` and Orca mail byte size under 10,240 with 24-char version + `(unverified)` and 4-digit counts; job choice (`choice_state`, MCP App page, Claude Code mod) showing the same in `From`; `send` showing `receiver version:` on every identified-receiver answer (`published`, `outcome unknown`, identified-friend `not-sent` including >500-char refusal, `ends` sent to friend) and omitting it on unidentified answers; `log` (summary and detail, both sides) showing unverified version, source labels and retention after removal
- [ ] 2.2 Run the new tests before the implementation and capture the expected red failures

## 3. Implementation

- [ ] 3.1 Add `core/version.js` (single grammar, once-at-startup capture helper, display formatting) and store columns (`cards.version`, `pending.sender_version`, `friends.peer_version`, `friends.peer_version_at`, `messages.sender_version`, `sent.read_version`, `sent.end_version`) in `core/store.js`; enforce the same grammar in `scripts/build.js`
- [ ] 3.2 Publish and read `heyfleet` attribute on cards (`core/directory.js`, `core/mailroom.js`, `core/setup.js`, `core/rotate.js`) and on non-card messages (`core/publisher.js`, `core/receive.js`, `core/friends.js`, `core/sent.js`) with full pending-path preservation, duplicate ignore, and `removed_at` guard
- [ ] 3.3 Show unverified sender and receiver versions in `inbox` / Orca mail, job choice, `send` (all identified-receiver answers) and `log` (`core/notices.js`, `core/tools.js`, `core/log.js`, `core/views.js`, `core/tool-server.js`, `plugins/claude-code/hooks/mod.js`), shortening only `waitsLine` to keep worst-case `inbox` under 10,240 bytes
- [ ] 3.4 Run `npm run build` and commit the updated plugin copies under `plugins/*/core/`
- [ ] 3.5 Bring documents, skills, tool descriptions and plugin pages in line: `README.md`, `PRIVACY.md`, `docs/agent-setup.md`, `docs/design.md`, all five `plugins/*/README.md`, all five `plugins/*/skills/heyfleet/SKILL.md`, manifests' descriptions, and `orca-catalog.json`

## 4. Checks

- [ ] 4.1 Run full `npm test` under `limit 900` and `npm run spec:validate`
- [ ] 4.2 Run hand mutation checks in a scratch copy (at least four distinct breaks in the new logic) and confirm each is caught by a test

## 5. Review, live check and archive

- [ ] 5.1 Answer the code review round from a model of another company
- [ ] 5.2 Live check in all five apps (by coordinator or named worker), recording the result and date in `docs/design.md`
- [ ] 5.3 Archive this change as the last commit
