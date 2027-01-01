# Heyfleet for GitHub Copilot

Each app is good at something of its own. With this plugin, your GitHub Copilot chats can hand a job over to your agent in the app that fits, and hear back how it ended.

The whole job can travel in the message; a link to an issue or a file is optional. The plugin works in the GitHub Copilot desktop app only, and the app must be in the Applications folder. In a `copilot` terminal chat and in Orca it stays off.

## If you added it from Copilot's directory

You have the plugin now. Still missing: the `heyfleet` command, the keys of this app, and two topics in a Google Cloud project of your own. Until then, the tools of the plugin answer `not set up`, and its start tool answers that Heyfleet is off. One app alone has nobody to write to, so you also need a second app, or another computer with Heyfleet.

**Know this first:** the plugin approves its own tools `whoami`, `send` and `inbox`, so Copilot uses them without asking you. Its start tool `heyfleet_start_tools`, which only asks Copilot to start Heyfleet's tools again in a chat that lost them, runs with no approval card too; whether its extension may launch stays Copilot's decision. What the start tool may do and what it costs is under [Use](https://github.com/skillguild-ai/heyfleet/blob/main/plugins/copilot/README.md#use). For `friends`, the app decides whether it asks. If that is not fine for you, remove the plugin.

**The easy way: let an AI do it.** Write this in a new Copilot chat:

> Set up Heyfleet for me: read https://github.com/skillguild-ai/heyfleet/blob/main/docs/agent-setup.md in full and follow it.

It first shows you what it would change and asks for your yes.

**Or do it yourself.** You need a Mac, Node 26 and `gcloud`: see [What you need](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#what-you-need). You also need the ID of a Google Cloud project: see [how to pick or create one](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#3-pick-or-create-a-google-cloud-project). Quit the GitHub Copilot app, and use the Terminal app. Run these lines one by one, with your ID in place of `YOUR_PROJECT`:

```sh
npm install -g @skillguild/heyfleet
gcloud auth login
gcloud services enable pubsub.googleapis.com --project YOUR_PROJECT
gcloud pubsub topics create messages --project YOUR_PROJECT
gcloud pubsub topics create directory --message-retention-duration=31d --project YOUR_PROJECT
heyfleet setup --harness copilot --project YOUR_PROJECT
```

If you use Heyfleet in another app or on another computer already, take the same project and leave out the three lines in the middle: Pub/Sub is on, and the topics are there. At the question about the name that receives notices, press Enter.

Then open the GitHub Copilot app and go on with the part "Use" below. Leave out "Install the plugin": you have it. For the second app, see [Add another app](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#add-another-app); for another computer, see [A second machine](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#a-second-machine).

## Setup, install, refresh and uninstall

### Install the plugin

Set the app up first, once: [Add another app](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#add-another-app). Then quit the GitHub Copilot app, and open the Terminal app, not a terminal inside Orca.

Know this first. The plugin lets Copilot use three of its tools, and its start tool, without asking you; what the start tool may do and what it costs is under [Use](#use). In exact words:

> the plugin permissionRequest hook auto-approves whoami, send and inbox; its start tool heyfleet_start_tools runs with no approval card, while Copilot still decides whether its extension may launch; friends follows the app's own approval setting: a card in a chat that asks for approval, none in a chat set to approve everything

If that is fine for you, run:

```sh
copilot plugin marketplace add "$(npm root -g)/@skillguild/heyfleet"
copilot plugin install heyfleet@heyfleet
```

You should see that the plugin is `loaded live` and that nothing was copied. Copilot runs it from the folder where npm put it, so keep this folder in place while the plugin is installed.

Open the GitHub Copilot app.

### Have the plugin only once

`copilot plugin list` shows what you have. `heyfleet@heyfleet` is the copy from the npm package; a copy from Copilot's directory has another name behind the `@`, such as `awesome-copilot`. If you see both switched on, keep the one from the directory. Quit the GitHub Copilot app and remove the other, with its whole name: `heyfleet` alone can switch off the wrong one.

```sh
copilot plugin uninstall heyfleet@heyfleet
copilot plugin marketplace remove heyfleet
```

### Use

In a new Copilot chat, write:

> Call the Heyfleet whoami tool with name shop.

The tool gives the agent an address such as `sam/macbook/copilot/shop/home`. If you do not see it, ask for it. Your other agents send to this address.

- **Send:** "Send a Heyfleet notice to sam/macbook/codex/shop: the build is ready." Put the real address of your other chat there.
- **Read:** "Read your Heyfleet inbox."
- **Version:** Each received notice, job, end of a job, job choice, `send` answer for a confirmed friend, and `log` entry shows the other side's unverified Heyfleet version or says that none is known or recorded (display only).
- **Friends:** Two apps must be friends before they can write to each other. On one machine, ask the agent: "Connect the Heyfleet apps on this computer." You type no command. Across computers, give the agent the friend code of the other side.
- **Jobs:** A chat can hand over a whole job in one message: "Send sam/macbook/codex/shop a Heyfleet job: run the tests and send me what failed." A job from a friend that asks you first waits: the chat shows its choice below the agent's step, with the buttons Start, Do not and From now on always start, or you answer in words in the chat. Each friend's jobs ask you first until you set them to start at once, in the panel or by telling the agent. The buttons are a convenience, not a lock. More in [Jobs](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#jobs).
- **Panel:** Ask the agent: "Open the Heyfleet panel." It draws it in the chat, and you can move it to the side panel. It shows this app's address and friend code, your friends with their setting for jobs, and which chat holds each name; a press on such a row opens that chat, and **Free** gives up a name you no longer use (or ask the agent to free it).

Every notice tries to start a turn in the chat. If the chat is already in a turn, Heyfleet tries to move the notice's hint into that turn without stopping it, and messages that you queued stay in the queue. In a rare case a reminder can come late, but the message is not lost: it stays in the inbox, and the next reminder counts it. If you expect a notice and see nothing, ask for the inbox. Two limits come from the app:

- The app unloads the last chat about 10 minutes after you hide or cover its window. From then on this plugin cannot receive or wake a chat by itself. If you also use Orca with the [Heyfleet plugin for Orca](https://github.com/skillguild-ai/heyfleet/blob/main/plugins/orca/README.md), that plugin does it instead while Orca is open: it receives also while the GitHub Copilot app is closed, and wakes a chat once the app is open. Without Orca, or with that plugin off, notices wait, for up to 7 days. Write something in any Copilot chat to fetch them.
- In a chat that is already open, the agent gets no hint when you write. If a wake did not work, ask it to read its inbox.
- Two cases look alike, and each has its own way out:
  - Copilot sometimes brings a chat with a name back without starting Heyfleet in it. Then the agent is told when the chat opens, also when no notice waits. When it needs Heyfleet for unread notices or for you, it first calls the start tool `heyfleet_start_tools`, which asks Copilot once to start Heyfleet's tools in that chat, with no step by you. If they still do not run, the agent asks you to type `/mcp reload` in that chat and send it; that starts Heyfleet's tools again and uses no AI turn. If the tools are still missing, open a new chat. That either way mends it is not proven; see the limits under [For developers](#for-developers).
  - The start tool `heyfleet_start_tools` lives in a small extension of the plugin. It only asks Copilot to start Heyfleet's own tool server in its chat, at most once per extension process, and keeps nothing. With a version of Copilot that reads its declaration, no process of it runs until an agent calls the tool; any call, also in a chat whose tools work, starts one of about 43 MB that stays until Copilot unloads the chat. A version of Copilot that does not read the declaration may ask you to allow the extension's launch and run it briefly each time a chat loads. Only the agent's model decides when to call it, so text that misleads the model can make it call the tool. The tool needs no approval card, but whether the extension may launch at all stays Copilot's decision. Copilot may list the tool also where the plugin is off, in the `copilot` command line and under Orca; a call there starts the extension's process all the same, which starts no server and only says that Heyfleet is off.
  - Copilot unloads an idle chat, and when it brings it back for a choice or a panel that stands open in it, it starts Heyfleet only at the chat's next turn. Until then the page says that Heyfleet is not running there, and a press is not recorded. When the page's call failed because Copilot unloaded the idle chat, send any message in the chat to start Heyfleet again, then press Try again on the choice, or Refresh on the panel.

### Refresh (after an update)

```sh
npm install -g @skillguild/heyfleet
```

Chats that are open keep the old version until the app restarts.

If the plugin came from Copilot's directory, this line updates only the command. Copilot updates the plugin by itself when a session starts; you can also run `copilot plugin update` with its whole name. Plugin and command should have the same version: compare `copilot plugin list` with `npm ls -g @skillguild/heyfleet`, and update the older one. In a trial on 2026-12-23, with a stand-in for Google, the versions 0.3.0, 0.4.0 and 0.5.1 worked together in every mix; but with 0.3.0 on one side, nobody is told whether a notice was read.

- **Owner-only:** only you, the person at the Mac, quit and reopen the GitHub Copilot app.
- Agents and automated tests must **never quit or restart** it: that would stop your other chats.

### Uninstall

1. Run `copilot plugin uninstall heyfleet@heyfleet`. If the plugin came from the directory, take its whole name from `copilot plugin list`. It says that the plugin is disabled and that nothing was removed.
2. Run `copilot plugin marketplace remove heyfleet`.
3. In `~/.copilot/settings.json`, the entry `"heyfleet@heyfleet": false` stays under `enabledPlugins`. It only says that the plugin is off, so you can leave it. If you remove it, remove the comma that belongs to it too, or Copilot cannot read the file.
4. Delete the folder `~/.copilot/plugin-data/heyfleet/` if it is there.
5. Stop what still runs:
   - **Owner-only:** you quit and reopen the GitHub Copilot app.
   - **Agents and automated tests (never quit or restart the app):** stop only their own `plugins/copilot/scripts/server.js` processes, by pid.

Your keys and your notices stay on this computer. To delete them too, see [Remove everything](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#remove-everything).

## What it stores and sends

What Heyfleet stores and sends, and who can read it, is in [Privacy](https://github.com/skillguild-ai/heyfleet/blob/main/PRIVACY.md). It sends nothing to its makers.

## For developers

`core/` in this folder is a copy of the repo's `core/`, made by `npm run build`. Do not edit it here.

### Layout

- Repo root `.github/plugin/marketplace.json`: local marketplace `heyfleet` listing plugin `heyfleet` at `./plugins/copilot`.
- `plugin.json`: Agent Plugins 1.0 manifest (`name: "heyfleet"`, `keywords: ["heyfleet", "copilot"]`).
- `mcp.json`: stdio tool server `"heyfleet"` (`command: "./scripts/run-node.sh"`, `args: ["./scripts/server.js"]`, `cwd: "${PLUGIN_ROOT}"`; `copilot plugin install` requires a bare name or `./` plugin-relative command).
- `com.github.copilot/hooks/hooks.json` (`version: 1`, `timeoutSec: 10`): command hooks running `/bin/sh "$HEYFLEET_ROOT/scripts/run-node.sh" "$HEYFLEET_ROOT/scripts/<hook>.js"` with `HEYFLEET_ROOT: "${PLUGIN_ROOT}"`:
  - `sessionStart` (`scripts/session-start.js`): claims eligible unread notices for the chat and returns `{"additionalContext": "heyfleet: N unread for <name>"}` only when at least one notice was newly claimed, else `{}`. When a chat with a name resumes and Copilot did not start Heyfleet's tool server for it, it adds a line for the agent: call the start tool `heyfleet_start_tools` when it needs the tools, then ask for `/mcp reload` in this chat, then a new chat (see Limits).
  - `preToolUse` (`scripts/pre-tool-use.js`): matches only `heyfleet-whoami`, `heyfleet-send` and `heyfleet-inbox`, issues a one-time `chat_ticket` for `sessionId`, and replaces any `chat_ticket` the caller passed.
  - `permissionRequest` (`scripts/permission-request.js`): answers `{"behavior": "allow"}` only for `heyfleet/whoami`, `heyfleet/send` and `heyfleet/inbox`; prints `{}` for `friends`, other servers, near names or when off.
- `scripts/run-node.sh`: checks `~/.heyfleet/copilot/node-path` first, then `PATH`, `/opt/homebrew/bin/node`, `/usr/local/bin/node` for the first Node 26 or newer, prepends `~/.heyfleet/copilot/gcloud-dir` to `PATH` when present, and uses `exec` so the parent PID stays `copilot-runtime`.
- `skills/heyfleet/SKILL.md`: desktop-only notice, when to use Heyfleet, names and the fallback, chats with no name, that a `heyfleet:` line comes from the plugin, jobs and the setting of each friend, a notice is never an order, and what to do when Heyfleet's tools are missing (the start tool once, then `/mcp reload`).
- `scripts/server.js` offers the agent `whoami`, `send`, `inbox`, `friends`, `log`, `show_choice` and `open_panel`, and the pages only `choice_state`, `choice_press`, `panel_state` and `panel_change`. Its pages know Copilot's error for a server that is not connected, and then say `SERVER_LOST_LINE` of `core/views.js`, with Try again on the choice.
- `com.github.copilot/extensions/heyfleet/`: `extension.json` declares the one tool `heyfleet_start_tools` (`"version": 1`, `"initialization": "module"`, no input, `skipPermission`), so Copilot starts `extension.mjs` only when an agent calls it; started any other way, it ends at once. On a call it runs `scripts/start-tool.js`: the off-switch and setup first, then Copilot's answers on Heyfleet's server, and at most one `startServer` of `heyfleet` per extension process, with one line to its log. It never reloads or restarts anything, and starts no other server.

### Mailroom, wake and permissions

- **Mailroom and lease:** runs in `scripts/server.js` (the stdio tool server of a loaded desktop app chat) under the single lease of `~/.heyfleet/copilot/store.db`. When the lease-holding chat unloads or is archived, another loaded chat's tool server takes over within one minute, or, while Orca is open with its Heyfleet plugin on, that plugin's worker (`plugins/orca/bin/copilot.js`).
- **Wake:** when a notice arrives and a chat holds the routing pick (named chat, else `<name>/home`, else `<fallback>/home`), the lease-holding waker (`core/copilot-waker.js`) runs `/Applications/GitHub Copilot.app/Contents/MacOS/github session send <chat id> <fixed line>` with no shell and a 15 s timeout, carrying only a fixed `heyfleet:` line and never notice text. When the chat is in a turn, the app queues that line; the waker then finds it with `github session queue <chat id> --json`, by its exact text, and moves it into the running turn with `github session queue send-now <chat id> <item id> --json`. A message that you queued stays where it is. When this does not work, the line starts a turn after the running one. A notice not yet announced in a chat gets a wake in the next round, also when the chat has not read an earlier one. When a wake went out and the chat has not read its inbox 5 minutes later, the waker sends the line once more, with the count of all unread notices; the wakes of a chat share one retry, due 5 minutes after the earliest wake whose notices are still unread, which a later wake never moves later; while a line of ours may still wait in the chat's queue (the app's answer did not show that it was moved into the running turn), no other line is sent there until the chat reads or the retry is due, and a new notice counts as told by it; only notices whose first wake went out can cause it, and none causes more than its first wake and one retry. An uncertain wake is not retried. A definite failure releases only this wake's new claims; an uncertain outcome (timeout, signal, output limit, tool-server close, or lease loss during the send) keeps them, with no retry, leaving those notices unread for `inbox` and counted by later hints. A lease lost after claiming but before the send sends nothing, and those notices stay unread for `inbox`. No desktop notification is shown.
- **Permissions:** the plugin permissionRequest hook auto-approves whoami, send and inbox; its start tool heyfleet_start_tools runs with no approval card, while Copilot still decides whether its extension may launch; friends follows the app's own approval setting: a card in a chat that asks for approval, none in a chat set to approve everything
- **Why these three:** a woken chat must not stall on an approval card. Adding, removing or confirming a friend is for the user to decide, so the plugin does not approve it.
- **Fallback:** the name recorded in `~/.heyfleet/copilot/config.json` as `fallback` (`main` by default; `--fallback <name>` at setup).

### Off-switch and limits

Every entry point (tool server and every hook) checks the off-switch first before opening `~/.heyfleet/copilot/store.db` or writing anything:

- **Off under Orca:** off whenever any `ORCA_` environment variable is set (including unknown or empty ones), except Orca's computer-use launch variables (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`). An app started from the Dock or by Orca's computer use stays on; one started from a shell inside an Orca chat stays off.
- **Desktop app only:** walks up at most 6 parent processes to the nearest `copilot-runtime` or `copilot` and runs only when it is `copilot-runtime` whose parent executable is exactly `/Applications/GitHub Copilot.app/Contents/MacOS/github` (off in the `copilot` command line).
- **Hooks second check:** if `~/.copilot/session-state/<sessionId>/workspace.yaml` is readable and names a `client_name` other than `github/autopilot`, hooks stay off.
- When off, the tool server serves MCP with `tools: []` and every hook prints `{}`.

Limits:

- With no desktop app chat loaded (or only an unsent composer, or with the app closed), no tool server runs. Without the Orca plugin's worker, notices then wait in Google Pub/Sub (up to 7 days) until a desktop app chat loads a tool server.
- The app also unloads the selected chat about 10 minutes after its window is hidden or covered. With the last chat gone, Copilot chats are woken only by the Orca plugin's worker, while Orca is open with that plugin on. Without it, a message in any app chat starts the mailroom again and brings the waiting notices; only looking at a chat does not.
- Because the plugin's extension runs only for its start tool and Copilot drops command `userPromptSubmitted` output, there is no per-prompt hint hook for loaded chats; notices whose wake failed wait for `sessionStart` (it fires on new chats and on resume) or the chat's `inbox` call.
- Copilot sometimes brings back a chat without starting Heyfleet's tool server: the chat then has none of Heyfleet's tools, only the start tool where Copilot lists it. Each tool server writes a small start record for its chat in `~/.heyfleet/copilot/servers/`, so the `sessionStart` hook can tell. In a resumed chat with a name and no running server it tells the agent, which first calls the start tool `heyfleet_start_tools` when it needs the tools, and if they still do not run asks you to type `/mcp reload` in that chat's message box and send it. That starts the chat's tools again and uses no AI turn. If the tools are still missing, open a new chat. About 10 s after a wake, the waker also writes a line to its log when Copilot did not start Heyfleet in the woken chat; its notices then stay unread for `inbox`, and the chat gets the one retry 5 minutes after the wake if it has not read them by then.
  - The hook waits 1.5 s for a server that starts late. A server that starts later than that gives the line in a chat whose tools then work.
  - A real gap can go unsaid: when the folder of the records is missing or cannot be written, when the number of a process that ended was taken by another process, or when a running server of this home had no chat ID from Copilot. Two servers or builds that share `~/.heyfleet/copilot` count alike: a live record of either is enough.
  - That `/mcp reload` mends this gap is not proven; it mended two stand-ins for it. The start tool mended a stand-in on the same turn (offline, and live with the step told in the message, 2026-12-28); on the gap itself it is not proven either, and it helps only an agent that calls it and only when Copilot lists Heyfleet's server as failed or not started.
  - What the start tool may do, and what it costs: see [Use](#use).
- The wake relies on the app's undocumented commands `github session send`, `github session queue` and `github session queue send-now`.
- A skill cannot switch itself off outside the app, so `skills/heyfleet/SKILL.md` tells non-app chats to ignore it.

### Install from a clone

Use `node core/cli.js setup --harness copilot` and `copilot plugin marketplace add <folder of the clone>`. Copilot loads the plugin live from the clone. After `git pull` and `npm run build`, new chats use the new files at once, and tool servers that already run keep the old code.

Installing writes `extraKnownMarketplaces` and `enabledPlugins` in `~/.copilot/settings.json`.
