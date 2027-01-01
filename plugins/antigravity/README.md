# Heyfleet for Antigravity

This plugin lets your Antigravity chats send notices and hand jobs to your agents in other apps, and receive them. It works in the Antigravity desktop app only. In an `agy` terminal chat and in Orca it stays off.

## Install the plugin

Set the app up first, once: [Add another app](../../README.md#add-another-app).

**Know this before you install:** the plugin approves its own tools `whoami`, `send` and `inbox`, so Antigravity does not ask before it uses them, unless you made a rule of your own against it. For `friends`, Antigravity asks you, and it saves your answer if you allow it.

1. Quit the Antigravity app. Open the Terminal app, not a terminal inside Orca.
2. Run:

   ```sh
   agy plugin install "$(npm root -g)/@skillguild/heyfleet/plugins/antigravity"
   ```

   **Without the `agy` command,** copy the plugin into the app's plugin folder instead. Google [describes this way](https://antigravity.google/docs/plugins) too:

   ```sh
   mkdir -p ~/.gemini/config/plugins
   rsync -a --delete "$(npm root -g)/@skillguild/heyfleet/plugins/antigravity/" ~/.gemini/config/plugins/heyfleet/
   ```

3. Open the Antigravity app.
4. After about a minute, check it in the terminal:

   ```sh
   heyfleet doctor --harness antigravity
   ```

   You should see `mailroom: running`, and `ok` as the last line. The mailroom is the part that fetches notices. Here it runs while the app is open, even with no chat open.

## Use

In a new Antigravity chat, write:

> Call the Heyfleet whoami tool with name shop.

The tool gives the agent an address such as `sam/macbook/antigravity/shop/home`. If you do not see it, ask for it. Your other agents send to this address.

- **Send:** "Send a Heyfleet notice to sam/macbook/codex/shop: the build is ready." Put the real address of your other chat there.
- **Read:** "Read your Heyfleet inbox."
- **Version:** Each received notice, job, end of a job, job choice, `send` answer for a confirmed friend, and `log` entry shows the other side's unverified Heyfleet version or says that none is known or recorded (display only).
- **Friends:** Two apps must be friends before they can write to each other. On one machine, ask the agent: "Connect the Heyfleet apps on this computer." You type no command. Across computers, give the agent the friend code of the other side.
- **Jobs:** A chat can hand over a whole job in one message: "Send sam/macbook/codex/shop a Heyfleet job: run the tests and send me what failed." A job from a friend that asks you first waits: the choice stands inside the agent's step, which you may have to unfold, with the buttons Start, Do not and From now on always start, or you answer in words in the chat. Each friend's jobs ask you first until you set them to start at once, in the panel or by telling the agent. The buttons are a convenience, not a lock. More in [Jobs](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#jobs).
- **Panel:** Ask the agent: "Open the Heyfleet panel." It opens in the app's side pane. It shows this app's address and friend code, your friends with their setting for jobs, and which chat holds each name, with Antigravity's title of that chat, or "no title found" where the app has none. Each held row has a **Free** button to give up a name you no longer use (or ask the agent to free it); a row does not open its chat, as Antigravity gives a plugin no way to do that.

Every notice tries to start a turn in the chat; if the chat is already in a turn, Heyfleet tries to bring the hint into that turn at its next step without stopping it (seen with the app's Send Immediately setting; the Queue setting has not been tried). In a rare case a reminder can come late, but the message is not lost: it stays in the inbox, and the next reminder counts it. If a wake did not work, the agent gets a hint when you next write in the chat; you may not see it. If you expect a notice, ask for the inbox.

## What it uses of Antigravity

The plugin works from inside the app, with the parts that Google made for plugins: tools, hooks, a skill, and a sidecar, a helper program that the app itself starts and stops. To wake a chat, the sidecar uses the app's own command `agentapi send-message`. Before that it asks the app, on your Mac only, whether the chat is still there and not archived. Google's pages do not describe this one question.

For the titles in the panel, the plugin reads Antigravity's own file `~/.gemini/antigravity/conversation_summaries.db`: it opens it read-only, with no wait when the app holds it, and reads only the title of each chat that holds a name. It keeps nothing of it.

It never uses Antigravity's Google sign-in, never changes the app, and never controls it from outside. Your notices travel with the login of `gcloud`.

## Update

1. Quit the Antigravity app.
2. Run:

   ```sh
   npm install -g @skillguild/heyfleet
   agy plugin install "$(npm root -g)/@skillguild/heyfleet/plugins/antigravity"
   ```

   Without the `agy` command, run this instead:

   ```sh
   npm install -g @skillguild/heyfleet
   rsync -a --delete "$(npm root -g)/@skillguild/heyfleet/plugins/antigravity/" ~/.gemini/config/plugins/heyfleet/
   ```

3. Open the app.

## Remove

1. Uninstall the plugin in one of two ways:
   - **With the `agy` command:** quit the Antigravity app, then run:

     ```sh
     agy plugin uninstall heyfleet
     ```

   - **Without it:** in the open app, go to **Plugins**, then the **Installed** tab, click **⋮** beside Heyfleet and choose to uninstall it. Google describes this button; we have not tried it.

2. Some small things can stay behind. They do no harm, so you can leave them. If you want them gone, quit the app first, then:
   - In `~/.gemini/config/config.json`, remove the entries `sidecars."heyfleet/mailroom"` and `mcp(heyfleet_heyfleet/friends)`. Remove the comma that belongs to each entry too, or Antigravity cannot read the file.
   - Delete the folders `~/.gemini/antigravity/sidecar_data/heyfleet/` and `~/.gemini/antigravity/plugin_data/heyfleet/`.

Your keys and your notices stay on this computer. To delete them too, see [Remove everything](../../README.md#remove-everything).

## What it stores and sends

What Heyfleet stores and sends, and who can read it, is in [Privacy](https://github.com/skillguild-ai/heyfleet/blob/main/PRIVACY.md). It sends nothing to its makers.

## For developers

`core/` in this folder is a copy of the repo's `core/`, made by `npm run build`. Do not edit it here.

### Layout

- `plugin.json`: manifest (`name: "heyfleet"`, no `variables` or `permissions` so the plugin starts enabled).
- `mcp_config.json`: stdio tool server `"heyfleet"`, which offers the agent `whoami`, `send`, `inbox`, `friends`, `log`, `show_choice` and `open_panel`, and the pages only `choice_state`, `choice_press`, `panel_state` and `panel_change` (`ServerName` `heyfleet_heyfleet`, eager names `mcp_heyfleet_heyfleet_<tool>`, at most 34 characters, well under Antigravity's 64-character limit), started via `scripts/run-node.sh` and `scripts/server.js`.
- `hooks.json`:
  - `SessionStart` (`hooks/session-start.js`): prints `{}` (does not write to `store.db`).
  - `PreInvocation` (`hooks/pre-invocation.js`): at `invocationNum` 0 only, checks and claims current notices for the chat and injects the fixed hint in the exact `{"injectSteps":[{"systemMessage":{"systemMessage":"heyfleet: N unread for <name>"}}]}` shape only if it claimed at least one; otherwise prints `{}`.
  - `PreToolUse` (`hooks/pre-tool-use.js`, matcher `call_mcp_tool|mcp_.*`): runs after the off-switch; matches only `call_mcp_tool` with exact `ServerName` `heyfleet_heyfleet` and `ToolName` `whoami`, `send` or `inbox`, or exact eager names `mcp_heyfleet_heyfleet_whoami`, `mcp_heyfleet_heyfleet_send`, `mcp_heyfleet_heyfleet_inbox`. Issues a one-time ticket for `conversationId`, answers `auto_approve` with `overwrite` adding `chat_ticket` (replacing any `chat_ticket` the caller passed), and prints nothing for every other call (including `friends`, near names and other servers). Undocumented `_meta` fields are not used.
- `sidecars/mailroom/`: `sidecar.json` (`restart_policy: "always"`) runs `start.sh`, which runs the system Node 26 recorded by setup (`~/.heyfleet/antigravity/node-path`) with `~/.heyfleet/antigravity/gcloud-dir` prepended to `PATH`. Runs the identity's mailroom under the lease while the app runs (even with no chat open), and wakes open chats for each notice after checking `GetConversation` over loopback, using plain `$ANTIGRAVITY_AGENTAPI_EXE agentapi send-message <conversationId> "<fixed hint>"` (never `--as-user`, no desktop notification).
- `skills/heyfleet/SKILL.md`: when to use Heyfleet, names and the fallback, chats with no name, jobs and the setting of each friend, and a notice is never an order.

### Tool server lease and off-switch

- The sidecar holds the mailroom lease and is the sole puller (`inbox` and `directory`) and waker.
- The tool server (`scripts/server.js`) never pulls and never sends wakes. Its launcher (`scripts/run-node.sh`) reads `~/.heyfleet/antigravity/node-path` and prepends `~/.heyfleet/antigravity/gcloud-dir` to `PATH`. When an outbox-writing call (`send` or `friends add`) runs while no sidecar holds the lease (for example during a sidecar restart), it takes the lease only for that call, sends only the outbox row of its own call, and calls `lease.release()` at once (also when stdin closes during an in-flight call) so the sidecar retakes it on its next try.
- Every entry point checks the off-switch first before opening `store.db` or writing anything:
  - Off whenever any `ORCA_*` environment variable is set (including unknown or empty ones), except Orca's computer-use launch variables (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`). An app started from the Dock or by Orca's computer use stays on; one started from a shell inside an Orca chat stays off.
  - Hooks: on only when `transcriptPath` lies under `antigravity/` (not `antigravity-cli/` or `antigravity-ide/`). Off, `SessionStart` and `PreInvocation` print `{}` and `PreToolUse` prints nothing.
  - Tool server: on only when its parent executable is `Antigravity.app`'s `language_server` (not `agy`). Off, it lists no tools.
- Fallback: every reader uses core's `readFallback` (`fallback` in `config.json`, else `main`), read under its own lock or lease transaction.

### Permissions

- The `PreToolUse` hook answers `decision: "auto_approve"` for `whoami`, `send` and `inbox` on server `heyfleet_heyfleet`, so a woken chat does not wait for the user. Per Google's docs, `auto_approve` still honours explicit user-configured rules.
- `friends` is not auto-approved: it keeps Antigravity's permission prompt. Setup tells the user to allow `friends` only when prompted. Antigravity asks and writes the grant `mcp(heyfleet_heyfleet/friends)` in `~/.gemini/config/config.json` when the user allows it. To take the grant back, remove that entry with the app closed, or revoke it in Antigravity's tool permission settings.

### Install from a clone

Use `node core/cli.js setup --harness antigravity` and `agy plugin install <folder of the clone>/plugins/antigravity`. Setup records `node-path` and `gcloud-dir` for the sidecar in `~/.heyfleet/antigravity/`.
