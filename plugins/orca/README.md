# agent-msg plugin: orca

The Orca plugin of agent-msg (issue 17; spec `openspec/specs/harness-plugins/spec.md`,
"Orca plugin is Orca's mailroom"; `docs/design.md`, the Orca row of the wake table and
"Each plugin"). It carries notices between Orca and the other harnesses only: Orca bots talk to
each other by Orca mail.

`core/` in this folder is a copy of the repo's `core/`, made by `npm run build`. Do not edit it here.

## What is in it

- `orca-plugin.json`: a trusted worker with `workspace:read` (to find a bot's folder workspace)
  and `terminal:send` (to open and close the terminal a send runs in). The status bar item
  keeps the worker running while the plugin is on.
- `worker.mjs`: runs on Orca's own Node (24), imports no core file. It starts `bin/mailroom.js`
  on the Node 26 that setup records in `~/.agent-msg/orca/node-path`, starts it again when it
  exits, and opens and closes terminals for it (a line protocol on the child's standard input
  and output, described in `worker.mjs`). Until setup has run it logs one line and waits.
- `bin/mailroom.js`: core's mailroom for the `orca` identity (receive, directory, cards, outbox,
  under the lease) and the waker.
- `bin/reopen.js` and `lib/reopen.js` (issue 65): every 5 minutes, one pass at a time, the worker
  runs `bin/reopen.js` on the same Node 26. A pass reopens at most one Claude Code desktop chat
  that holds a name's `home` and whose listener has stopped (the app stopped its session), with
  the app's link `claude://code/continue?session=<local id>`, and only when Claude runs, is not in
  front, and the Mac has had no keyboard or mouse input for 10 minutes; never a named, archived or
  deleted chat, never one tried in the last hour. About 15 s later it hides Claude again if it was
  hidden and brings back the app that was in front, unless input came after the open. It reads
  the Claude Code identity's store and the app's chat records; it does nothing when the Claude
  Code identity is not set up. design.md, "Reopening a stopped Claude Code home chat when the Mac
  is idle".
- `lib/waker.js`: each wake-on notice for an Orca bot goes as one Orca mail, wrapped as `inbox`
  shows it, to the chat the routing picks: a bot's home goes with no `--chat` (its Home Chat), a
  named chat with `--chat <its Orca chat id>`; a name that is no Orca bot goes to the fallback's
  home (`config.json` `fallback`, default `main`; an older `botFather` key is read when `fallback`
  is absent), with the addressee named. Accepted (exit 0, `ok: true`, a message id): the notice is read. Refused (a non-zero
  exit with `ok: false` and an error code) or not sent: it stays unread for the bot's `inbox`.
  Anything else: it stays unread and that chat is not told again. Wake-off notices wait for
  `inbox`. When the mailroom stops, a send that is under way is ended and its terminal closed;
  without a result it counts as "anything else".
- `lib/deliver.js`: the send, `orca orchestration send --to bot:<id> [--chat <id>] --type handoff
  --subject 'agent-msg notice' --body-file <file> --json`, typed into a terminal opened in the
  receiving bot's folder workspace. The notice text is only in the file.
- `bin/server.js`: the tool server for Orca bots (`whoami`, `send`, `inbox`, `friends`), given to
  a bot by whoever keeps it (below). It runs no mailroom; its writes go through the outbox.
- `skills/agent-msg/SKILL.md`: the habit, for a bot's skills folder.

## Which chat calls, and names

- A chat receives notices under a name. An Orca bot's name is its folder name under
  `~/.orca/bots/`. Only a bot that `orca worktree ps` lists as a bot home counts. A deleted bot's
  named chats lose their names after about 10 minutes, and their notices go to the fallback.
- The tool server takes the calling chat from its own `ORCA_AGENT_SESSION_ID` and looks it up
  with `orca worktree ps --json` and `orca bot chats --bot <id> --json`. The Home Chat is
  `<name>/home` without `whoami`. Another own chat of the bot names itself once with `whoami`,
  the bot's name and a chat name (`home` stays with the Home Chat). A worker, or a chat Orca does not list, has no identity: it sends with
  `from` and `reply_to`, and has no inbox.
- Status: supported for Orca's Claude chats; the live checks of issue 17 (two chats at once, home
  and named routes, the fallback, the value missing) passed on 2026-12-20. Orca's Codex chats were
  not tried.

## Set up and install

1. `agent-msg setup --harness orca` (records Node 26 and gcloud's folder too). During its checks
   in a terminal, setup asks once which name receives notices that match no one (offering
   `main`); pass `--fallback <name>` to set it without asking. When a pair on this Mac can be
   connected or updated, setup offers to run `agent-msg connect` in a terminal (without a terminal
   it only names the command); you can also run `agent-msg connect` later.
2. Install the plugin from this folder: `orca plugin install <this folder>` (or, for a test,
   `orca plugin dev load <this folder>`). Orca prints what it would grant and an approval
   fingerprint; the owner approves with `--approve <fingerprint>`.
3. For each bot that should send and read notices, whoever keeps the bot adds the tool server:
   `orca bot tools add '<node 26> <this folder>/bin/server.js' --bot <bot> --name agent-msg`,
   and puts `skills/agent-msg/` into that bot's skills folder. The tool server runs from
   `<this folder>/bin/server.js`, so keep this folder in place while any bot uses it.

`orca plugin restart local.agent-msg` stops the plugin and leaves it off. To bring it back, switch it off and on in Orca under Settings > Plugins, or quit Orca and open it again.

Remove: `orca plugin uninstall local.agent-msg` (or `orca plugin dev unload <this folder>`), and
`orca bot tools rm agent-msg --bot <bot>` for each bot that has the tool server.
