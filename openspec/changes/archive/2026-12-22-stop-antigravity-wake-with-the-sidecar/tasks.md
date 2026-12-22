## 1. Spec and docs

- [x] 1.1 Create `openspec/changes/stop-antigravity-wake-with-the-sidecar/` with `proposal.md`, `tasks.md`, and `specs/harness-plugins/spec.md`
- [x] 1.2 Update `docs/design.md` for Antigravity sidecar wake stop, tool-server stdin EOF lease release, `run-node.sh` reading `gcloud-dir`, and removal of `antigravity-chat:<conversationId>`
- [x] 1.3 Update `plugins/antigravity/README.md` (tool server drains only the row of its own call, `run-node.sh` reads `gcloud-dir`, `SessionStart` no longer writes `state`)

## 2. Independent tests (red first)

- [x] 2.1 Write public interface (`interface.md`) and have a separate test author write failing tests for all six points of issue 148
- [x] 2.2 Run the new tests and confirm clean red failures before writing production code

## 3. Implementation

- [x] 3.1 Update `plugins/antigravity/scripts/run-node.sh` and `plugins/antigravity/sidecars/mailroom/start.sh` to match Copilot's `run-node.sh` (`gcloud-dir`, no `head`/`tr`, absolute paths only, empty-`PATH` safe, no trailing colon)
- [x] 3.2 Release the transient lease on stdin EOF in `plugins/antigravity/scripts/server.js`
- [x] 3.3 Abort and kill in-flight wakes with `SIGKILL` in `plugins/antigravity/sidecars/mailroom/waker.js`; in `plugins/antigravity/sidecars/mailroom/main.js`, stop the waker and release the mailroom lease at once, then wait at most 5 s for the round before closing `store.db`
- [x] 3.4 Call `/bin/ps` in `plugins/antigravity/scripts/gate.js` and `plugins/codex/scripts/gate.js`
- [x] 3.5 Fix glob expansion and `[ -f ]` / `${PATH:-}` in `plugins/codex/scripts/run-node.sh`
- [x] 3.6 Remove `antigravity-chat:<chat>` writes from `plugins/antigravity/hooks/session-start.js` and `plugins/antigravity/hooks/pre-invocation.js`

## 4. Verification and mutation check

- [x] 4.1 Verify affected tests and `npm run spec:validate` pass
- [x] 4.2 Run hand mutation checks in a scratch copy (at least four meaningful breaks) and verify each is caught by tests
- [x] 4.3 Archive `openspec/changes/stop-antigravity-wake-with-the-sidecar/` as the last commit after review
