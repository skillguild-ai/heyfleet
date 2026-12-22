## Why

The five harness skills (`plugins/*/skills/agent-msg/SKILL.md`), plugin manifests, READMEs, and the Copilot `send`/waker fallback text drifted apart as each harness was built (issue 139, findings A29, B5, C3, C5–C10, C16, C20, C21). Missing or outdated rules can cause agents to expect a next-turn hint on Orca or Copilot, bounce thank-you replies back and forth, touch `~/.agent-msg` in Codex, ignore a user-supplied `reply_to`, miss key-rotation confirmation or `agent-msg connect`, or delete a live-folder checkout.

## What Changes

- Align all five plugin skills on the six shared rules: what `wake` off means for each receiver, no thank-you replies, using an already-given `reply_to`, "add, remove or confirm" a friend only with the user's code, `agent-msg connect` for one-machine apps (owner-run in a terminal, not by an agent), and never reading or changing `~/.agent-msg`. Keep harness-specific openings, descriptions, Orca mail, and Copilot unload limits intact.
- Correct Copilot's wake-on `send` answer in `core/tools.js` (and built `plugins/*/core/tools.js`) and the definite-failure log line in `plugins/copilot/scripts/waker.js` from "next turn or inbox" to "next session start or inbox".
- Name GitHub Copilot in the four plugin manifests that omitted it (`claude-code`, `codex`, `orca`, `antigravity`).
- Update the root and plugin READMEs on live-folder retention, `agent-msg connect`, removing Antigravity's spike 21/30 cleanup step, and clarifying that setup tells rather than asks for Antigravity's `friends` grant.
- Add a test holding the shared rules in all five skills and the corrected texts, and update the two old tests (`test/core/copilot-core.test.js`, `test/plugins/antigravity/layout.test.js`).

## Impact

- Specs (`harness-plugins` and `message-delivery`), `docs/design.md`, `core/tools.js` + `plugins/*/core/tools.js`, `plugins/copilot/scripts/waker.js`, the five skills, four plugin manifests, six READMEs, and tests.
- No wire format, storage schema, or setup/topic behaviour changes.
