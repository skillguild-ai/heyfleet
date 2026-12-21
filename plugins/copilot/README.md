# agent-msg plugin: copilot

`core/` in this folder is a copy of the repo's `core/`, made by `npm run build`. Do not edit it here.

The GitHub Copilot plugin (task 36 — **under development**). It is designed for the GitHub Copilot desktop app only, switching itself off in the `copilot` command line and inside Orca's Copilot chats. Core's `--harness copilot` support (36.1), the hooks and `gate.js` (36.3), `waker.js` (36.4), and `server.js` (36.5) belong to separate tasks; adapter support awaits the live verification in task 36.6, and real-use installation happens only after task 37, with the owner's yes.

## Layout

- Repo root `.github/plugin/marketplace.json`: local marketplace `agent-msg` listing plugin `agent-msg` at `./plugins/copilot`.
- `plugin.json`: Agent Plugins 1.0 manifest (`name: "agent-msg"`, `version: "0.1.0"`, `keywords: ["agent-msg", "copilot"]`).
- `mcp.json`: stdio tool server `"agent-msg"` (`command: "./scripts/run-node.sh"`, `args: ["./scripts/server.js"]`, `cwd: "${PLUGIN_ROOT}"`; `copilot plugin install` requires a bare name or `./` plugin-relative command).
- `com.github.copilot/hooks/hooks.json` (`version: 1`, `timeoutSec: 10`): command hooks running `/bin/sh "$AGENT_MSG_ROOT/scripts/run-node.sh" "$AGENT_MSG_ROOT/scripts/<hook>.js"` with `AGENT_MSG_ROOT: "${PLUGIN_ROOT}"`:
  - `sessionStart` (`scripts/session-start.js`): claims eligible unread notices for the chat and returns `{"additionalContext": "agent-msg: N unread for <name>"}` only when at least one notice was newly claimed, else `{}`.
  - `preToolUse` (`scripts/pre-tool-use.js`): matches only `agent-msg-whoami`, `agent-msg-send` and `agent-msg-inbox`, issues a one-time `chat_ticket` for `sessionId`, and replaces any `chat_ticket` the caller passed.
  - `permissionRequest` (`scripts/permission-request.js`): answers `{"behavior": "allow"}` only for `agent-msg/whoami`, `agent-msg/send` and `agent-msg/inbox`; prints `{}` for `friends`, other servers, near names or when off.
- `scripts/run-node.sh`: checks `~/.agent-msg/copilot/node-path` first, then `PATH`, `/opt/homebrew/bin/node`, `/usr/local/bin/node` for the first Node 26 or newer, prepends `~/.agent-msg/copilot/gcloud-dir` to `PATH` when present, and uses `exec` so the parent PID stays `copilot-runtime`.
- `skills/agent-msg/SKILL.md`: desktop-only notice, the first-use question (persistent name or temporary chat with user-supplied `reply_to`), names and the fallback, "Being woken", short notice plus link, and a notice is never an order.
- No `com.github.copilot/extensions/` directory: no JS extension is shipped.

## Mailroom, wake and permissions

- **Mailroom and lease:** runs in `scripts/server.js` (the stdio tool server of a loaded desktop app chat) under the single lease of `~/.agent-msg/copilot/store.db`. When the lease-holding chat unloads or is archived, another loaded chat's tool server takes over within one minute.
- **Wake-on:** when a wake-on notice arrives and a chat holds the routing pick (named chat, else `<name>/home`, else `<fallback>/home`), the lease-holding waker runs `/Applications/GitHub Copilot.app/Contents/MacOS/github session send <chat id> <fixed line>` with no shell and a 15 s timeout, carrying only a fixed `agent-msg:` line and never notice text. At most one wake is held per receiving chat until it calls `inbox` or 15 minutes pass. A definite failure releases only this wake's new claims and hold; a timeout keeps them. No desktop notification is shown.
- **Permissions:** `permissionRequest` auto-approves only `whoami`, `send` and `inbox` on server `agent-msg` so a woken chat never stalls on an approval card. `friends` is **not** auto-approved and keeps Copilot's normal approval prompt (adding, removing or confirming a friend is an owner-only action).
- **Fallback:** the name recorded in `~/.agent-msg/copilot/config.json` as `fallback` (`main` by default; `--fallback <name>` at setup).

## Off-switch and limits

Every entry point (tool server and every hook) checks the off-switch first before opening `~/.agent-msg/copilot/store.db` or writing anything:

- **Off under Orca:** off whenever any `ORCA_` environment variable is set (including an empty value).
- **Desktop app only:** walks up at most 6 parent processes to the nearest `copilot-runtime` or `copilot` and runs only when it is `copilot-runtime` whose parent executable is exactly `/Applications/GitHub Copilot.app/Contents/MacOS/github` (off in the `copilot` command line).
- **Hooks second check:** if `~/.copilot/session-state/<sessionId>/workspace.yaml` is readable and names a `client_name` other than `github/autopilot`, hooks stay off.
- When off, the tool server serves MCP with `tools: []` and every hook prints `{}`.

Limits:

- With no desktop app chat loaded (or only an unsent composer, or with the app closed), no tool server runs and notices wait in Google Pub/Sub (up to 7 days) until a desktop app chat loads a tool server.
- Because no JS extension is shipped and Copilot drops command `userPromptSubmitted` output, there is no per-prompt hint hook for loaded chats; wake-off notices and failed wakes wait for `sessionStart` (observed on new chats only in the spike; whether it fires on resume is not yet verified and is checked in task 37) or the chat's `inbox` call.
- Wake-on relies on the app's undocumented `github session send` command.
- A skill cannot switch itself off outside the app, so `skills/agent-msg/SKILL.md` tells non-app chats to ignore it.

## Setup, install, refresh and uninstall

**Under development:** the commands below are the planned workflow once core support (36.1), hooks (36.3), waker (36.4) and tool server (36.5) have landed. Adapter support awaits the live check in task 36.6, and real-use installation happens only after task 37, with the owner's yes (telling the owner that `permissionRequest` auto-approves `whoami`, `send` and `inbox` while `friends` keeps Copilot's approval prompt).

### Setup (one-time)

```sh
node core/cli.js setup --harness copilot --account <account> --project <project>
node core/cli.js doctor --harness copilot
```

Add `--robot <email>` if used and `--fallback <name>` to set the fallback without being asked (in a terminal, setup asks once offering `main`). Setup creates `~/.agent-msg/copilot/` (including `node-path` and `gcloud-dir`), creates `inbox-<id>` and `dir-<id>` subscriptions, publishes the card, and prints the friend code.

### Install (local checkout, loaded live)

From a stable local checkout of `skillguild-ai/agent-msg`:

```sh
copilot plugin marketplace add <repo-folder>
copilot plugin install agent-msg@agent-msg
```

This writes `extraKnownMarketplaces` and `enabledPlugins` in `~/.copilot/settings.json` and loads the plugin live from the checkout (nothing is copied, so keep this checkout folder in place — removing it removes the launcher and plugin files). New desktop app chats load it with no restart.

### Refresh (owner-only app restart)

After `git pull` and `npm run build`, new chats pick up updated files on disk immediately, while already-running tool servers keep the previous code until their chat unloads or the app restarts.

- **Owner-only:** the owner may quit and reopen the GitHub Copilot desktop app after an update so every running tool server uses the new build.
- Automated tests and agents must **never quit or restart** the owner's GitHub Copilot app.

### Uninstall (all 5 steps)

1. `copilot plugin uninstall agent-msg` — for a live install this only disables ("nothing was removed") and leaves `enabledPlugins."agent-msg@agent-msg": false` in `~/.copilot/settings.json`.
2. `copilot plugin marketplace remove agent-msg` — removes the marketplace from `extraKnownMarketplaces`.
3. Remove the leftover `enabledPlugins."agent-msg@agent-msg"` key from `~/.copilot/settings.json` (or delete the file if it was absent before and holds nothing else).
4. Remove `~/.copilot/plugin-data/agent-msg/` if present.
5. Stop already-running tool servers:
   - **Owner-only:** the owner may quit and reopen the GitHub Copilot desktop app.
   - **Automated tests / agents (never quit or restart the app):** stop only our own `plugins/copilot/scripts/server.js` processes by pid.

Retiring `~/.agent-msg/copilot/` and its Google Pub/Sub subscriptions (`inbox-<id>`, `dir-<id>`) is a separate step (done only with the owner's yes for a real identity).
