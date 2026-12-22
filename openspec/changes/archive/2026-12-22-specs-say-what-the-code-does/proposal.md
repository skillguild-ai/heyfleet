## Why

A full code-against-spec validation (issue 150, after the code repairs of issues 145–155) found places where the code is right but the specs, `docs/design.md`, or plugin READMEs say something else or omit visible behaviour, plus one unused option (`onIdle`) left over from an unimplemented spec sentence.

## What Changes

- Remove the unused `"idle"` empty-pull report from `message-delivery`, `docs/design.md`, and `core/receive.js` (`onIdle` and its test), and rebuild `plugins/*/core/`.
- Update `secure-messages`, `message-delivery`, `identity-and-friends`, and `harness-plugins` specs via concise scenarios so every visible behaviour in the shipped code is stated accurately (non-integer `lifetime` over MCP, case-insensitive `goog` topic prefix, temporary wait when Google's certs are unreachable, Codex three-tool `PreToolUse` allow, retry staying `"outcome unknown"`, pending-key notices staying refused and applied `rotate` redelivery logging duplicate after confirmation, waiting hellos/accepts before a card arrives, mailroom stop on unreadable or changed config, `node-path`/`gcloud-dir` checks, 60 s live-mailroom wait in `setup`/`rotate`, conflicting fallback flags, interrupted `rotate` recovery, tool server started before setup, and `friends` own-code refusal, 10 s `"queued"`, and repeat `"removed"`).
- Update `docs/design.md` (including arrival check order where lifetime and expiry precede signatures) and the Codex and Copilot plugin READMEs (full list of unknown wake outcomes).
- Add missing automated tests by a separate test author for the scenarios not yet directly covered by existing tests.

## Impact

- OpenSpec change `openspec/changes/specs-say-what-the-code-does/`, `docs/design.md`, `plugins/codex/README.md`, `plugins/copilot/README.md`.
- Removes unused `onIdle` option from `core/receive.js` (and rebuilt `plugins/*/core/receive.js`) and its sole test in `test/core/receive.test.js`. No other production code changes.
- Adds focused unit tests in `test/core/issue-150-spec-proofs.test.js` proving the previously untested scenarios.
