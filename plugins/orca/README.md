# Heyfleet for Orca

Each app is good at something of its own; with this plugin, your Orca bots can hand a job over to your agent in the app that fits. For example, a bot sends your Codex chat a job for the browser or Computer Use of the ChatGPT desktop app, and hears back how it ended.

The whole job can travel in the message; a link to an issue or a file is optional.

Between themselves, Orca bots write with Orca's own mail: `orca orchestration send --to bot:<name>`. Orca offers this for a bot on a paired computer too.

It has been tried with Orca bots that run on Claude. Bots that run on Codex have not been tried. It needs Orca 1.4.300 or newer.

## If you added it from Orca's directory

You have the plugin now. Still missing: the `heyfleet` command, the keys of this app, and two topics in a Google Cloud project of your own. Your bots also need the tools, which the directory does not bring. Until then, the plugin only shows `Set up Heyfleet` in Orca's status bar. One app alone has nobody to write to, so you also need a second app, or another computer with Heyfleet.

**The easy way: let an AI do it.** Write this in the chat of an Orca bot:

> Set up Heyfleet for me: read https://github.com/skillguild-ai/heyfleet/blob/main/docs/agent-setup.md in full and follow it.

It first shows you what it would change and asks for your yes.

**Or do it yourself.** You need a Mac, Node 26 and `gcloud`: see [What you need](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#what-you-need). You also need the ID of a Google Cloud project: see [how to pick or create one](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#3-pick-or-create-a-google-cloud-project). Leave Orca open, and use the Terminal app. Run these lines one by one, with your ID in place of `YOUR_PROJECT`:

```sh
npm install -g @skillguild/heyfleet
gcloud auth login
gcloud services enable pubsub.googleapis.com --project YOUR_PROJECT
gcloud pubsub topics create messages --project YOUR_PROJECT
gcloud pubsub topics create directory --message-retention-duration=31d --project YOUR_PROJECT
heyfleet setup --harness orca --project YOUR_PROJECT
```

If you use Heyfleet in another app or on another computer already, take the same project and leave out the three lines in the middle: Pub/Sub is on, and the topics are there. At the question about the name that receives notices, type the folder name of one of your bots.

Of the part "Install the plugin" below, leave out steps 1 to 3: you have the plugin. Do what stands there under "Give the tools to your bots": the tools and the skill of the bots come from the npm package. For the second app, see [Add another app](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#add-another-app); for another computer, see [A second machine](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#a-second-machine).

## Install the plugin

Set Orca up first, once: [Add another app](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#add-another-app). Give a real bot as the name that receives notices that match no one. Leave Orca open.

1. Ask Orca to install the plugin:

   ```sh
   orca plugin install "$(npm root -g)/@skillguild/heyfleet/plugins/orca"
   ```

   Orca shows what the plugin may do, and a fingerprint. The plugin runs with your user's rights, reads your list of workspaces, and opens a terminal to hand over a notice.
2. If you agree, run the same command again with the fingerprint:

   ```sh
   orca plugin install "$(npm root -g)/@skillguild/heyfleet/plugins/orca" --approve <fingerprint>
   ```

3. Run `orca plugin list`. You should see `local.heyfleet` and `running`. If plugins are switched off in Orca, switch them on in **Settings > Plugins**.

You can also take the plugin from Orca's directory: in steps 1 and 2, write `orca plugin install skillguild-ai.heyfleet` in place of the command there. Then do as the first part of this page says.

### Have the plugin only once

`orca plugin list` shows what you have. `local.heyfleet` is the copy from the npm package; the one from Orca's directory is `skillguild-ai.heyfleet`: use that name wherever this page says `local.heyfleet`. If you see both, keep the one from the directory and remove the other:

```sh
orca plugin uninstall local.heyfleet
```

### Give the tools to your bots

Do this for each bot that should send notices or read its inbox. Put the bot's folder name in place of `YOUR_BOT`:

```sh
orca bot tools add "$(cat ~/.heyfleet/orca/node-path) $(npm root -g)/@skillguild/heyfleet/plugins/orca/bin/server.js" --bot YOUR_BOT --name heyfleet-orca
mkdir -p ~/.orca/bots/YOUR_BOT/skills
mkdir ~/.orca/bots/YOUR_BOT/skills/heyfleet && cp "$(npm root -g)/@skillguild/heyfleet/plugins/orca/skills/heyfleet/SKILL.md" ~/.orca/bots/YOUR_BOT/skills/heyfleet/
```

The first command adds the tools. The others add the skill, a text that tells the bot how to use them. If you see `File exists`, that bot already has a skill with this name, and nothing was copied. Look at that skill before you replace it.

The tools run from the folder where npm put them, so keep this folder in place while a bot uses them. They also call the `orca` command (on Linux `orca-ide`) each time, so keep that installed.

## Use

In your bot's Home Chat, write:

> Call the Heyfleet whoami tool.

Give no name here: a bot's name is its folder name, and another name is refused. The tool gives the bot an address such as `sam/macbook/orca/YOUR_BOT/home`. If you do not see it, ask for it.

- **Send:** "Send a Heyfleet notice to sam/macbook/codex/shop: the build is ready." Put the real address of your other chat there.
- **Read:** "Read your Heyfleet inbox."
- **Version:** Each received notice, job, end of a job (in `inbox` or Orca mail, excluding internal Heyfleet reports), job choice, `send` answer for a confirmed friend, and `log` entry shows the other side's unverified Heyfleet version or says that none is known or recorded (display only).
- **Friends:** Two apps must be friends before they can write to each other. On one machine, ask the agent: "Connect the Heyfleet apps on this computer." You type no command. Across computers, give the agent the friend code of the other side.
- **Jobs:** A chat can hand over a whole job in one message: "Send sam/macbook/codex/shop a Heyfleet job: run the tests and send me what failed." A job from a friend that asks you first waits: the bot's chat shows its choice below the agent's step, with the buttons Start, Do not and From now on always start, or you answer in words in the chat. Orca does not draw a turn that ends silently, so Heyfleet tells the bot to end that turn with one line that a job waits for you. Each friend's jobs ask you first until you set them to start at once, in the panel or by telling the agent. The buttons are a convenience, not a lock. More in [Jobs](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#jobs).
- **Panel:** Heyfleet's icon in Orca's right sidebar opens the panel of Orca's identity: its address and friend code, your friends with their setting for jobs, and which bot chat holds each name, with Orca's title of that chat. A press on such a row opens that chat, and held named chats (other than a bot's Home Chat) also show a **Free** button to give up that name (or ask the agent to free it).

Every notice goes to the bot's chat as Orca mail, and an idle bot starts a turn with it. If a Claude bot chat is already in a turn, Orca brings the mail into that turn at its next step without stopping the turn, or starts a new turn right after if no tool call is left (bots that run Codex have not been tried). Every bot in Orca can get such mail, also a bot without the tools. If Orca does not take the mail, the notice waits until the bot reads its inbox. In a rare case a reminder can come late, but the message is not lost: it stays in the inbox, and the next reminder counts it. If the notice was for a chat that you deleted in Orca, it goes to the bot's Home Chat. There is no hint for it.

While your Mac is idle, the plugin can also reopen a Claude Code chat that has stopped listening. It does this only when Orca is set up for Heyfleet (`heyfleet setup --harness orca`), the Claude app is running and you have not touched the keyboard or mouse for 10 minutes.

The Heyfleet item in Orca's status bar says what is going on. Point at it to read more.

| It shows | What it means |
|---|---|
| `Heyfleet` | All is well. The tooltip says how many notices came in today. |
| `From Codex`, or another app | A notice for Orca from that app came in less than a minute ago. The text of the notice is never shown there. |
| `Set up Heyfleet` | Orca is not set up for Heyfleet yet. Do what [Install the plugin](#install-the-plugin) says first, or, for a plugin from Orca's directory, the first part of this page. The item changes about a minute later. |
| `Heyfleet problem` | No notices come in: Heyfleet does not run, or it cannot reach Google. Run `heyfleet doctor --harness orca`; it says what to do. If it finds nothing, quit Orca and open it again. The item goes back by itself, about two minutes after the problem ends at the latest. |
| `Google login` | The Google login of `gcloud` ran out. Run `gcloud auth login`. The item goes back about a minute later. |

If you use Heyfleet in GitHub Copilot too, this plugin also receives notices for your Copilot chats and wakes them while no Copilot chat is loaded. It receives them also while the GitHub Copilot app is closed. It never opens the app: a wake waits until you open it. There is nothing to set up for it in Orca.

## On a server without a window

The plugin also runs under `orca-ide serve` on Linux (tried on Ubuntu 24.04 with Orca 1.4.319), but only with the full Orca package, for example the `.deb`. Orca's server-only package runs no plugins: `orca-ide plugin list` answers `Plugin service is not available on this runtime`.

Start the full package with its own server:

```sh
ORCA_SERVE_RUNTIME=electron orca-ide serve
```

In a container, such as a GitHub Codespace, Orca may stop at once with a message about namespaces or the zygote. Then its built-in browser cannot start its own sandbox there. `ELECTRON_DISABLE_SANDBOX=1` in front of the command starts it without that sandbox. Do this only on a machine where Orca opens no web pages that you do not trust.

## The orca command on Linux

On Linux you type `orca-ide` in place of `orca` in every command on this page. On many Linux desktops `/usr/bin/orca` is another program, the GNOME screen reader.

The plugin looks for `orca-ide` on `PATH`, then in `~/.local/bin`. If there is none, it takes the `orca` in `~/.local/bin`, which `orca-ide serve` puts there when it starts. It never starts `/usr/bin/orca`, also not through a link.

On 2026-12-22 the plugin ran on a server that had no screen reader. At that time it still looked for `orca`. The search described here has been tested only with made-up files. Not tried: the Orca app with a window on Linux, and a computer that also has the screen reader.

## Update

```sh
npm install -g @skillguild/heyfleet
orca plugin update local.heyfleet
```

If your plugin came from Orca's directory, the second command is `orca plugin update skillguild-ai.heyfleet`. Orca can also update that one by itself; the npm package it cannot. Plugin and command should have the same version: compare `orca plugin list` with `npm ls -g @skillguild/heyfleet`, and update the older one. In a trial on 2026-12-23, with a stand-in for Google, the versions 0.3.0, 0.4.0 and 0.5.1 worked together in every mix; but with 0.3.0 on one side, nobody is told whether a notice was read.

If Orca asks for approval, run the command that it shows. Then copy the skill to each bot again:

```sh
cp "$(npm root -g)/@skillguild/heyfleet/plugins/orca/skills/heyfleet/SKILL.md" ~/.orca/bots/YOUR_BOT/skills/heyfleet/
```

Then start again each Orca chat that uses Heyfleet, or quit Orca and open it again. A chat whose Heyfleet tools started before the update keeps the old version until then.

Do not use `orca plugin restart local.heyfleet`: it stops the plugin and leaves it off. To bring it back, switch it off and on in Orca under **Settings > Plugins**, or quit Orca and open it again.

## Remove

Leave Orca installed and open until this is done: the commands need it.

1. For each bot that has the tools:

   ```sh
   orca bot tools rm heyfleet-orca --bot YOUR_BOT
   rm ~/.orca/bots/YOUR_BOT/skills/heyfleet/SKILL.md
   rmdir ~/.orca/bots/YOUR_BOT/skills/heyfleet
   ```

   If `rmdir` says `Directory not empty`, something else is in that folder. Leave it.

2. Remove the plugin:

   ```sh
   orca plugin uninstall local.heyfleet
   ```

   If it came from Orca's directory, the name is `skillguild-ai.heyfleet`.

Your keys and your notices stay on this computer. To delete them too, see [Remove everything](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#remove-everything).

## What it stores and sends

What Heyfleet stores and sends, and who can read it, is in [Privacy](https://github.com/skillguild-ai/heyfleet/blob/main/PRIVACY.md). It sends nothing to its makers.

## For developers

`core/` in this folder is a copy of the repo's `core/`, made by `npm run build`. Do not edit it here.

The spec is [openspec/specs/harness-plugins/spec.md](https://github.com/skillguild-ai/heyfleet/blob/main/openspec/specs/harness-plugins/spec.md), "Orca plugin is Orca's mailroom". The design is in [docs/design.md](https://github.com/skillguild-ai/heyfleet/blob/main/docs/design.md): the Orca row of the wake table, and "Each plugin".

### What is in it

- `orca-plugin.json`: a trusted worker with `workspace:read` (to find a bot's folder workspace)
  and `terminal:send` (to open and close the terminal a send runs in). The status bar item
  keeps the worker running while the plugin is on, and says what is going on.
- `worker.mjs`: runs on Orca's own Node (24), imports no core file. It starts `bin/mailroom.js`
  on the Node 26 that setup records in `~/.heyfleet/orca/node-path`, starts it again when it
  exits, and opens and closes terminals for it (a line protocol on the child's standard input
  and output, described in `worker.mjs`). Until setup has run it logs one line, shows
  `Set up Heyfleet` on the status bar item, and waits.
- `bin/mailroom.js`: core's mailroom for the `orca` identity (receive, directory, cards, outbox,
  under the lease) and the waker.
- `lib/status.js`: finds out from the store what the status bar item should show.
- `bin/reopen.js` and `lib/reopen.js`: every 5 minutes, one pass at a time, the worker
  runs `bin/reopen.js` on the same Node 26, so only once Orca is set up. A pass reopens at most one Claude Code desktop chat
  that holds a name's `home` and whose listener has stopped (the app stopped its session), with
  the app's link `claude://code/continue?session=<local id>`, and only when Claude runs, is not in
  front, and the Mac has had no keyboard or mouse input for 10 minutes; never a named, archived or
  deleted chat, never one tried in the last hour. About 15 s later it hides Claude again if it was
  hidden and brings back the app that was in front, unless input came after the open. It reads
  the Claude Code identity's store and the app's chat records; it does nothing when the Claude
  Code identity is not set up. docs/design.md, "Reopening a stopped Claude Code home chat when the Mac
  is idle".
- `bin/copilot.js`: Copilot's mailroom and waker, for the time when no Copilot chat is loaded.
  The worker runs it on the Node of `~/.heyfleet/copilot/node-path`, only while Copilot is set up
  and `~/.copilot/settings.json` has the Heyfleet plugin on. Copilot's lease decides between it
  and a loaded chat. It wakes a chat only while the GitHub Copilot app runs. docs/design.md, "Copilot's
  mailroom in the Orca plugin".
- `lib/waker.js`: each notice for an Orca bot goes as one Orca mail, wrapped as `inbox`
  shows it (including the sender's unverified Heyfleet version or that none was received or recorded; internal reports carry none), to the chat the routing picks: a bot's home goes with no `--chat` (its Home Chat), a
  named chat with `--chat <its Orca chat id>`; a name that is no Orca bot goes to the fallback's
  home (`config.json` `fallback`, default `main`), with the addressee named. Accepted (exit 0, `ok: true`, a message id): the notice is read. Refused (a non-zero
  exit with `ok: false` and an error code) or not sent: it stays unread for the bot's `inbox`.
  When Orca refused a named chat and `orca bot chats --bot <id> --all --json` no longer has it, the chat loses its name, and its notices go to the bot's Home Chat.
  Anything else: it stays unread and that chat is not told again. When the mailroom stops, a send that is under way is ended and its terminal closed;
  without a result it counts as "anything else".
- `lib/deliver.js`: the send, `orca orchestration send --to bot:<id> [--chat <id>] --from 'Heyfleet'
  --type handoff --subject 'Heyfleet notice' --body-file <file> --json`, typed into a terminal
  opened in the receiving bot's folder workspace. The notice text is only in the file.
- `bin/server.js`: the tool server for Orca bots (`whoami`, `send`, `inbox`, `friends`, `log`, `show_choice`,
  and the page's own `choice_state` and `choice_press`), added to each bot (see Install). It runs no mailroom; its writes go through the outbox.
- `src/panel.tsx`, `bin/panel.js` and `lib/panel.js`: the panel in Orca's right sidebar. For each request the worker starts
  `bin/panel.js` on Node 26, which does what the `friends` tool does (including freeing held named chats while refusing a bot's `home`) and exits; a chat's title comes from
  `orca bot chats` and is kept nowhere.
- `skills/heyfleet/SKILL.md`: the habit, for a bot's skills folder.

### Which chat calls, and names

- A chat receives notices under a name. An Orca bot's name is its folder name under
  `~/.orca/bots/`. Only a bot that `orca worktree ps` lists as a bot home counts. A deleted bot's
  named chats lose their names after about 10 minutes, and their notices go to the fallback.
- The tool server takes the calling chat from its own `ORCA_AGENT_SESSION_ID` and looks it up
  with `orca worktree ps --json` and `orca bot chats --bot <id> --json`. The Home Chat is
  `<name>/home` without `whoami`. Another own chat of the bot names itself once with `whoami`,
  the bot's name and a chat name (`home` stays with the Home Chat). A worker, or a chat Orca does not list, has no identity: it sends with
  `from` and `reply_to`, and has no inbox.
- Tested live with Orca's Claude chats: two chats at once, home and named routes, the fallback, the
  value missing. Orca's Codex chats were not tried.

### Install from a clone

Use `node core/cli.js setup --harness orca` and `orca plugin install <folder of the clone>/plugins/orca`. For a test, `orca plugin dev load <that folder>` loads it as a development plugin, and `orca plugin dev unload <that folder>` takes it out.
