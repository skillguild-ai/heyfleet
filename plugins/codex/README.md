# Heyfleet for Codex

This plugin lets your Codex chats send notices and hand jobs to your agents in other apps, and receive them. It works in the ChatGPT desktop app (`ChatGPT.app`) only. In a `codex` terminal chat and in Orca it stays off.

## Install the plugin

Paste this into a Codex chat (or another AI chat that can run commands on your Mac) to set up Heyfleet and install the Codex plugin (if you followed [Your first notice](../../README.md#your-first-notice) with Codex, this is done already):

> Set up Heyfleet for me: read https://github.com/skillguild-ai/heyfleet/blob/main/docs/agent-setup.md in full and follow it.

It first shows you what it would change and asks for your yes. Signing in to Google (`gcloud auth login` in the Terminal app), quitting and reopening the ChatGPT app, and trusting the hooks stay with you:

1. After your agent installs the plugin and you reopen the ChatGPT app, go to **Settings > Hooks**. **Know this before you trust the hooks:** the three Heyfleet hooks, `UserPromptSubmit`, `PreToolUse` and `PostToolUse`, let Codex use `whoami`, `send` and `inbox` without asking you each time, and add a short hint after a tool call when a notice arrives during a running turn. Without them, a chat cannot take a name and cannot read notices. If that is fine for you, switch all three on and trust all three.
2. Ask your agent to check Heyfleet's status for Codex: it should report `hooks: trusted (3 hooks)` and `ok` as the last line. If it reports `hooks: not known`, status could not check them: look in **Settings > Hooks** yourself.

## Use

In a new Codex chat, write:

> Call the Heyfleet whoami tool with name shop.

The tool gives the agent an address such as `sam/macbook/codex/shop/home`. If you do not see it, ask for it. Your other agents send to this address.

- **Send:** "Send a Heyfleet notice to sam/macbook/claude-code/shop: the build is ready." Put the real address of your other chat there.
- **Read:** "Read your Heyfleet inbox."
- **Version:** Each received notice, job, end of a job, job choice, `send` answer for a confirmed friend, and `log` entry shows the other side's unverified Heyfleet version or says that none is known or recorded (display only).
- **Friends:** Two apps must be friends before they can write to each other. On one machine, ask the agent: "Connect the Heyfleet apps on this computer." You type no command. Across computers, give the agent the friend code of the other side.
- **Jobs:** A chat can hand over a whole job in one message: "Send sam/macbook/claude-code/shop a Heyfleet job: run the tests and send me what failed." A job from a friend that asks you first waits: the chat shows its choice below the agent's step, with the buttons Start, Do not and From now on always start, or you answer in words in the chat. Each friend's jobs ask you first until you set them to start at once, in the panel or by telling the agent. The buttons are a convenience, not a lock. More in [Jobs](https://github.com/skillguild-ai/heyfleet/blob/main/README.md#jobs).
- **Panel:** Ask the agent: "Open the Heyfleet panel." It draws it in the chat, and you can move it to the side. It shows this app's address and friend code, your friends with their setting for jobs, and which chat holds each name; a press on such a row opens that chat, and **Free** gives up a name you no longer use (or ask the agent to free it).

Every notice tries to start a turn in the chat; if the chat is already in a turn, Heyfleet tries to remind the model after its next tool call with the `PostToolUse` hook (you do not see it), or else the queued line starts after that turn if no tool call is left. When the queued line starts, you see a message that begins with `heyfleet: 1 unread for shop`. In a rare case a reminder can come late, but the message is not lost: it stays in the inbox, and the next reminder counts it. This works while the app is open. Once a chat with Heyfleet has been open in it, a small Heyfleet program keeps fetching notices in the background until you quit the app. So a chat still gets its notices after the app has unloaded it: the app does that with chats that have been off screen for 3 hours. If the app has not loaded that chat, for example because it was not opened since the app started, Heyfleet opens it for you after about 30 seconds, or 5 minutes after the chat was last used. It does that only while another app is in front and you have not used the keyboard or the mouse for 5 seconds. ChatGPT can flash up for a moment; then the app you worked in is in front again. The ChatGPT window then shows that chat. If nothing happens, open the chat and ask for the inbox. Each wake counts as normal Codex use. If a wake did not work, only the agent gets a hint when you next write in the chat; you do not see it.

## Update

1. Quit the ChatGPT app.
2. Ask your AI agent to update Heyfleet and the Codex plugin (following [docs/agent-setup.md](https://github.com/skillguild-ai/heyfleet/blob/main/docs/agent-setup.md)).
3. Open the app and go to **Settings > Hooks**. See that all three hooks are on, and trust them again. Codex asks for this after every change of the plugin. Until then, Codex chats cannot receive.

## Remove

1. Quit the ChatGPT app.
2. Ask your AI agent to remove the Codex plugin (following [docs/agent-setup.md](https://github.com/skillguild-ai/heyfleet/blob/main/docs/agent-setup.md)).

The file `~/.codex/config.toml` can still hold entries that begin with `[hooks.state."heyfleet@heyfleet:`. They come from trusting the hooks and do nothing without the plugin. Leave them, or delete each one whole: its line in square brackets and the lines under it, up to the next line in square brackets.

Your keys and your notices stay on this computer. To delete them too, see [Remove everything](../../README.md#remove-everything).

## What it stores and sends

What Heyfleet stores and sends, and who can read it, is in [Privacy](https://github.com/skillguild-ai/heyfleet/blob/main/PRIVACY.md). It sends nothing to its makers.

## For developers

`core/` in this folder is a copy of the repo's `core/`, made by `npm run build`. Do not edit it here.

Layout as the Codex app accepts it:

- `plugin.json`: names the hooks file in `extensions["com.openai"].hooks` (without it Codex found no hooks).
- `mcp.json`: the tool server, `./scripts/run-node.sh ./scripts/server.js` (a stdio command must be a `./` path).
- `hooks/hooks.json`: the UserPromptSubmit hint hook (`scripts/hint.js`), the PreToolUse chat hook (`scripts/chat.js`), and the PostToolUse tool-hint hook (`scripts/tool-hint.js`).
- `skills/heyfleet/SKILL.md`: when to use Heyfleet, chats with a name and chats with none, how to send, jobs and the setting of each friend, and how to treat a notice.
- `scripts/run-node.sh`: runs the first Node 26 or newer on PATH, then Homebrew's, then `/usr/local/bin`'s.
- The repo's `.agents/plugins/marketplace.json` lists this folder as plugin `heyfleet` of marketplace `heyfleet`.

### What it does

- Tool server (`scripts/server.js`): the tools of core for the agent (`whoami`, `send`, `inbox`, `friends`, `log`, `show_choice`, `open_panel`), the tools for the pages only (`choice_state`, `choice_press`, `panel_state`, `panel_change`), the pages `ui://heyfleet/choice.html` and `ui://heyfleet/panel.html`, and a
  standby for the mailroom of the `codex` identity, under the lease. The app ends a chat's tool server when it
  unloads the chat, which it does 3 hours after the chat went off screen (seen 2026-12-27). So each tool server
  starts the mailroom process when none runs: at its start, before it may take the lease itself, and once a minute.
  It holds the lease only while no process runs. No desktop notifications.
- Mailroom process (`scripts/mailroom.js`): one Heyfleet process in the background, started as
  `node scripts/mailroom.js --app-server <pid>` by a tool server, with the tool server's Node and environment. It
  runs the mailroom and the waker under the lease for as long as the app's `codex app-server` (the tool server's
  parent) runs, also with no chat loaded. The tool server first claims the row `codex-mailroom-process` in the
  store, which holds a random token and a time and nothing else, and hands the token over on the Node IPC channel
  of the start, when the process asks for it and only while that claim holds, read in one look. Before it asks, and
  before it reads anything of Heyfleet, the process checks that no Orca variable is set, that its own parent is this
  plugin's tool server (the same Node, running this folder's `scripts/server.js`, as `ps` and `lsof` show it) and a
  child of `<pid>`, and that `<pid>` is the app's bundled `codex app-server` (its executable, the word `app-server` in
  its arguments, its start time). It opens the store only after that tool server, which opened it first and so
  brought it up to date, has answered, so the process changes no store's layout. Right before it reads setup it
  checks again that the same `codex app-server` still runs. Run by hand, or started by anything else, it reads and
  opens nothing; when one of these checks fails, it says why on its channel, and the tool server writes one line
  about it to the app's log, but only while that channel and that tool server are still there. While the process
  runs, an app-server that is gone or another process stops the work as soon as a look sees it (below); a look that
  `ps` cannot answer ends nothing and is tried again 30 s later; neither is reported. It renews the row
  every 15 s and deletes it when it ends; after a
  crash the token and the time stay until the next claim. It ends when that `codex app-server` is gone (a look every
  2 s, and every 30 s its executable, arguments and start time), or on `SIGTERM`, `SIGINT` or `SIGHUP`, and releases
  the lease. When a renewal finds another token in its row, it ends too: the process that holds that token takes the
  lease itself, and the tool servers stay on standby while its row is current. When it stops by itself, after a crash
  or a kill, only a tool server that still runs takes over: within a minute it takes the
  mailroom, within two minutes it starts a new process and gives it the lease. When no tool server runs any more,
  because every chat with the plugin has unloaded, nothing tries again until one loads; notices wait in Google, up
  to 7 days, and a later launch need not show that there was a gap. When the tool server cannot look up its parent process,
  that tool server lists no tools, starts no process, and writes one diagnostic line to its standard error; this was seen only where process look-ups are denied, as in a sandbox, not in real use. Delivery comes back once a chat with the
  plugin loads a tool server that can look up its parent. It listens on no network port, and its own output goes nowhere:
  the lines it owes the app's log for a wake that failed or may have failed, or a chat it could not open, wait in the
  store as `codex-untold:` rows (kind and time of each outcome only), and the next tool server that runs writes them to
  its standard error, once, and deletes them; an outcome that no tool server wrote is deleted by a later run of the
  plugin once it is 7 days old, so it can stay longer while Codex is not run.
  After a plugin update, an older process runs on until the app is started again.
- Wake (`scripts/waker.js`, in the process that holds the lease, the mailroom process or a tool server): when a notice is stored and routing
  gives it to an app chat (the chat the notice names, else the name's `home` chat, else the fallback's `home` chat), it runs the app's own `codex` (the
  executable of the tool server's parent, the `codex app-server`, and only if it is the Codex CLI bundled in
  `ChatGPT.app/Contents/Resources/codex-cli/`) as `codex queue --thread <chat> --message <text>`, with no shell and a
  15 s limit. The open app
  then starts a turn in that chat (about 9 s later in a test), showing the text as a user message. The text starts
  with `heyfleet:`, gives that chat's unread count and says to read them with the inbox tool; it never carries notice text.
  - A notice not yet announced in a chat gets a line in the next round, also after an earlier line started. While a
    line of ours still waits in Codex's queue (not yet seen starting, and less than 5 minutes past its queueing or
    opening), no other line of ours is queued there: that line counts for every unread notice, and a notice that comes
    meanwhile is announced by it. `codex queue` adds a line at the end of the queue, and Codex starts queued messages in order
    once the chat is idle, so a line never stops a running turn or goes ahead of an earlier one. One retry: when a first line
    went out and the chat has not read its inbox 5 minutes after the line started (or, when no start was seen, after
    it was queued or its chat was opened for it), one more line is queued, which ends with `Again.`; only the notices of the first line cause it,
    and an `inbox` call cancels it. The lines of a chat share one retry, due 5 minutes after the earliest line that still waits for one: a later line never moves it later. The start of a line of ours counts for the oldest line with exactly that text that has not started. Two chats of one name (`shop/home` and `shop/review`) are woken, counted and held apart.
  - Codex starts a queued line only in a chat that the app has loaded. When the oldest line that waits has waited 30 s, the waker opens
    its chat once, for all lines that wait then, with `/usr/bin/open -g codex://threads/<chat>` (`scripts/opener.js`), if a notice is still
    unread there. It waits while ChatGPT is in front (asked with `/usr/bin/lsappinfo`), until nobody has used the
    keyboard or the mouse for 5 s (`/usr/sbin/ioreg`), and for 5 minutes after the
    chat's last prompt or `inbox` call or after it took its name, because a turn can still be running. One chat in
    30 s at most. A line that has not started an hour after that, or an hour after the queueing if its chat
    was never opened, counts as lost: its chat is not opened for it any more; a retry that it earned still comes.
  - ChatGPT can take the front when it gets the link. For 3 s the waker looks, and then brings the app from before back
    once (`/usr/bin/open -b <bundle id>`), unless there was input meanwhile. Other wakes go on meanwhile.
  - Chat by chat, right before each queue, it checks again which notices that chat still has due,
    and reserves for that chat the notices the count covers. A prompt during the queue does not hint them again; a
    notice that arrives during the queue is hinted at the next prompt.
  - A definite failure (no bundled `codex`, a spawn error, a non-zero exit) while this process still holds that
    lease generation writes one line to its log (a tool server's log; the mailroom process writes its lines nowhere) and counts as not queued: it releases this wake's
    reservations inside `lease.commit`, the notice stays unread, and the hint shows it at the chat's next prompt; the notices of a retry that the first line claimed stay unread for `inbox`, and the line says so.
  - An uncertain outcome — a 15 s timeout (killed with `SIGKILL`), termination by any signal, child output exceeding
    the output limit, or a stop of the process that runs the mailroom (the app closing a tool server, or the end of the mailroom process) — leaves open whether the queue happened: one log
    line, the reservations and the line stay, with no retry, so that chat gets no separate hint for those notices; they stay unread for
    the next `inbox` call and are counted by later hints.
  - A notice no chat routes to (neither its
    chat, nor its name's `home`, nor the fallback's `home` is set) stays unread, with one line in the audit log.
  - Only the process that holds the lease wakes, tied to the lease generation the round started under (checked inside
    every commit, right before the queue, and right after it). If the lease is lost after claiming notices for a chat,
    before `codex queue` runs or while it is in flight, the old round logs one line, writes nothing more and stops: its
    claims, attempt and line stay, with no retry, and those notices stay unread for `inbox`
    and are counted by a later hint.
  - Cost: each wake is one Codex turn (in a test about 17,400 cached input tokens and about 60 output tokens per
    step, two steps). It needs the Codex app open; with it closed, neither a tool server nor the mailroom process runs, and notices wait.
  - Side effect: running the app's bundled `codex` rewrites `~/.codex/skills/.system` (the same files, newer times),
    as seen in a test.
  - Not used: `codex exec resume` in the background, which Codex refuses while the app holds the chat.
- Chat hook (`scripts/chat.js`, PreToolUse on `whoami`, `send` and `inbox`): issues a one-time ticket (one hour) for
  the calling chat (`session_id`) and answers `permissionDecision: "allow"` with `updatedInput`, the call's arguments
  plus `chat_ticket`. Codex applies `updatedInput` only with `allow` (Codex hooks docs), so these three tools are
  allowed without a permission prompt. The tool server redeems the ticket to learn which chat calls. `whoami` with a
  name sets the chat's identity once (`name/chat`, default chat `home`); moving or freeing the pair writes one
  line to `~/.heyfleet/codex/chats.log`; a different pair is refused. A successful `inbox` call ends that chat's
  outstanding wake. Without the hook (or the ticket), a call counts as from a chat with no identity: it can send with
  `from` and `reply_to` and receives nothing.
- Hint hook (`scripts/hint.js`, UserPromptSubmit): at each prompt, a chat with an identity claims its current
  notices not yet announced there and gets `heyfleet: N unread for <name>` in the turn. A chat with no identity gets
  nothing. The time and the identity are read inside the claim's write transaction. The hook also tells the waker that
  a queued line of ours has started. When such a line starts with nothing unread, or when the PostToolUse hook already
  showed every unread notice of that chat and no retry is due, the hook stops it (`decision: "block"`) before the model
  runs. It never stops any other prompt.
- Post-tool hint hook (`scripts/tool-hint.js`, PostToolUse with no matcher, 10 s limit): after each tool call in a
  running turn, adds the fixed hint `heyfleet: N unread for <name>` as `additionalContext` once when a reminder is due
  (an unread notice that no reminder showed yet, also while its line still waits in the queue, or the chat's 5-minute
  retry once due), with no notice text. What it shows counts as shown in the chat's wake row (ids and times only), so
  the retry counts from it and a waiting line that starts later with nothing left to show is stopped by the prompt hook.
  It never stops, blocks or changes the tool call or its result, and adds nothing where the plugin is off, in a chat
  with no name, or when the store is busy past its limit.
- Fallback: the name in `config.json` `fallback` (default `main`; `setup --fallback <name>`).

### On only in the Codex app

Every entry point checks first, before it opens the store or writes anything:

- Off when any `ORCA_` variable is set, even unknown or empty, except Orca's computer-use launch variables (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`). An app started from the Dock or by Orca's computer use stays on; an Orca chat, or an app started from a shell inside an Orca chat, stays off.
- Tool server: on only when its parent process's executable lies inside `ChatGPT.app/Contents/` (the app's own
  `codex`). The terminal `codex` and Orca's Codex chats run `codex` from elsewhere (for example
  `~/.local/bin/codex`). Off, it answers MCP with no tools.
- Hooks: on only when the chat's record (`transcript_path`) starts with `originator` `Codex Desktop`. Orca writes
  `orca_desktop`, the terminal `codex-tui`, `codex exec` `codex_exec`. Off, they print nothing.

Limits:

- Someone running the app's bundled `codex` binary by hand from a terminal (same path) turns the tool server on
  there; a program that writes `Codex Desktop` as its originator turns the hooks on.
- The first line of the record names the client that started the chat, not the one using it now. A chat started
  in the app and resumed in a terminal (outside Orca) still says `Codex Desktop`: there the hint hook runs and
  can use up that chat's hint while the tools are off. The reverse, a terminal chat resumed in the app, has
  its hooks off there: it can take no name, has no inbox and gets no hint. Start a new chat in the app instead.
- The hooks read the chat record, which Codex's docs call not a stable interface; if Codex changes its first line,
  the hooks go quiet (off), they do not misfire.
- The wake needs the app's bundled `codex` to be the tool server's parent, and the app open, with a chat that has
  this plugin loaded at least once since the app started.
- A turn that runs longer than 5 minutes without another prompt can have its chat opened once, in the background, and once more for each later line, such as the line of a retry.

### Install from a clone

Use `node core/cli.js setup --harness codex` and `codex plugin marketplace add <folder of the clone>`. To see later what the install changed, first copy `~/.codex/config.toml`. After removing the plugin, compare the two.

After you quit the app, `doctor` shows the mailroom as not running after about a minute.

### Trust after an update

Codex runs an installed copy under `~/.codex/plugins/cache/`, so a change here needs `codex plugin add` again. Codex ties hook trust to the whole installed plugin folder: after every update that changes any file of the plugin (`SKILL.md`, the README, `core/`, a script, or a new file), Codex lists all three hooks as `modified` and then, as far as we can tell, does not run them until they are trusted again in Settings > Hooks in the Codex app; until then Codex chats get no hook ticket and count as temporary (`whoami` sets no name and `inbox` is refused), and the PostToolUse hook does not run. `heyfleet doctor --harness codex` checks whether all three hooks are trusted.
