## 1. Specification (before code)

- [x] 1.1 Write proposal, design (with Decisions), tasks and spec deltas in `openspec/changes/version-of-other-side/`
- [x] 1.2 Validate with `npm run spec:validate`, commit on branch `version-of-other-side`, and send the plain-words points for review and maintainer approval

## 2. Independent tests (red first, after maintainer's go)

- [ ] 2.1 A separate test author (subagent) writes tests from the issue, this spec and the public interface, with no real timers: version validation and `'0.0.0'` omission; `heyfleet` attribute on cards and messages (and 0.6.0-style messages/cards without it); card refresh on version change and directory re-seek when an older local store saved a card without version; learning and clearing a friend's version from cards and verified messages (and clearing on remove); `inbox` and Orca mail showing `Heyfleet <version>` and `Heyfleet version not known` for messages, `fyi`, jobs and `end`s, plus 10,240-byte worst-case size with a 24-character version; job choice (`choice_state`, MCP App page, Claude Code mod) showing sender version; `send` (published, retry, `ends`) showing receiver version or not known; `log` (summary and detail, both sides) keeping and showing the other side's version (including after friend removal and on legacy stores)
- [ ] 2.2 Run the new tests before the implementation and capture the expected red failures

## 3. Implementation

- [ ] 3.1 Add version validation and store columns (`cards.version`, `friends.peer_version`, `friends.peer_version_at`, `messages.sender_version`, `sent.peer_version`) in `core/store.js` and shared core modules
- [ ] 3.2 Publish and read `heyfleet` attribute on cards (`core/directory.js`, `core/mailroom.js`) and on non-card messages (`core/publisher.js`, `core/receive.js`, `core/friends.js`, `core/sent.js`)
- [ ] 3.3 Show sender and receiver versions in `inbox` / Orca mail, job choice, `send` and `log` (`core/notices.js`, `core/tools.js`, `core/log.js`, `core/views.js`, `core/tool-server.js`, `plugins/claude-code/hooks/mod.js`) while keeping the worst-case `inbox` answer under 10,240 bytes
- [ ] 3.4 Run `npm run build` and commit the updated plugin copies under `plugins/*/core/`
- [ ] 3.5 Bring documents, skills, tool descriptions and plugin pages in line: `README.md`, `PRIVACY.md`, `docs/agent-setup.md`, `docs/design.md`, all five `plugins/*/README.md`, all five `plugins/*/skills/heyfleet/SKILL.md`, manifests' descriptions, and `orca-catalog.json`

## 4. Checks

- [ ] 4.1 Run full `npm test` under `limit 900` and `npm run spec:validate`
- [ ] 4.2 Run hand mutation checks in a scratch copy (at least four distinct breaks in the new logic) and confirm each is caught by a test

## 5. Review, live check and archive

- [ ] 5.1 Answer the review round from a model of another company
- [ ] 5.2 Live check in all five apps (by coordinator or named worker), recording the result and date in `docs/design.md`
- [ ] 5.3 Archive this change as the last commit
