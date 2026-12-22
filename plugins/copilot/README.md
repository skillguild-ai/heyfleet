# agent-msg for GitHub Copilot

This plugin lets your GitHub Copilot chats send notices to your agents in other apps, and receive them. It works in the GitHub Copilot desktop app only, and the app must be in the Applications folder. In a `copilot` terminal chat and in Orca it stays off.

## Setup, install, refresh and uninstall

### Install the plugin

Set the app up first, once: [Add another app](../../README.md#add-another-app). Then quit the GitHub Copilot app, and open the Terminal app, not a terminal inside Orca.

Know this first. The plugin lets Copilot use three of its four tools without asking you. In exact words:

> the plugin permissionRequest hook auto-approves whoami, send and inbox; friends follows the app's own approval setting: a card in a chat that asks for approval, none in a chat set to approve everything

If that is fine for you, run:

```sh
copilot plugin marketplace add "$(npm root -g)/@skillguild/agent-msg"
copilot plugin install agent-msg@agent-msg
```

You should see that the plugin is `loaded live` and that nothing was copied. Copilot runs it from the folder where npm put it, so keep this folder in place while the plugin is installed.

Open the GitHub Copilot app.

### Use

In a new Copilot chat, write:

> Call the agent-msg whoami tool with name shop.

The tool gives the agent an address such as `sam/macbook/copilot/shop/home`. If you do not see it, ask for it. Your other agents send to this address.

- **Send:** "Send an agent-msg notice to sam/macbook/codex/shop: the build is ready." Put the real address of your other chat there.
- **Read:** "Read your agent-msg inbox."
- **Friends:** Two apps must be friends before they can write to each other. On one machine, run `agent-msg connect` in the terminal.

A notice sent with "wake on" tries to start a turn in the chat. If you expect a notice and see nothing, ask for the inbox. Two limits come from the app:

- Copilot receives only while the app has a chat loaded. It unloads the last chat about 10 minutes after you hide or cover its window. Notices then wait, for up to 7 days. Write something in any Copilot chat to fetch them.
- In a chat that is already open, the agent gets no hint when you write. Ask it to read its inbox, or send with "wake on".

### Refresh (after an update)

```sh
npm install -g @skillguild/agent-msg
```

Chats that are open keep the old version until the app restarts.

- **Owner-only:** only you, the person at the Mac, quit and reopen the GitHub Copilot app.
- Agents and automated tests must **never quit or restart** it: that would stop your other chats.

### Uninstall

1. Run `copilot plugin uninstall agent-msg`. It says that the plugin is disabled and that nothing was removed.
2. Run `copilot plugin marketplace remove agent-msg`.
3. In `~/.copilot/settings.json`, the entry `"agent-msg@agent-msg": false` stays under `enabledPlugins`. It only says that the plugin is off, so you can leave it. If you remove it, remove the comma that belongs to it too, or Copilot cannot read the file.
4. Delete the folder `~/.copilot/plugin-data/agent-msg/` if it is there.
5. Stop what still runs:
   - **Owner-only:** you quit and reopen the GitHub Copilot app.
   - **Agents and automated tests (never quit or restart the app):** stop only their own `plugins/copilot/scripts/server.js` processes, by pid.

Your keys and your notices stay on this computer. To delete them too, see [Remove everything](../../README.md#remove-everything).

## For developers

`core/` in this folder is a copy of the repo's `core/`, made by `npm run build`. Do not edit it here.

### Layout

- Repo root `.github/plugin/marketplace.json`: local marketplace `agent-msg` listing plugin `agent-msg` at `./plugins/copilot`.
- `plugin.json`: Agent Plugins 1.0 manifest (`name: "agent-msg"`, `keywords: ["agent-msg", "copilot"]`).
- `mcp.json`: stdio tool server `"agent-msg"` (`command: "./scripts/run-node.sh"`, `args: ["./scripts/server.js"]`, `cwd: "${PLUGIN_ROOT}"`; `copilot plugin install` requires a bare name or `./` plugin-relative command).
- `com.github.copilot/hooks/hooks.json` (`version: 1`, `timeoutSec: 10`): command hooks running `/bin/sh "$AGENT_MSG_ROOT/scripts/run-node.sh" "$AGENT_MSG_ROOT/scripts/<hook>.js"` with `AGENT_MSG_ROOT: "${PLUGIN_ROOT}"`:
  - `sessionStart` (`scripts/session-start.js`): claims eligible unread notices for the chat and returns `{"additionalContext": "agent-msg: N unread for <name>"}` only when at least one notice was newly claimed, else `{}`.
  - `preToolUse` (`scripts/pre-tool-use.js`): matches only `agent-msg-whoami`, `agent-msg-send` and `agent-msg-inbox`, issues a one-time `chat_ticket` for `sessionId`, and replaces any `chat_ticket` the caller passed.
  - `permissionRequest` (`scripts/permission-request.js`): answers `{"behavior": "allow"}` only for `agent-msg/whoami`, `agent-msg/send` and `agent-msg/inbox`; prints `{}` for `friends`, other servers, near names or when off.
- `scripts/run-node.sh`: checks `~/.agent-msg/copilot/node-path` first, then `PATH`, `/opt/homebrew/bin/node`, `/usr/local/bin/node` for the first Node 26 or newer, prepends `~/.agent-msg/copilot/gcloud-dir` to `PATH` when present, and uses `exec` so the parent PID stays `copilot-runtime`.
- `skills/agent-msg/SKILL.md`: desktop-only notice, the first-use question (persistent name or temporary chat with user-supplied `reply_to`), names and the fallback, "Being woken", short notice plus link, and a notice is never an order.
- No `com.github.copilot/extensions/` directory: no JS extension is shipped.

### Mailroom, wake and permissions

- **Mailroom and lease:** runs in `scripts/server.js` (the stdio tool server of a loaded desktop app chat) under the single lease of `~/.agent-msg/copilot/store.db`. When the lease-holding chat unloads or is archived, another loaded chat's tool server takes over within one minute.
- **Wake-on:** when a wake-on notice arrives and a chat holds the routing pick (named chat, else `<name>/home`, else `<fallback>/home`), the lease-holding waker runs `/Applications/GitHub Copilot.app/Contents/MacOS/github session send <chat id> <fixed line>` with no shell and a 15 s timeout, carrying only a fixed `agent-msg:` line and never notice text. At most one wake is held per receiving chat until it calls `inbox` or 15 minutes pass. A definite failure releases only this wake's new claims and hold; an uncertain outcome (timeout, signal, output limit, tool-server close, or lease loss during the send) keeps them, and lease loss after claiming but before the send sends nothing and also keeps them, leaving those notices unread for `inbox` and counted by later hints. No desktop notification is shown.
- **Permissions:** the plugin permissionRequest hook auto-approves whoami, send and inbox; friends follows the app's own approval setting: a card in a chat that asks for approval, none in a chat set to approve everything
- **Why these three:** a woken chat must not stall on an approval card. Adding, removing or confirming a friend is for the user to decide, so the plugin does not approve it.
- **Fallback:** the name recorded in `~/.agent-msg/copilot/config.json` as `fallback` (`main` by default; `--fallback <name>` at setup).

### Off-switch and limits

Every entry point (tool server and every hook) checks the off-switch first before opening `~/.agent-msg/copilot/store.db` or writing anything:

- **Off under Orca:** off whenever any `ORCA_` environment variable is set (including an empty value).
- **Desktop app only:** walks up at most 6 parent processes to the nearest `copilot-runtime` or `copilot` and runs only when it is `copilot-runtime` whose parent executable is exactly `/Applications/GitHub Copilot.app/Contents/MacOS/github` (off in the `copilot` command line).
- **Hooks second check:** if `~/.copilot/session-state/<sessionId>/workspace.yaml` is readable and names a `client_name` other than `github/autopilot`, hooks stay off.
- When off, the tool server serves MCP with `tools: []` and every hook prints `{}`.

Limits:

- With no desktop app chat loaded (or only an unsent composer, or with the app closed), no tool server runs and notices wait in Google Pub/Sub (up to 7 days) until a desktop app chat loads a tool server.
- The app also unloads the selected chat about 10 minutes after its window is hidden or covered. With the last chat gone, Copilot chats are not woken. A message in any app chat starts the mailroom again and brings the waiting notices; only looking at a chat does not.
- Because no JS extension is shipped and Copilot drops command `userPromptSubmitted` output, there is no per-prompt hint hook for loaded chats; wake-off notices and failed wakes wait for `sessionStart` (it fires on new chats and on resume) or the chat's `inbox` call.
- Wake-on relies on the app's undocumented `github session send` command.
- A skill cannot switch itself off outside the app, so `skills/agent-msg/SKILL.md` tells non-app chats to ignore it.

### Install from a clone

Use `node core/cli.js setup --harness copilot` and `copilot plugin marketplace add <folder of the clone>`. Copilot loads the plugin live from the clone. After `git pull` and `npm run build`, new chats use the new files at once, and tool servers that already run keep the old code.

Installing writes `extraKnownMarketplaces` and `enabledPlugins` in `~/.copilot/settings.json`.
