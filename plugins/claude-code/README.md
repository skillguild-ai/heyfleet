# agent-msg plugin: claude-code

The Claude Code plugin of agent-msg. It works in Claude Code inside the Claude desktop app only, and switches itself off in the `claude` command line and in Orca chats (every entry point checks `CLAUDE_CODE_ENTRYPOINT=claude-desktop` and no `ORCA_*` variable first).

- `.mcp.json`: the tool server (`bin/server.js`): `whoami`, `send`, `inbox`, `friends`, and the identity's mailroom under the lease.
- `hooks/hooks.json`: `UserPromptSubmit` gives the fixed hint `agent-msg: N unread for <name>` once per notice per chat (`bin/prompt.js`); `Stop` arms one background waiter per chat (`bin/waiter.js`, `async` + `asyncRewake`, hook timeout 24 h) that wakes an idle chat for a wake-on notice, and that, at the end of its lifetime with nothing to announce, wakes the chat holding a name's `home` once with a fixed line so it keeps listening (one small turn a day); `SessionStart` on `resume` runs the same waiter, so a chat the Orca plugin reopened listens again with no turn (issue 65); every hook that runs in a chat with an identity records the chat's process (`claude-code/chat/<session_id>` in the store: its pid and the app's local chat id), which the Orca plugin reads to tell a stopped home chat; `PreToolUse` denies the file and shell tools access to `~/.agent-msg` (`bin/guard.js`); `PreToolUse` on `whoami`, `send` and `inbox` gives the call a one-time ticket that tells the tool server which chat calls (`bin/chat.js`).
- `skills/agent-msg/`: the habit: the first-use question (persistent name or temporary chat), a notice plus a link, and a notice is never an order.

A chat holds an identity, `name/chat` (chat name default `home`), once it calls `whoami` with a name; it is set once, and a different pair is refused. The `PreToolUse` hook (`bin/chat.js`) issues a one-time ticket (one hour) for the chat's session id and adds it to the call's arguments as `chat_ticket` (`updatedInput`, with no permission decision, so the user's own permission rules still apply); the tool server redeems it. Moving a pair to a new chat writes one line to `~/.agent-msg/claude-code/chats.log`. Only a chat with an identity gets hints, wakes and `inbox`; a notice goes to the chat it names, else to the name's `home` chat, else to the fallback's `home` chat (`config.json` `fallback`, default `main`; an older `botFather` key is read when `fallback` is absent), else it stays unread with one audit line. A chat with no identity (a worker, or a call without the hook) can send with `from` and `reply_to` only.

`core/` in this folder is a copy of the repo's `core/`, made by `npm run build`. Do not edit it here.

## Trial in the Claude desktop app (task 15.2), and how to undo it

Needs the owner's yes: setup makes this Mac's Claude Code identity, two Google subscriptions and a published card in `<project>`, and install changes `~/.claude`. Work in Terminal, not inside Orca, from a clone of `skillguild-ai/agent-msg` (`cd <clone>`). Every `claude` command below runs with `env -u CLAUDE_CONFIG_DIR` so that it targets `~/.claude`, not an Orca profile.

### Before

1. Quit the Claude desktop app (Claude > Quit). Leave it closed until step 9.
2. Confirm the Google account and project: `gcloud config get-value account` and `gcloud config get-value project` show the account and project to use. If another identity on this Mac was set up already, use the same account, project and robot: see `~/.agent-msg/<harness>/config.json`.
   - The project needs two shared topics, `messages` and `directory` by default (`gcloud pubsub topics list --project <project>`); setup does not create them. If they do not exist, create them once, with permission: `gcloud pubsub topics create messages --project <project>` and `gcloud pubsub topics create directory --message-retention-duration=31d --project <project>` (or pass `--messages-topic <name>` and `--directory-topic <name>` to setup if using custom topic names).
3. Write down what exists now, in a folder of your own (here `~/agent-msg-trial-15/before`):
   - `mkdir -p ~/agent-msg-trial-15/before`
   - `ls -la ~/.agent-msg > ~/agent-msg-trial-15/before/agent-msg.txt 2>&1`
   - `gcloud pubsub subscriptions list --project <project> --format='value(name)' > ~/agent-msg-trial-15/before/subscriptions.txt`
   - `cp ~/.claude/settings.json ~/agent-msg-trial-15/before/claude-settings.json`
   - `ls ~/.claude/plugins/cache > ~/agent-msg-trial-15/before/plugin-cache.txt`
   - for each Orca Claude profile: `cp "$HOME/Library/Application Support/orca/claude-profiles/<id>/home/settings.json" ~/agent-msg-trial-15/before/orca-<id>-settings.json`

### Set up and install

4. If `~/.agent-msg/claude-code` did not exist in step 3: `node core/cli.js setup --harness claude-code --account <account> --project <project>` (add `--robot <email>` if the other identities use one). During its checks in a terminal, setup asks once which fallback name receives notices that match no one (offering `main`); pass `--fallback <name>` to set it without asking (without a terminal or `--fallback`, it records `main` and names `--fallback` to change it). When a pair on this Mac can be connected or updated, setup offers to run `agent-msg connect` in a terminal (without a terminal it only names the command); you can also run `agent-msg connect` later. It prints this identity's friend code. Write down the identity id and the two subscriptions it made (`inbox-<id>`, `dir-<id>`): `node core/cli.js doctor --harness claude-code` names them, along with the fallback, and should end in "ok".
5. `env -u CLAUDE_CONFIG_DIR claude plugin marketplace add "$PWD" --scope user` (with a local folder marketplace, Claude Code runs the plugin live from this checkout folder rather than `~/.claude/plugins/cache`, so keep this folder in place while the plugin is installed).
6. `env -u CLAUDE_CONFIG_DIR claude plugin install agent-msg@agent-msg --scope user`
7. Write down what the trial added: diff `~/.claude/settings.json` against the copy (expect `extraKnownMarketplaces.agent-msg` and `enabledPlugins["agent-msg@agent-msg"]`), and `ls ~/.claude/plugins/cache` against the list.
8. Orca may copy these two entries into its Claude profiles (the spike saw it copy them into the active one). While they are there, the plugin stays off in Orca chats (it checks for Orca's variables first).

### Try it

9. Open the Claude desktop app. Open a Code chat in an unrelated folder (for example `~/Desktop`). Type: "Call the agent-msg whoami tool with name test15." It answers with the full address `<person>/<machine>/claude-code/test15/home` and the friend code. Use that full address below.
10. Make friends with the sending side (for example a Codex chat, or another identity shop-helper names). On one machine, accepting setup's offer or running `agent-msg connect` in a terminal connects both apps without exchanging codes. Across machines (or by hand), in the Claude chat: "Call agent-msg friends with action add and code <the other side's full 52-character code>." On the other side, add this identity's full friend code the same way. Then call `friends` (list) on both sides and check that each shows the other as a friend. Do not send before both do.
11. Leave the Claude chat idle. From the other side, send a short notice to the full address `<person>/<machine>/claude-code/test15` with wake on.
12. Expected: the idle Claude chat starts a turn by itself with "agent-msg: 1 unread for test15", and its `inbox` call shows the exact text. Typing a prompt afterwards gives no second hint.

### Undo: remove only what the trial added

1. Quit the Claude desktop app.
2. `env -u CLAUDE_CONFIG_DIR claude plugin uninstall agent-msg@agent-msg --scope user`
3. `env -u CLAUDE_CONFIG_DIR claude plugin marketplace remove agent-msg --scope user` (without `--scope` it removes the marketplace from every scope).
4. `~/.claude/plugins/cache/agent-msg/`: delete it only if it was not in the step-3 list.
5. Orca's copies: in each `~/Library/Application Support/orca/claude-profiles/<id>/home/settings.json`, look for `extraKnownMarketplaces.agent-msg` and `enabledPlugins["agent-msg@agent-msg"]`. Remove them only with the owner's permission.
6. Keep everything that existed before the trial: settings, other plugins and their cache, `~/.agent-msg` (identities and mail) and the subscriptions.

### Removing the identity for good (separate from uninstalling)

Only if agent-msg is dropped on this Mac, and only for what step 4 created: delete `~/.agent-msg/claude-code`, and the two subscriptions `inbox-<id>` and `dir-<id>` (`gcloud pubsub subscriptions delete <name> --project <project>`). The published card cannot be recalled: it stays on the `directory` topic until it expires (at most 30 days). Friends keep its keys until they remove it.
