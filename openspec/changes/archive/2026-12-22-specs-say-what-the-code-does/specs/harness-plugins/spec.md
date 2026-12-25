## MODIFIED Requirements

### Requirement: Codex plugin in the Codex app

The Codex plugin SHALL give Codex chats in the Codex desktop app the agent-msg tools and the next-turn hint. It SHALL switch itself off, with no tools, no hooks and no mailroom, inside Orca (whenever any `ORCA_` environment variable is present) and in the standalone Codex command line where Codex lets it tell the difference. The Codex mailroom SHALL run in the plugin's tool server while a Codex chat is open. When a wake-on notice arrives and a chat of the app holds the routing's pick, the mailroom SHALL try to wake that chat by queueing one message to it with the app's own `codex queue` (owner, 2026-12-19). The message SHALL start with `agent-msg:`, give the unread count for the name and say to read them with the inbox tool, and SHALL carry no notice text. At most one queued wake per receiving chat SHALL be outstanding: none again for that chat until it calls `inbox` or 15 minutes have passed. A wake for another chat of the same name SHALL NOT wait for it. A queue that definitely failed while this mailroom is still active SHALL count as not queued, be logged in one line, and leave the notice unread and eligible for the next-turn hint. A queue whose outcome is uncertain — a timeout, termination by any signal, child output exceeding the output limit, or a stop when the app closes the tool server — SHALL be logged in one line; the chat SHALL be told at most once, that notice SHALL get no hint of its own, and it SHALL stay unread for the next `inbox` call and be counted by later hints. On a mailroom takeover before `codex queue` runs, nothing SHALL be sent, one line SHALL be logged, and the old round SHALL stop; on a takeover while `codex queue` is in flight, the wake may already have arrived, one line SHALL be logged, and the old round SHALL stop with no repeat and no separate hint; in both cases those notices (wake-on and wake-off alike) SHALL get no hint of their own, stay unread for that chat's `inbox`, and be counted by later hints. Wake-off notices SHALL get the next-turn hint only, in the chat the routing picks, subject to the takeover and uncertain-outcome rules above.

#### Scenario: Notice for an open Codex chat

- **WHEN** a wake-on notice arrives for name `kq` on Codex while the app is open and a chat holds `kq/home`
- **THEN** within one minute the mailroom SHALL queue to that chat one message that starts with `agent-msg:` and names `kq` and its unread count; the app is expected to start a turn with it (seen with a `codex queue` run by hand; the plugin's own queue wake is checked in task 19.1)

#### Scenario: PreToolUse ticket hook allows three tools only

- **WHEN** the Codex `PreToolUse` hook runs in a desktop app chat with a session id after setup for `whoami`, `send` or `inbox` of `agent-msg` (`mcp__agent-msg__<tool>` or `mcp__agent_msg__<tool>`) versus `friends`, another server, or a near name
- **THEN** it SHALL allow the call without prompting and attach a one-time `chat_ticket` replacing any caller-supplied value only for those three tools, and SHALL print nothing for `friends`, other servers or near names

#### Scenario: Queue fails

- **WHEN** a wake-on notice arrives for name `kq` on Codex and queueing the wake definitely fails (no bundled `codex`, a spawn error or a non-zero exit) while this mailroom is still active
- **THEN** one line SHALL be logged, the notice SHALL stay unread, and the chat SHALL show the hint at its next turn

#### Scenario: Queue times out

- **WHEN** a wake-on notice arrives for name `kq` on Codex and queueing the wake times out
- **THEN** one line SHALL be logged, the chat SHALL be told at most once and get no hint of its own for that notice, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: Queue outcome unknown on signal, output overflow or server close

- **WHEN** `codex queue` is terminated by any signal, exceeds the child output limit, or is stopped because the app closed the tool server
- **THEN** one line SHALL be logged, the chat SHALL be told at most once and get no hint of its own for that notice, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: No chat holds the name

- **WHEN** a wake-on notice arrives for name `kq` on Codex, no chat holds `kq/home`, the fallback is `main`, and a chat holds `main/home`
- **THEN** the chat holding `main/home` SHALL be woken as for its own notice, and no other chat SHALL be told

#### Scenario: Inside Orca

- **WHEN** an Orca chat that runs Codex underneath starts with the Codex plugin installed
- **THEN** that chat SHALL have no agent-msg tools or hooks from the Codex plugin and SHALL NOT start a Codex mailroom

#### Scenario: Command line

- **WHEN** the owner runs a standalone `codex` command in a terminal with the plugin installed
- **THEN** the plugin SHALL stay off where Codex's parent executable and transcript originator distinguish it from the desktop app (known limits: the app's bundled `codex` run by hand from a terminal, and a desktop chat resumed in a terminal)

#### Scenario: Mailroom takeover before or during queue

- **WHEN** another mailroom takes over after the active Codex mailroom picked notices for a chat, either before `codex queue` starts or while it is in flight
- **THEN** before dispatch nothing SHALL be sent, and during dispatch the old round SHALL stop with no repeat and no separate hint; in both cases one line SHALL be logged, the old round SHALL write nothing more, and those notices SHALL get no hint of their own, stay unread for `inbox`, and be counted by later hints

### Requirement: The same tools everywhere

In Claude Code, Codex, Antigravity and GitHub Copilot the plugin SHALL give four tools. `whoami` SHALL return the own address and friend code, and when given a name (`name` or its older alias `bot`, with an optional `chat` name) SHALL set the chat's identity. `send` SHALL take `to`, `body`, `wake`, `lifetime` (1 to 604800 seconds), `reply_to`, `retry`, and `from` for a chat with no identity. `inbox` SHALL read the calling chat's unread notices. `friends` SHALL support `list`, `add` with a whole friend code the owner gives, `remove`, and `confirm` for a friend's new keys. Orca bots SHALL get the same actions in the way design.md says. The results SHALL be the same in every harness, except that in Codex `whoami` with a name and `inbox` SHALL append Codex's hook-trust sentence when the plugin's hooks did not run in that chat.

#### Scenario: Claude Code to Codex

- **WHEN** a Claude Code agent sends "tests pass, see PR #4" to `owner/mac-mini/codex/kq`
- **THEN** the Codex chat holding `kq/home` SHALL read that exact text with `inbox`

#### Scenario: Codex adds hook-trust advice when hooks did not run

- **WHEN** a Codex chat calls `whoami` with a name or `inbox` without a hook ticket
- **THEN** the result SHALL report no identity and SHALL append Codex's sentence telling the user to trust the hooks in Settings > Hooks in the Codex app

#### Scenario: Tool server started before setup

- **WHEN** an enabled harness tool server starts before `agent-msg setup` has been run for that harness
- **THEN** it SHALL list all four tools without creating files or starting a mailroom, and every schema-valid tool call SHALL answer `"not set up"` (naming the setup command) even after setup runs, until the tool server starts again

### Requirement: The fallback is chosen at setup

Setup SHALL ask once per machine and harness which name receives notices that match no one, offering `main`, and record it in `config.json` as `fallback`. `--fallback <name>` (or the older `--bot-father`) SHALL give it without asking. An older `botFather` key SHALL be read when `fallback` is absent. A later run SHALL keep the recorded one without asking, unless `--fallback` names another.

#### Scenario: First setup in a terminal

- **WHEN** setup runs in a terminal for a harness with no fallback recorded and none given
- **THEN** it SHALL ask once which name receives notices that match no one, offering `main`, and record the answer as `fallback`

#### Scenario: No terminal to ask in

- **WHEN** setup runs with no terminal to ask in and no `--fallback`, and no fallback is recorded
- **THEN** it SHALL record `main` and say so, naming `--fallback` to change it

#### Scenario: Set up before task 29

- **WHEN** a harness's `config.json` holds `botFather` `front-desk` and no `fallback`, a chat holds `front-desk/home`, and setup runs again
- **THEN** setup SHALL NOT ask, and a notice for a name nobody set up SHALL go to the chat holding `front-desk/home`

#### Scenario: Conflicting fallback options refused

- **WHEN** setup is given both `--fallback` and `--bot-father` with different values
- **THEN** setup SHALL refuse the run before writing anything

### Requirement: Setup and doctor

A setup command (`agent-msg setup`) SHALL do the owner's one-time setup per machine and harness: check Node 26, gcloud and prerequisites, make the keys, create the two subscriptions on existing topics without creating topics, record the fallback, publish the card, and print the friend code. Setup SHALL write nothing until every check passes. A `doctor` command (`agent-msg doctor`) SHALL report in plain words what is missing or wrong, failing and exiting 1 when a subscription is missing (for example expired) or has the wrong filter, while an inactive mailroom alone SHALL pass. For Codex, `doctor` SHALL report `trusted (2 hooks)` when both hooks are enabled and trusted, SHALL fail when a readable non-empty hook selection misses either hook or has a disabled or untrusted hook, and SHALL report `not known` without failing when the hook selection is empty, unreadable, timed out, or the bundled Codex app binary is unavailable. A `rotate` command (`agent-msg rotate --harness <h>`) SHALL check the saved Google Cloud project ID with setup's standard project ID rule before making new keys, replace an identity's keys while keeping its identity id and inbox, queue a `rotate` notice for each current friend, and publish the new card; it is owner-only like setup, with no agent tool. After keys are rotated and rotate notices are queued, `rotate` SHALL report what really happened across three outcomes decided by whether the new card is confirmed published and whether any rotate notice is still pending: if it is not confirmed that the new card is published (for example if publishing failed, timed out, lost the lease before commit, or `config.json` changed or was damaged), it SHALL fail (exit 1), report `card: 'pending'`, state that keys rotated and notices are queued and that it is not confirmed that the new card is published (with the reason), say what comes next (let the mailroom publish it or run setup), and never tell the owner to run `rotate` again; if the new card is published (by `rotate` or the running mailroom) and one or more rotate notices are still pending, it SHALL succeed (exit 0) with `card: 'published'` (or `'mailroom'`), exact queued/published/pending counts, and one note stating how many rotate notices are not sent yet, the reason when there is one, not to run `rotate` again, and what comes next (the mailroom sends them later, or after restarting the app on a config change or repairing `config.json` / running setup when damaged); if the card is published and no rotate notice is pending, it SHALL succeed (exit 0) with no note even if an error occurred after the last notice went out.

#### Scenario: Doctor on a healthy machine

- **WHEN** the owner runs `doctor` after setup on a healthy machine (whether the mailroom is currently running or not)
- **THEN** it SHALL report the identity, the friend code, the two subscriptions, the fallback, the mailroom status (`running` or `not running`) and "ok", and exit 0

#### Scenario: Doctor flags missing or wrong subscription

- **WHEN** a subscription has expired or is missing, or has the wrong filter or topic, and the owner runs `doctor`
- **THEN** `doctor` SHALL report the subscription problem in plain words and exit 1

#### Scenario: Antigravity, Orca and Copilot record and check node-path and gcloud-dir

- **WHEN** `agent-msg setup` runs for Antigravity, Orca or GitHub Copilot, and `agent-msg doctor` checks that harness
- **THEN** setup SHALL require Node 26 or newer on `PATH` and record absolute `node-path` and `gcloud-dir` files, and `doctor` SHALL fail (exit 1) if either file is missing, relative, or does not point to Node 26 or newer or an executable `gcloud`

#### Scenario: Setup and rotate wait up to 60 seconds for a running mailroom

- **WHEN** `agent-msg setup` or `agent-msg rotate` needs the card published while another process holds the mailroom lease
- **THEN** it SHALL wait up to 60 seconds without taking the lease for the running mailroom to publish the card or release the lease, and if the card is still not published and the lease is still held after 60 seconds it SHALL fail (exit 1) as incomplete (with `rotate` telling the owner not to run `rotate` again)

#### Scenario: Codex hooks not trusted

- **WHEN** the owner runs `agent-msg doctor --harness codex` and the bundled Codex app returns a readable non-empty agent-msg hook selection missing either hook or containing a disabled or untrusted hook
- **THEN** `doctor` SHALL fail the `hooks` check, tell the owner to switch on and trust both hooks in Settings > Hooks in the Codex app, and exit 1

#### Scenario: Codex hooks not known

- **WHEN** the owner runs `agent-msg doctor --harness codex` and the hook query returns zero matching hooks, times out, cannot be read, or the bundled Codex binary is unavailable
- **THEN** `doctor` SHALL report `not known` for `hooks` and SHALL NOT fail the check on that account

#### Scenario: Rotate refuses an invalid project ID before making new keys

- **WHEN** `config.json` holds a project ID that fails setup's standard project ID check and the owner runs `agent-msg rotate --harness <h>`
- **THEN** `rotate` SHALL fail in Phase 1 (exit 1), write nothing, keep the existing keys unchanged, and report the invalid project ID

#### Scenario: Rotate reports what happened by card confirmation and pending notices

- **WHEN** `agent-msg rotate --harness <h>` finishes Phase 3 after rotating keys and queueing rotate notices
- **THEN** if the card publish is not confirmed (error, timeout, lease lost before commit, or changed/damaged config), `rotate` SHALL exit 1 with `card: 'pending'` and state that it is not confirmed that the new card is published (with the reason) without saying to rotate again; if the card is published (`'published'` or `'mailroom'`) and one or more rotate notices remain pending (from a deferred publish such as HTTP 503/offline, a topic change, a drain error, or a running mailroom), `rotate` SHALL exit 0 with exact queued/published/pending counts and one note naming the pending count, the reason when there is one, not to rotate again, and any prerequisite (restarting the app on a config change or repairing `config.json` / running setup when damaged) before the mailroom sends them; and if the card is published and zero rotate notices are pending, `rotate` SHALL exit 0 with no note even if an error occurred after the last notice went out
