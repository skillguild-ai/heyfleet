## Why

When Antigravity's mailroom sidecar stops while a wake (`agentapi send-message`) is in flight, the sidecar does not stop the running child or wait (bounded to 5 s) for the wake round before closing `store.db` (issue 148). Codex and Copilot have stopped and reaped in-flight wake children since issue 103, and the spec and design currently restrict that stop-on-close rule to Codex and Copilot only.

This issue also fixes five closely related faults in the Antigravity and Codex plugins: `plugins/antigravity/scripts/run-node.sh` does not prepend `gcloud-dir` to `PATH` (and both it and `sidecars/mailroom/start.sh` depend on `head`/`tr`/relative paths), `plugins/antigravity/scripts/server.js` does not release its transient lease on stdin EOF, the Antigravity and Codex gates call bare `ps` instead of `/bin/ps`, `plugins/codex/scripts/run-node.sh` expands filename patterns in `PATH`, and `antigravity-chat:<chat>` is written by two Antigravity hooks and never read.

## What Changes

- Extend `harness-plugins` requirement "Antigravity plugin in the desktop app only" so a wake stopped when the sidecar stops counts as an uncertain outcome (one line logged, chat told at most once, no hint of its own, notice stays unread for `inbox` and is counted by later hints), matching Codex and Copilot.
- Stop and kill any in-flight `agentapi send-message` child with `SIGKILL` when `startAntigravityWaker.stop()` is called, and have `startAntigravityMailroom.stop()` stop the waker and release the mailroom lease at once, then wait at most 5 s for the round before closing `store.db`.
- Update `docs/design.md` and `plugins/antigravity/README.md` to match (including removing the unused `antigravity-chat:<conversationId>` state key and noting that the Antigravity tool server drains only its own outbox row and releases the lease on stdin EOF).
- Repair `plugins/antigravity/scripts/run-node.sh`, `plugins/antigravity/sidecars/mailroom/start.sh`, `plugins/antigravity/scripts/server.js`, `plugins/antigravity/scripts/gate.js`, `plugins/codex/scripts/gate.js`, `plugins/codex/scripts/run-node.sh`, and Antigravity's `SessionStart` and `PreInvocation` hooks.

## Impact

- `openspec/changes/stop-antigravity-wake-with-the-sidecar/`, `docs/design.md`, and `plugins/antigravity/README.md`.
- `plugins/antigravity/` (`scripts/run-node.sh`, `scripts/server.js`, `scripts/gate.js`, `sidecars/mailroom/start.sh`, `sidecars/mailroom/waker.js`, `sidecars/mailroom/main.js`, `hooks/session-start.js`, `hooks/pre-invocation.js`).
- `plugins/codex/` (`scripts/gate.js`, `scripts/run-node.sh`).
- Does not touch `core/`, `plugins/*/core/`, or `plugins/codex/hooks/hooks.json`.
