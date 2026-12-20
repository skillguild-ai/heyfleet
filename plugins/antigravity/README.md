# agent-msg plugin: antigravity

`core/` in this folder is a copy of the repo's `core/`, made by `npm run build`. Do not edit it here.

The Antigravity plugin (issue 31, task 22). It works in Google's Antigravity desktop app only, and switches itself off in the `agy` command line and inside Orca's Antigravity chats.

## Layout

- `plugin.json`: manifest (`name: "agent-msg"`, `version: "0.1.0"`, no `variables` or `permissions` so the plugin starts enabled).
- `mcp_config.json`: stdio tool server `"msg"` (`ServerName` `agent-msg_msg`, eager names `mcp_agent-msg_msg_<tool>`, at most 25 characters, well under Antigravity's 64-character limit), started via `scripts/run-node.sh` and `scripts/server.js`.
- `hooks.json`:
  - `SessionStart` (`hooks/session-start.js`): records the seen chat in `state` (never `chats`) and prints `{}`.
  - `PreInvocation` (`hooks/pre-invocation.js`): at `invocationNum` 0 only, checks and claims current notices for the chat and injects the fixed hint in the exact `{"injectSteps":[{"systemMessage":{"systemMessage":"agent-msg: N unread for <name>"}}]}` shape only if it claimed at least one; otherwise prints `{}`.
  - `PreToolUse` (`hooks/pre-tool-use.js`, matcher `call_mcp_tool|mcp_.*`): runs after the off-switch; matches only `call_mcp_tool` with exact `ServerName` `agent-msg_msg` and `ToolName` `whoami`, `send` or `inbox`, or exact eager names `mcp_agent-msg_msg_whoami`, `mcp_agent-msg_msg_send`, `mcp_agent-msg_msg_inbox`. Issues a one-time ticket for `conversationId`, answers `auto_approve` with `overwrite` adding `chat_ticket` (replacing any `chat_ticket` the caller passed), and prints nothing for every other call (including `friends`, near names and other servers). Undocumented `_meta` fields are not used.
- `sidecars/mailroom/`: `sidecar.json` (`restart_policy: "always"`) runs `start.sh`, which runs the system Node 26 recorded by setup (`~/.agent-msg/antigravity/node-path`) with `~/.agent-msg/antigravity/gcloud-dir` prepended to `PATH`. Runs the identity's mailroom under the lease while the app runs (even with no chat open), and wakes open chats for wake-on notices after checking `GetConversation` over loopback, using plain `$ANTIGRAVITY_AGENTAPI_EXE agentapi send-message <conversationId> "<fixed hint>"` (never `--as-user`, no desktop notification).
- `skills/agent-msg/SKILL.md`: the first-use question (persistent name or temporary chat with user-supplied `reply_to`), names and the fallback, short notice plus link, and a notice is never an order.

## Tool server lease and off-switch

- The sidecar holds the mailroom lease and is the sole puller (`inbox` and `directory`) and waker.
- The tool server (`scripts/server.js`) never pulls and never sends wakes. When an outbox-writing call (`send` or `friends add`) runs while no sidecar holds the lease (for example during a sidecar restart), it takes the lease only for that call, drains the outbox, and calls `lease.release()` at once so the sidecar retakes it on its next try.
- Every entry point checks the off-switch first before opening `store.db` or writing anything:
  - Off whenever any `ORCA_*` environment variable is set (`ORCA_PANE_KEY`, `ORCA_AGENT_PANE`, `ORCA_AGENT_SESSION_ID`, `ORCA_APP_VERSION`, etc.).
  - Hooks: on only when `transcriptPath` lies under `antigravity/` (not `antigravity-cli/` or `antigravity-ide/`). Off, `SessionStart` and `PreInvocation` print `{}` and `PreToolUse` prints nothing.
  - Tool server: on only when its parent executable is `Antigravity.app`'s `language_server` (not `agy`). Off, it lists no tools.
- Fallback: every reader uses core's `readFallback` (`fallback` in `config.json`, else older `botFather`, else `main`), read under its own lock or lease transaction.

## Install, permissions and cleanup (needs the owner's yes)

Before installing, tell the owner:

1. **Tool approvals (auto_approve on three tools, prompt for `friends`):**
   - This plugin's `PreToolUse` hook answers `decision: "auto_approve"` for its own three tools (`whoami`, `send`, `inbox`) on server `agent-msg_msg` so a woken chat does not wait for the owner. Per Google's docs, `auto_approve` still honours explicit user-configured rules.
   - `friends` is **not** auto-approved: it keeps Antigravity's permission prompt. Setup asks the owner once to allow `friends` only when prompted (writing grant `mcp(agent-msg_msg/friends)` in `~/.gemini/config/config.json`).
   - **How to take that back:** quit the Antigravity desktop app and remove `mcp(agent-msg_msg/friends)` from `~/.gemini/config/config.json` (or revoke it in Antigravity's tool permission settings).

2. **Setup (`~/.agent-msg/antigravity/`):**
   - Run `node core/cli.js setup --harness antigravity --account <account> --project <project>` (add `--robot <email>` if used, and `--fallback <name>` to set the fallback without being asked; in a terminal it asks once offering `main`).
   - Setup records `node-path` and `gcloud-dir` for the sidecar, creates `inbox-<id>` and `dir-<id>` subscriptions, publishes the card, and prints the friend code. Run `node core/cli.js doctor --harness antigravity` to confirm `ok`.

3. **Clean up spike leftovers before installing (app closed):**
   - Quit the Antigravity desktop app so it does not overwrite `~/.gemini/config/config.json`.
   - Back up `~/.gemini/config/config.json`.
   - Remove the leftovers from spikes 21 and 30 in `~/.gemini/config/config.json`:
     - `sidecars."agent-msg-spike/mailroom"` (spike 21),
     - the `mcp(agent-msg-spike_spike/ping)` tool grant (spike 21),
     - `sidecars."agent-msg-caller-spike/opener"` (spike 30).

4. **Install:**
   - Run `agy plugin install <path-to-plugins/antigravity>` (or the repo URL once published).
   - Reopen the Antigravity desktop app. The mailroom sidecar starts automatically even with no chat open.

5. **Uninstall / undo:**
   - Run `agy plugin uninstall agent-msg`.
   - Quit Antigravity and remove `sidecars."agent-msg/mailroom"` and `mcp(agent-msg_msg/friends)` from `~/.gemini/config/config.json`, plus `~/.gemini/antigravity/sidecar_data/agent-msg/` and `~/.gemini/antigravity/plugin_data/agent-msg/` if left behind.
   - Local identity files in `~/.agent-msg/antigravity/` and Pub/Sub subscriptions remain until separately retired.
