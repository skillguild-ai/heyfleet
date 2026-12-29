# Set up Heyfleet: a guide for an AI agent

You are an AI agent, and your user asked you to set up Heyfleet on their Mac. Heyfleet lets their agents in different desktop apps send each other short messages, called notices, and hand each other jobs. This guide is for macOS only. Read this text to the end before you start. Every step first looks whether it is done already, so you can start from the top at any time, also in a new chat. If you got only a part or a summary of this text, get all of it: `https://raw.githubusercontent.com/skillguild-ai/heyfleet/main/docs/agent-setup.md`.

## Rules

- **Ask once.** Show your user the plan (part 2) and wait for a yes. After that, ask again only for something that is not in the plan.
- **Some steps are for your user only:** the Google login, switching on and trusting the Codex hooks, the approval of the plugin in Orca, and quitting and opening apps. Do not do these yourself, and do not look for a way around them. Say what to click or run, and what they will see. Then wait.
- **No secrets.** Do not print tokens or keys. Do not open files in `~/.heyfleet`; use the `heyfleet` command. If a message says to repair or delete something there, show it to your user: that step is theirs. Addresses, friend codes and the name of the account are fine in this chat, but not in a public place, such as an issue.
- **Never delete** a Google project, topic or subscription, and do not tell your user to. If a message of Heyfleet proposes it, show the message and leave the decision to your user.
- **Never use `sudo`,** and do not install Homebrew yourself. If something needs a password, give your user the command.
- **When a step fails,** do what the message says; Heyfleet puts it after `problem:`. If the same step fails twice, stop and show your user the message.

## Where you run

- **In a sandbox:** you need the internet and may have to write in the home folder. If you cannot, ask your user to allow it, or give them the command to run in the Terminal app and ask what it printed.
- **Inside an app that still needs setup or a plugin:** leave that app open, and do everything else first, up to part 7. Then ask your user to quit it, open it again, and write the sentence below in a chat. Orca needs no restart.

  > Go on with the Heyfleet setup: read https://github.com/skillguild-ai/heyfleet/blob/main/docs/agent-setup.md in full and follow it from the top.

- **In a terminal,** as `claude`, `codex`, `agy`, `copilot` or any other agent: you can do the whole setup, but you have no Heyfleet tools there. Your user does parts 8 and 9 in the desktop apps.
- **If `echo "$CLAUDE_CONFIG_DIR"` prints a folder** (Orca sets one): put `env -u CLAUDE_CONFIG_DIR` before each `claude` command. Otherwise the plugin goes to a place that the Claude app does not read.

## 1. Look, and change nothing

```sh
ls -d /Applications/Claude.app /Applications/ChatGPT.app /Applications/Antigravity.app "/Applications/GitHub Copilot.app" /Applications/Orca.app
command -v claude codex agy copilot orca brew gcloud
claude plugin list; codex plugin list; agy plugin list; copilot plugin list; orca plugin list
node --version
npm ls -g @skillguild/heyfleet
npm view @skillguild/heyfleet version
heyfleet doctor
gcloud auth list --format='value(account,status)'
gcloud projects list --format='value(projectId)'
gcloud pubsub topics list --quiet --project YOUR_PROJECT --format='value(name,messageRetentionDuration)'
```

Run each line by itself. An error is an answer too: it says what is missing.

- **Apps:** each app but Antigravity needs its own command line tool. The table under [What you need](../README.md#what-you-need) has the pairs, and the name of each app in Heyfleet commands. If `orca` is not found but the app is there, write `/Applications/Orca.app/Contents/Resources/bin/orca` in its place everywhere. Without `agy`, use the other way on the page of Antigravity; the plugin is there if the folder `~/.gemini/config/plugins/heyfleet` is. If another tool is missing, ask your user to install it from the maker of the app, or leave that app out and say so in the report.
- **A plugin from the directory of its app:** your user may have the plugin already, but not the command. Then `plugin list` shows it under a name of its own: `skillguild-ai.heyfleet` in Orca, and in Claude Code and Copilot with another name behind the @ than in heyfleet@heyfleet, which is the one of the npm package. Keep it, and do not install the one of the npm package beside it. Everything else in this guide is still to do. If both are there, put into the plan that you remove the one of the npm package, with the commands under "Have the plugin only once" on the page of that app.
- **Node** must be 26 or newer.
- **Heyfleet:** before the first install, it is normal that the command is not found. `doctor` changes nothing of Heyfleet's; two side files of its database can appear. It lists each app that is set up, with its project. If an app is set up already, keep its project, and do not ask for another one.
- **Google:** if `projects list` asks for a login, the login is missing or has run out. Then ask your user for it now, as in step 1 of part 4, because the plan needs what you see here. If `gcloud` itself is missing, look here again after the login, before you create anything. Run the last line for each project that could be the right one. An error there mostly means that Pub/Sub is off. If a project has the topics `messages` and `directory`, they may come from Heyfleet on another computer: ask in part 2.

## 2. Show the plan and ask

If your user wrote "Go on with the Heyfleet setup", they agreed to the plan before: ask only what you cannot find out yourself. Otherwise tell them in a short list:

- what is there and what is missing;
- what you will install or update: Node, `gcloud`, Heyfleet, and a plugin in each app;
- what the plugins may do: in Codex, Antigravity and GitHub Copilot, the plugin approves its own tools whoami, send and inbox, so the agent uses them without asking each time. In GitHub Copilot the start tool heyfleet_start_tools runs with no approval card too. It only asks Copilot, once per extension process, to start Heyfleet's own tools again in a chat that lost them, keeps nothing, and is called when the agent's model judges it needed. Copilot starts its small extension only for a call, and the process, about 43 MB, stays until the chat unloads, also when the chat's tools work or Heyfleet is off there; an older Copilot may instead ask for the launch and run it briefly each time a chat loads. Copilot may list the tool also where the plugin is off; a call there starts the extension's process all the same, which starts no server and only says that Heyfleet is off. Whether the extension may launch stays Copilot's decision. The whole explanation is on the GitHub Copilot plugin's page (plugins/copilot/README.md, Use). For the tool friends, the app decides whether it asks;
- what changes in their Google project: Pub/Sub is switched on, and gets two topics and two subscriptions for each app. Billing is between them and Google. The free monthly amount of Pub/Sub is enough for one computer, but two that run day and night can use a little more. Every notice starts a turn in the chat it wakes ([more on both](../README.md#what-it-costs));
- who can read what: notices and keys lie on this Mac as plain text. Anyone permitted to read the corresponding messages in the Google project sees when a message went to which app, its length, its kind (such as a notice or a friend request), and the publishing process's unencrypted Heyfleet version (when valid), but not the text; anyone permitted to read the corresponding cards sees each app's address, public keys, unencrypted Heyfleet version (when valid), and Google account ([more](../README.md#who-can-read-the-messages));
- that the apps on this Mac become friends, so that they can write to each other. A job from a friend asks them first until they set that friend to start at once, in the panel or by telling their agent; that the apps are all theirs changes nothing about it;
- that you will ask them to quit and open the apps, which stops the work that runs in them.

Then ask, all at once:

1. Is Heyfleet on another computer of theirs, or will it be? Then both need the same project, and this Mac needs a short name of its own, such as "studio". Ask for both, and read [A second machine](../README.md#a-second-machine) now.
2. Which apps? At least two on this Mac, or one if another computer has Heyfleet.
3. Which Google account, if there are several, and which project: one from the list, or the ID for a new one? The rules for an ID are in the [README](../README.md#3-pick-or-create-a-google-cloud-project). If the project has the two topics but Heyfleet is on no other computer: what are they for?
4. Under which name should the chat in each app receive notices? Propose `main`. If a chat has that name already, it moves to the new chat.
5. With Orca: which bots get the tools, and which one receives the notices that match no name? A bot's name is its folder name. Take the names from `orca worktree ps`, which marks each bot with "home of bot"; the folder `~/.orca/bots` also holds bots that are gone.
6. May I go on?

## 3. Install Node, `gcloud` and Heyfleet

Install only what is missing or too old. The commands for Node and `gcloud` are under [What you need](../README.md#what-you-need). For Heyfleet, compare the two `npm` lines of part 1. If it is missing, run `npm install -g @skillguild/heyfleet`. If it is older, first ask your user to quit the apps that have the plugin, but not Orca and not the app you run in; then run the same command. Claude Code chats that stay open, also in Orca or in a terminal, show hook errors until they are opened again. If you run in the Claude app, that holds for your own chat too: do not use Heyfleet in it before part 7.

**Check:** `heyfleet doctor` runs. `problem: not set up` is right at this point.

The README and the page of each app are now on this Mac too, in the folder that `echo "$(npm root -g)/@skillguild/heyfleet"` prints. Read them there: they fit the installed version.

## 4. Google

With several accounts, add `--account <email>` to each `gcloud` command here and to `heyfleet setup`, and leave the settings of `gcloud` as they are.

1. **Login, if it is missing.** Ask your user to run `gcloud auth login` in the Terminal app. A browser opens; they pick their account and allow access. **Check:** `gcloud projects list` works.
2. **Project.** For a new one, run `gcloud projects create YOUR_PROJECT`. If the ID is taken, ask for another one. If Google first wants something from your user, such as accepting its terms, give them the message with its link. **Check:** `gcloud projects describe YOUR_PROJECT` works.
3. **Pub/Sub and the topics.** Run what is missing from step 4 of the [README](../README.md#4-switch-on-pubsub-and-make-two-topics). If a topic with one of the names belongs to something else, use other names, as the README says there. **Check:** the `topics list` line of part 1 shows `messages`, and `directory` with `2678400s` (31 days).

## 5. Set up each app

An app needs setup if `doctor` does not list it, or says `run heyfleet setup` for it. If an app is set up, but its `address:` or `fallback:` differs from the answers in part 2, say so and ask before you run setup again: a new machine name changes the address of every app on this Mac, and friends on another computer keep the old one until they remove and add these apps again.

Ask your user to quit, with Command-Q, only the apps that need setup or a plugin (part 6), but not Orca, and not the app you run in. Then run this for each app that needs setup. It takes about 30 seconds each time.

```sh
heyfleet setup --harness <name> --project YOUR_PROJECT
```

- With another computer, add `--machine <name>` with the name from question 1, for every app.
- If the name from question 4 is not `main`, add `--fallback <name>` with it. For Orca, always add `--fallback <bot>` with the bot from question 5. The chat with this name also gets the notices that match no other name.
- If setup asks something, an empty answer is right.

Then make the apps friends with `heyfleet connect`. You run it, not your user; the yes to your plan covers it. In an app with the Heyfleet tools, `friends` with the action `connect` does the same. Every friend made so asks first for jobs.

**Check:** setup prints `friend code:` for each app. `connect` names each pair as `connected`, or counts it under `already friends`, with `0 failed`. `heyfleet doctor` ends with `ok`, or with `1 problem` if that is only the Codex hooks, which your user switches on and trusts in part 7. This proves the setup only, not the plugins.

## 6. Install the plugins

You saw in part 1 which apps have the plugin. If it came from the directory of its app, install nothing here; for Orca, only the tools and the skill of the bots are left to add. If it is there and you did not update Heyfleet, there is nothing to do, except for the bots of Orca. If you updated Heyfleet, do the rest of the section "Update" (for Copilot "Refresh") of the app's page: the `npm install` is done already. Claude Code and Copilot need no other command, only to be opened again in part 7. If it is not there, do the section "Install the plugin": [Claude Code](../plugins/claude-code/README.md#install-the-plugin), [Codex](../plugins/codex/README.md#install-the-plugin), [Antigravity](../plugins/antigravity/README.md#install-the-plugin), [GitHub Copilot](../plugins/copilot/README.md#install-the-plugin), [Orca](../plugins/orca/README.md#install-the-plugin).

Run only the install commands there. Stop where the page tells the user to open the app: part 7 goes on from there. **Orca** must be open for its commands; if it is closed, ask your user to open it. It is different in three places:

- The first `orca plugin install` stops and shows what the plugin may do, and a fingerprint. `orca plugin update` can stop in the same way. Show this to your user. If they agree, they run the command with `--approve` themselves in the Terminal app.
- For `orca bot tools add`, do not read the Node path from the file. Take it from the line `node-path:` of `heyfleet doctor --harness orca`, without the version in brackets.
- Look at each chosen bot, also when the plugin is there already: `orca bot tools --bot <bot>` lists its tools. Add the tools and the skill where they are missing.

**Check:** the `plugin list` commands of part 1 show `heyfleet`; without `agy`, the folder from part 1 is there. For Orca, the list shows `local.heyfleet`, or `skillguild-ai.heyfleet` if it came from Orca's directory, and `running`. Each app shows the plugin once. For a plugin from a directory, `plugin list` shows the same version as `npm ls -g @skillguild/heyfleet`; if not, tell your user which of the two is older.

## 7. Open the apps

Ask your user to open the chosen apps that are closed now. If you run inside an app that you changed, its turn is last: see [Where you run](#where-you-run).

**Codex:** the ChatGPT app must have been restarted after the plugin came in. If you run inside it, do this after the restart. Before you ask for the trust, say what it means: the three Heyfleet hooks let Codex use the tools whoami, send and inbox without asking each time, and remind a running turn after a tool call; without them a Codex chat cannot receive notices. If your user agrees, they open **Settings > Hooks** in the ChatGPT app, switch all three Heyfleet hooks on, and trust all three.

**Check:** `heyfleet doctor` ends with `ok`, and Codex shows `hooks: trusted (3 hooks)`. Until all three hooks are on and trusted, `1 problem` is right. With `hooks: not known`, ask your user to look in **Settings > Hooks**.

## 8. Give the chats their names

Only a chat inside the desktop app can take a name. If you run in such a chat and have the Heyfleet tools, call `whoami` with no name first. If the answer says `this chat: no name`, call `whoami` with the name from question 4. Otherwise keep the name it shows. In Orca, give no name: the Home Chat of a bot has its name already, and other chats stay without one.

For all other apps, send your user one message with a line for each app. Where a chat has the name already, for example from an earlier try, they keep it. Elsewhere they open a new chat and write this, with their name in place of `main`:

> Call the Heyfleet whoami tool with name main.

In Orca they write it in the bot's Home Chat and leave out "with name main": the bot's name is its folder name. If Claude Code or Orca asks whether it may use a Heyfleet tool, they allow it, for always if they can choose: a chat that is woken would wait for the answer. Tell them to keep these chats: a deleted chat receives nothing.

**Check:** each chat shows its address, such as `sam/macbook/codex/main/home`. `heyfleet doctor` shows `mailroom: running` for every chosen app. If one says `not running`, ask your user to write something in the named chat of that app, and look again after a minute. For Orca that does not help: ask them to keep Orca open and go to **Settings > Plugins**. There they switch the Heyfleet plugin on, or off and on again if it is on already.

## 9. Send test notices in a ring

With only one app on this Mac, go on with part 10. Otherwise each app sends one notice to the next, and the last one to the first. So every app sends and receives once. You can work out an address: the `address:` of the app from `doctor`, then `/<name>/home`.

If your own chat has a name, call `send` for your app. For the others, send your user one message with a line for each app, with the real address already in it:

> Send a Heyfleet notice to sam/macbook/codex/main/home: Test from Claude Code, no answer needed.

`published` means only that Google took the notice. After some seconds the receiving chat should start by itself, with a message that begins with `heyfleet:`, or in Orca with a mail. Waking a chat does not always work: if nothing comes in a minute, they write "Read your Heyfleet inbox" there.

**Check:** your user sees the text of a notice in every chat of the ring. Only then say that it works. If one did not arrive, run `heyfleet doctor` and look under [When something is wrong](../README.md#when-something-is-wrong). If that does not help, say plainly which way did not work, and show the lines of `doctor` that name a problem.

## 10. The other computer, and the report

If Heyfleet is on another computer too, `connect` does not reach it. Do steps 5 to 7 of [A second machine](../README.md#a-second-machine) with your user: the apps exchange their friend codes, and one notice goes in each direction. If the other computer is not ready, leave this open.

Then tell your user in a few lines: which apps are set up and which were left out, the address of each chat, which test notices arrived, what is still open, the other computer included, and that [Everyday use](../README.md#everyday-use), with its part [Jobs](../README.md#jobs), and [Remove everything](../README.md#remove-everything) in the README say how to go on and how to take it back.
