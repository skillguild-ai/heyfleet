# agent-msg plugin: codex

`core/` in this folder is a copy of the repo's `core/`, made by `npm run build`. Do not edit it here.

The Codex plugin (issue 16). Layout as the Codex app spike (task 3) found Codex accepts it:

- `plugin.json`: names the hooks file in `extensions["com.openai"].hooks` (without it Codex found no hooks).
- `mcp.json`: the tool server, `./scripts/run-node.sh ./scripts/server.js` (a stdio command must be a `./` path).
- `hooks/hooks.json`: the UserPromptSubmit hint hook, `scripts/hint.js`, and the PreToolUse chat hook, `scripts/chat.js`.
- `skills/agent-msg/SKILL.md`: the first-use question (persistent name or temporary chat), how to send, and how to treat a notice.
- `scripts/run-node.sh`: runs the first Node 26 or newer on PATH, then Homebrew's, then `/usr/local/bin`'s.
- The repo's `.agents/plugins/marketplace.json` lists this folder as plugin `agent-msg` of marketplace `agent-msg`.

## What it does

- Tool server (`scripts/server.js`): the four tools of core (`whoami`, `send`, `inbox`, `friends`) and the mailroom
  of the `codex` identity, under the lease. The Codex app keeps the tool server up between turns, so the mailroom
  runs while the app has a chat loaded. No desktop notifications (the owner's choice, 2026-12-19).
- Wake (`scripts/waker.js`, in the tool server that holds the lease): when a wake-on notice is stored and routing
  gives it to an app chat (the chat the notice names, else the name's `home` chat, else the fallback's `home` chat), it runs the app's own `codex` (the
  executable of the tool server's parent, and only if it is the Codex CLI bundled in
  `ChatGPT.app/Contents/Resources/codex-cli/`) as `codex queue --thread <chat> --message <text>`, with no shell and a
  15 s limit. The open app
  then starts a turn in that chat (about 9 s later in the trial), showing the text as a user message. The text starts
  with `agent-msg:`, gives that chat's unread count and says to read them with the inbox tool; it never carries notice text.
  - One queued wake per receiving chat at a time: none again until that chat calls `inbox`, or 15 minutes after the
    last. Two chats of one name (`kb/home` and `kb/review`) are woken, counted and held apart.
  - Chat by chat, right before each queue, it checks again which wake-on notices that chat still has due,
    and reserves for that chat the notices the count covers. A prompt during the queue does not hint them again; a
    notice that arrives during the queue is hinted at the next prompt.
  - A definite failure (no bundled `codex`, a spawn error, a non-zero exit) while this tool server still holds that
    lease generation writes one line to the tool server's log and counts as not queued: it releases this wake's
    reservations inside `lease.commit`, the notice stays unread, and the hint shows at the chat's next prompt.
  - An uncertain outcome — a 15 s timeout (killed with `SIGKILL`), termination by any signal, child output exceeding
    the output limit, or a stop when the app closes the tool server — leaves open whether the queue happened: one log
    line, the reservations and hold stay, so that chat gets no separate hint for those notices; they stay unread for
    the next `inbox` call and are counted by later hints.
  - Wake-off notices: no wake; the hint at the next prompt (unless claimed alongside a wake-on notice in an
    unknown-outcome round or one that lost the lease; see above and below). A notice no chat routes to (neither its
    chat, nor its name's `home`, nor the fallback's `home` is set) stays unread, with one line in the audit log.
  - Only the process that holds the lease wakes, tied to the lease generation the round started under (checked inside
    every commit, right before the queue, and right after it). If the lease is lost after claiming notices for a chat,
    before `codex queue` runs or while it is in flight, the old round logs one line, writes nothing more and stops: its
    claims, attempt and hold stay (for wake-on and wake-off notices alike), and those notices stay unread for `inbox`
    and are counted by a later hint.
  - Cost: each wake is one Codex turn (in the trial about 17,400 cached input tokens and about 60 output tokens per
    step, two steps). It needs the Codex app open; with it closed, no tool server runs and notices wait.
  - Side effect: running the app's bundled `codex` rewrites `~/.codex/skills/.system` (the same files, newer times),
    as seen in the trial.
  - Not used: `codex exec resume` in the background, which Codex refuses while the app holds the chat.
- Chat hook (`scripts/chat.js`, PreToolUse on `whoami`, `send` and `inbox`): issues a one-time ticket (one hour) for
  the calling chat (`session_id`) and answers `permissionDecision: "allow"` with `updatedInput`, the call's arguments
  plus `chat_ticket`. Codex applies `updatedInput` only with `allow` (Codex hooks docs), so these three tools are
  allowed without a permission prompt. The tool server redeems the ticket to learn which chat calls. `whoami` with a
  name sets the chat's identity once (`name/chat`, default chat `home`); moving the pair to a new chat writes one
  line to `~/.agent-msg/codex/chats.log`; a different pair is refused. A successful `inbox` call ends that chat's
  outstanding wake. Without the hook (or the ticket), a call counts as from a chat with no identity: it can send with
  `from` and `reply_to` and receives nothing.
- Hint hook (`scripts/hint.js`, UserPromptSubmit): at each prompt, a chat with an identity claims its current
  notices not yet announced there and gets `agent-msg: N unread for <name>` in the turn. A chat with no identity gets
  nothing. The time and the identity are read inside the claim's write transaction.
- Fallback: the name in `config.json` `fallback` (default `main`; `setup --fallback <name>`; an older `botFather` key is read when `fallback` is absent).

## On only in the Codex app

Every entry point checks first, before it opens the store or writes anything:

- Off when any `ORCA_` variable is set, even an empty one (Orca's Codex chats).
- Tool server: on only when its parent process's executable lies inside `ChatGPT.app/Contents/` (the app's own
  `codex`). The terminal `codex` and Orca's Codex chats run `codex` from elsewhere (on this Mac
  `~/.local/bin/codex`). Off, it answers MCP with no tools.
- Hooks: on only when the chat's record (`transcript_path`) starts with `originator` `Codex Desktop`. Orca writes
  `orca_desktop`, the terminal `codex-tui`, `codex exec` `codex_exec`. Off, they print nothing.

Limits:

- Someone running the app's bundled `codex` binary by hand from a terminal (same path) turns the tool server on
  there; a program that writes `Codex Desktop` as its originator turns the hooks on.
- The first line of the record names the client that started the chat, not the one using it now. A chat started
  in the app and resumed in a terminal (without `ORCA_`) still says `Codex Desktop`: there the hint hook runs and
  can use up that chat's hint while the tools are off. The reverse, a terminal chat resumed in the app, gets no
  hint in the app.
- The hooks read the chat record, which Codex's docs call not a stable interface; if Codex changes its first line,
  the hooks go quiet (off), they do not misfire.
- The wake needs the app's bundled `codex` to be the tool server's parent, and the app open with the chat loaded.

## Install, test, remove (needs the owner's yes; task 16.2)

What setup does, before you run it. `agent-msg setup --harness codex`:

- uses the Google account you name with `--account`, else the saved account in `config.json`, else gcloud's active account; the project you name with
  `--project`, else the saved project in `config.json` for `codex` (pass `--project` on a rerun to switch), else gcloud's active project (`gcloud config get-value project`); optional custom Pub/Sub topic names with `--messages-topic` and `--directory-topic` (default `messages` and `directory`, saved in `config.json` when overridden); a robot account only if you name one with `--robot`; and the fallback name
  you name with `--fallback` (or asks once in a terminal during checks, offering `main`; with no terminal and no
  option, records `main` and names `--fallback` to change it);
- creates local keys in `~/.agent-msg/codex/` (identity, config, store);
- creates two Pub/Sub subscriptions in that project, `inbox-<id>` and `dir-<id>`, that never expire;
- publishes this identity's card (address, keys, account) on the `directory` topic (or your configured `--directory-topic`). A published card cannot be
  recalled; it lapses after 30 days unless a mailroom refreshes it.

Steps:

1. Check the account, project and robot you mean to use: `gcloud config get-value account` and
   `gcloud config get-value project`. The project needs two shared topics, `messages` and `directory` by default
   (`gcloud pubsub topics list --project <project>`); setup does not create them. If they do not exist, create them
   once, with permission: `gcloud pubsub topics create messages --project <project>` and
   `gcloud pubsub topics create directory --message-retention-duration=31d --project <project>` (or pass
   `--messages-topic <name>` and `--directory-topic <name>` to setup if using custom topic names).
   Then, from a checkout of the merged repo:
   `node core/cli.js setup --harness codex --account <your account> --project <project>` (add `--robot <email>` only
   if you use one, and `--fallback <name>` to set the fallback without being asked). When a pair on this Mac can be
   connected or updated, setup offers to run `agent-msg connect` in a terminal (without a terminal it only names the
   command); you can also run `agent-msg connect` later. `node core/cli.js doctor --harness codex` then shows the
   identity, the friend code, the fallback, the two subscription names and the mailroom.
2. Back up Codex's settings to a new file that a second run cannot overwrite:
   `cp -n ~/.codex/config.toml ~/.codex/config.toml.before-agent-msg-$(date +%Y%m%d-%H%M%S)`
3. Install: `codex plugin marketplace add skillguild-ai/agent-msg`, then `codex plugin add agent-msg@agent-msg`. The repo is
   private: if Codex cannot fetch it, give it a local checkout instead, `codex plugin marketplace add <folder>`.
4. Quit and reopen the Codex app. In Settings > Hooks, trust the two agent-msg hooks (UserPromptSubmit and
   PreToolUse).
5. Test in a new app chat, opened in an unrelated folder: ask it to call agent-msg `whoami` with name `kb`. It shows
   an address ending in `/codex/kb/home` and the friend code. `doctor` shows the mailroom running.
6. A live notice needs a second identity (for example the Claude Code plugin's). On one machine, accepting setup's
   offer or running `agent-msg connect` in a terminal connects both apps without exchanging codes; across machines (or
   by hand), each owner side adds the other's whole friend code with `friends` (action add). Before sending, `friends`
   (list) on both sides must show the other as `friend`. Then send a wake-on notice to `<person>/<machine>/codex/kb`: within a minute the idle chat starts a turn with a
   message `agent-msg: 1 unread for kb …` and calls `inbox`. Send a wake-off notice: no turn starts, and the chat's
   next prompt shows `agent-msg: 1 unread for kb`; `inbox` shows the text.
7. Switch the same chat between the app and the terminal (`codex resume` in a terminal, then back in the app), and
   note where the hint shows (see Limits).

Remove (the trial only):

1. Quit the Codex app first.
2. `codex plugin remove agent-msg@agent-msg`, then `codex plugin marketplace remove agent-msg`.
3. Compare `~/.codex/config.toml` with the backup (`diff`), and delete only what the trial added and the commands
   did not remove: the `[hooks.state."agent-msg@agent-msg:…"]` entries that trusting the hooks added.
4. Reopen the app; after about a minute, `doctor` shows the mailroom not running.

Removing the plugin keeps the local identity (`~/.agent-msg/codex/`) and the cloud resources (the two
subscriptions, and the published card until it lapses). Retiring this identity for good is a separate step:
first record the two subscription names from `doctor`, then delete `~/.agent-msg/codex/`; deleting the two
subscriptions in Google Cloud is done separately, with permission.

## Update

Codex runs an installed copy under `~/.codex/plugins/cache/`, so a change here needs `codex plugin add` again. Codex ties hook trust to the whole installed plugin folder: after every update that changes any file of the plugin (`SKILL.md`, the README, `core/`, a script, or a new file), Codex lists both hooks as `modified` and then, as far as we can tell, does not run them until they are trusted again in Settings > Hooks in the Codex app; until then Codex chats get no hook ticket and count as temporary (`whoami` sets no name and `inbox` is refused). `agent-msg doctor --harness codex` checks whether both hooks are trusted. Collect changes and update seldom.
