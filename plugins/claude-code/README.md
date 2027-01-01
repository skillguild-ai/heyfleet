# Heyfleet for Claude Code

Each app is good at something of its own. With this plugin, your Claude Code chats can hand a job over to your agent in the app that fits, and hear back how it ended.

The whole job can travel in the message; a link to an issue or a file is optional. The plugin works in the Claude desktop app only. In a `claude` terminal chat and in Orca it stays off.

## If you added it from Claude's directory

You have the plugin now. Still missing: the `heyfleet` command, the keys of this app, and two topics in a Google Cloud project of your own. Until then, the tools of the plugin answer `not set up`. If you see no tools at all: the app must find Node 26 or newer under the plain name `node`. One app alone has nobody to write to, so you also need a second app, or another computer with Heyfleet.

**The easy way: let an AI do it.** Write this in a new Claude Code chat:

> Set up Heyfleet for me: read https://github.com/skillguild-ai/heyfleet/blob/main/docs/agent-setup.md in full and follow it.

It first shows you what it would change and asks for your yes.

**Or do it yourself.** You need a Mac, Node 26 and `gcloud`: see [What you need](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#what-you-need). You also need the ID of a Google Cloud project: see [how to pick or create one](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#3-pick-or-create-a-google-cloud-project). Quit the Claude app, and use the Terminal app. Run these lines one by one, with your ID in place of `YOUR_PROJECT`:

```sh
npm install -g @skillguild/heyfleet
gcloud auth login
gcloud services enable pubsub.googleapis.com --project YOUR_PROJECT
gcloud pubsub topics create messages --project YOUR_PROJECT
gcloud pubsub topics create directory --message-retention-duration=31d --project YOUR_PROJECT
heyfleet setup --harness claude-code --project YOUR_PROJECT
```

If you use Heyfleet in another app or on another computer already, take the same project and leave out the three lines in the middle: Pub/Sub is on, and the topics are there. At the question about the name that receives notices, press Enter.

Then open the Claude app and go on with the part "Use" below. Leave out "Install the plugin": you have it. For the second app, see [Add another app](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#add-another-app); for another computer, see [A second machine](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#a-second-machine).

## Install the plugin

If you followed [Your first notice](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#your-first-notice) with Claude Code, this is done already. If not, set the app up first, once: [Add another app](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#add-another-app).

1. Quit the Claude app. Open the Terminal app, not a terminal inside Orca.
2. Run:

   ```sh
   claude plugin marketplace add "$(npm root -g)/@skillguild/heyfleet" --scope user
   claude plugin install heyfleet@heyfleet --scope user
   ```

   You should see `Successfully installed plugin: heyfleet@heyfleet`.
3. Open the Claude app.

Claude Code runs the plugin from the folder where npm put it, so this folder must stay in place while the plugin is installed.

### Have the plugin only once

`claude plugin list` shows what you have. `heyfleet@heyfleet` is the copy from the npm package; a copy from Claude's directory has another name behind the `@`. If you see both, keep the one from the directory. Quit the Claude app and remove the other:

```sh
claude plugin uninstall heyfleet@heyfleet --scope user
claude plugin marketplace remove heyfleet --scope user
```

## Use

In a new Claude Code chat, write:

> Call the Heyfleet whoami tool with name shop.

The tool gives the agent an address such as `sam/macbook/claude-code/shop/home`. If you do not see it, ask for it. Your other agents send to this address. If Claude asks whether it may use a Heyfleet tool, allow it for always: a chat that a notice wakes would otherwise wait for your answer.

- **Send:** "Send a Heyfleet notice to sam/macbook/codex/shop: the build is ready." Put the real address of your other chat there.
- **Read:** "Read your Heyfleet inbox."
- **Version:** Each received notice, job, end of a job, job choice, `send` answer for a confirmed friend, and `log` entry shows the other side's unverified Heyfleet version or says that none is known or recorded (display only).
- **Friends:** Two apps must be friends before they can write to each other. On one machine, ask the agent: "Connect the Heyfleet apps on this computer." You type no command. Across computers, give the agent the friend code of the other side.
- **Jobs:** A chat can hand over a whole job in one message: "Send sam/macbook/codex/shop a Heyfleet job: run the tests and send me what failed." A job from a friend that asks you first waits: the chat shows its choice below the agent's step, with the buttons Start, Do not and From now on always start, or you answer in words in the chat. Each friend's jobs ask you first until you set them to start at once, in the panel or by telling the agent. The buttons are a convenience, not a lock. More in [Jobs](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#jobs).
- **Panel:** In a chat that uses Heyfleet, a small Heyfleet button stands above the prompt. It opens the panel in a pane at the right: this app's address and friend code, your friends with their setting for jobs, and which chat holds each name, with a **Free** button on each held row to give up a name you no longer use (or ask the agent to free it).

Every notice tries to start a turn in the chat. If the chat is already in a turn, Heyfleet tries to remind the model after its next tool call, or else after that turn. In a rare case a reminder can come late, but the message is not lost: it stays in the inbox, and the next reminder counts it. If a wake did not work, the agent gets a hint when you next write in the chat; you may not see it. If you expect a notice, ask for the inbox.

To keep listening, an idle chat that holds the `home` place of a name runs one turn a day. That turn writes little, but it reads the whole chat.

## Update

1. Quit the Claude app.
2. Run `npm install -g @skillguild/heyfleet`.
3. Open the Claude app.

Then open again each Claude Code chat that stayed open, also in Orca or in a terminal: until then it shows hook errors.

If the plugin came from Claude's directory, step 2 updates only the command: also run `claude plugin update` with its whole name, but not for `heyfleet@synced`, which gets its versions from claude.ai. Plugin and command should have the same version: compare `claude plugin list` with `npm ls -g @skillguild/heyfleet`, and update the older one. In a trial on 2026-12-23, with a stand-in for Google, the versions 0.3.0, 0.4.0 and 0.5.1 worked together in every mix; but with 0.3.0 on one side, nobody is told whether a notice was read.

## Remove

1. Quit the Claude app.
2. Run:

   ```sh
   claude plugin uninstall heyfleet@heyfleet --scope user
   claude plugin marketplace remove heyfleet --scope user
   ```

If the plugin came from Claude's directory, run only `claude plugin uninstall` with its whole name instead; turn `heyfleet@synced` off on claude.ai.

A folder `~/.claude/plugins/cache/heyfleet` can stay behind. If it is empty, you can delete it.

Your keys and your notices stay on this computer. To delete them too, see [Remove everything](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#remove-everything).

## What it stores and sends

Heyfleet keeps your keys and your notices in `~/.heyfleet` on your computer, and sends encrypted notices through your own Google Cloud project. To get in there, it runs Google's `gcloud` command, with the login you have there. It sends nothing to its makers. Everything that is stored and sent is in [Privacy](https://github.com/skillguild-ai/heyfleet/blob/main/PRIVACY.md).

## For developers

`core/` in this folder is a copy of the repo's `core/`, made by `npm run build`. Do not edit it here.

The Claude Code plugin of Heyfleet. It works in Claude Code inside the Claude desktop app only, and switches itself off in the `claude` command line and in Orca chats (every entry point checks `CLAUDE_CODE_ENTRYPOINT=claude-desktop` and no `ORCA_*` variable other than Orca's computer-use launch variables `ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE` first; an app started from the Dock or by Orca's computer use stays on, while one started from a shell inside an Orca chat stays off).

- `.mcp.json`: the tool server (`scripts/server.js`): `whoami`, `send`, `inbox`, `friends`, `log` and `show_choice` for the agent, `choice_state`, `choice_press`, `panel_state` and `panel_change` for the mod only, and the identity's mailroom under the lease.
- `hooks/mod.js`: the mod, a module that Claude Code runs inside the desktop app (`modules` in `hooks/hooks.json`). It draws the choice of a job below the agent's `show_choice` call (with the sender's unverified Heyfleet version or that none was received or recorded on its `From` line), and the button above the prompt and the panel's pane; it asks the tool server with the tools for the mod only (`choice_state`, `choice_press`, `panel_state`, `panel_change`), and holds no data of its own.
- `hooks/hooks.json`: `UserPromptSubmit` gives the fixed hint `heyfleet: N unread for <name>` once per notice per chat (`scripts/prompt.js`); `Stop` arms one background waiter per chat (`scripts/waiter.js`, `async` + `asyncRewake`, hook timeout 24 h) that wakes an idle chat for a notice, and that, at the end of its lifetime with nothing to announce, wakes the chat holding a name's `home` once with a fixed line so it keeps listening (one turn a day); `SessionStart` on `resume` runs the same waiter, so a chat the Orca plugin reopened listens again with no turn; in a chat with an identity, these three hooks record the chat's process (`claude-code/chat/<session_id>` in the store: its pid and the app's local chat id), which the Orca plugin reads to tell a stopped home chat; `PreToolUse` denies the file and shell tools access to `~/.heyfleet` (`scripts/guard.js`); `PreToolUse` on `whoami`, `send` and `inbox` gives the call a one-time ticket that tells the tool server which chat calls (`scripts/chat.js`); `PostToolUse`, and `PostToolUseFailure` for a tool call that failed, after every tool call that ran, claim the chat's notices not yet announced there and give the same fixed hint as `additionalContext` in the running turn (`scripts/tool.js`, 10 s limit; nothing for a subagent's call, which carries `agent_id`, after the mod's own calls, when the store stays busy, or in a chat with no identity), sharing the claim with the prompt hook and the waiter, so each notice is told once per chat; it never blocks or changes the tool call or its result.
- `skills/heyfleet/`: when to use Heyfleet, chats with a name and chats with none, jobs and the setting of each friend, and a notice is never an order.

A chat holds an identity, `name/chat` (chat name default `home`), once it calls `whoami` with a name; it is set once, and a different pair is refused. The `PreToolUse` hook (`scripts/chat.js`) issues a one-time ticket (one hour) for the chat's session id and adds it to the call's arguments as `chat_ticket` (`updatedInput`, with no permission decision, so the user's own permission rules still apply); the tool server redeems it. Moving or freeing a pair writes one line to `~/.heyfleet/claude-code/chats.log`. Only a chat with an identity gets hints, wakes and `inbox`; a notice goes to the chat it names, else to the name's `home` chat, else to the fallback's `home` chat (`config.json` `fallback`, default `main`), else it stays unread with one audit line. A chat with no identity (a worker, or a call without the hook) can send with `from` and `reply_to` only.

### Install from a clone

- Use `node core/cli.js setup --harness claude-code` and `claude plugin marketplace add "$PWD" --scope user` in the clone. Claude Code runs the plugin live from the clone, not from `~/.claude/plugins/cache`.
- Orca sets `CLAUDE_CONFIG_DIR` in its terminals. There, put `env -u CLAUDE_CONFIG_DIR` in front of each `claude` command, so that it changes `~/.claude` and not a profile of Orca.
- Installing adds two entries to `~/.claude/settings.json`: `extraKnownMarketplaces.heyfleet` and `enabledPlugins["heyfleet@heyfleet"]`. Orca may copy them into its Claude profiles (`~/Library/Application Support/orca/claude-profiles/<id>/home/settings.json`). The plugin stays off in Orca chats all the same. Uninstalling does not touch those copies.
- Without `--scope`, `claude plugin marketplace remove` removes the marketplace from every scope.
