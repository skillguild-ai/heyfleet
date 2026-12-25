## MODIFIED Requirements

### Requirement: Copilot plugin in the desktop app only

The GitHub Copilot plugin SHALL work in chats of the GitHub Copilot desktop app only (owner, 2026-12-20). It SHALL switch itself off (no tools, no hooks, no mailroom, nothing opened in the store) when any `ORCA_` environment variable is present (including an empty one) and in the `copilot` command line. Its mailroom SHALL run in the plugin's tool server of a loaded desktop app chat, or in the Orca plugin as "Copilot's mailroom in the Orca plugin" says; the one lease decides which. To identify the calling chat and keep a woken chat from waiting at an approval card, calling `whoami`, `send` or `inbox` of this plugin's own server SHALL need no approval card (through the plugin's `permissionRequest` hook answering `allow` only for those three tools, never `friends`, other servers or near names), and the `preToolUse` hook SHALL add a one-time ticket for the calling chat's `sessionId` to those same three tools, replacing any `chat_ticket` the caller passed. Setup and the install ask to the owner SHALL state that the plugin allows its own three tools and leaves `friends` to the app's own approval setting: an approval card in a chat that asks for approval, and no card in a chat set to approve everything, without the plugin forcing a card. When a wake-on notice arrives and a chat holds the routing's pick while the app is open and a mailroom runs, the mailroom SHALL try to wake that chat by running `/Applications/GitHub Copilot.app/Contents/MacOS/github session send <chat id> <fixed line>` with no shell and a time limit, as the Codex plugin runs `codex queue`, only if at least one due wake-on notice has not yet been announced in that chat. The fixed line SHALL start with `heyfleet:`, give the unread count for the name, say it comes from the plugin and not the user, and say to read them with the inbox tool, and SHALL carry no notice text. At most one wake per receiving chat SHALL be outstanding: none again for that chat until it calls `inbox` or 15 minutes have passed. A wake for another chat of the same name SHALL NOT wait for it. A send that definitely failed (missing or wrong app executable, spawn error, or exit not 0, for example an archived chat answering "not found") while this mailroom is still active SHALL be logged in one line and leave the notice unread and eligible for the chat's next session start (`sessionStart` hint if resumed) or its `inbox`. A send whose outcome is uncertain — a timeout, termination by any signal, child output exceeding the output limit, or a stop when the app closes the tool server — SHALL be logged in one line; the chat SHALL be told at most once, that notice SHALL get no hint of its own, and it SHALL stay unread for the next `inbox` call and be counted by later hints. On a mailroom takeover before dispatch, nothing SHALL be sent, one line SHALL be logged, and the old round SHALL stop without writing; on a takeover while a send is in flight, the wake may already have arrived, one line SHALL be logged, and the old round SHALL stop without writing, with no repeat and no separate hint; in both cases those notices (wake-on and wake-off alike) SHALL get no hint of their own, stay unread for that chat's `inbox`, and be counted by later hints. Wake-off notices SHALL NOT start a turn and SHALL stay unread for the chat's next session start or its `inbox` (subject to the takeover and uncertain-outcome rules above). No desktop notification SHALL be shown.

#### Scenario: Desktop

- **WHEN** the owner sends the first message in a chat of the GitHub Copilot desktop app (opening the chat alone starts no tool server)
- **THEN** the plugin's tools, hooks and skill SHALL load in that chat, calling `whoami`, `send` or `inbox` SHALL need no approval card (through `permissionRequest` allow and `preToolUse` replacing any caller-passed `chat_ticket` with a one-time ticket for `sessionId`), and `friends` and other servers' tools SHALL follow the chat's own approval setting: an approval card in a chat that asks for approval, and no card in a chat set to approve everything, without the plugin forcing a card

#### Scenario: Notice for an idle chat

- **WHEN** a wake-on notice arrives for name `kq` on Copilot while the app is open, a mailroom runs (in a loaded chat's tool server or in the Orca plugin), an idle chat holds `kq/home` (whether loaded or unloaded) with no earlier wake still outstanding for it, the notice has not yet been announced in that chat, and no backlog of earlier wakes blocks the waker
- **THEN** within one minute the mailroom SHALL run `/Applications/GitHub Copilot.app/Contents/MacOS/github session send <chat id> <fixed line>` with no shell and a time limit, carrying only the fixed `heyfleet:` line with the unread count and never the notice text

#### Scenario: Send fails

- **WHEN** a wake-on notice arrives for name `kq` on Copilot and `github session send` definitely fails (for example exits non-zero on an archived chat with "not found", or a spawn error) while this mailroom is still active
- **THEN** one line SHALL be logged, and the notice SHALL stay unread and eligible for the chat's next session start or its `inbox`

#### Scenario: Send times out

- **WHEN** a wake-on notice arrives for name `kq` on Copilot and `github session send` times out
- **THEN** one line SHALL be logged, the chat SHALL be told at most once and get no hint of its own for that notice, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: Send outcome unknown on signal, output overflow or server close

- **WHEN** `github session send` is terminated by any signal, exceeds the child output limit, or is stopped because the app closed the tool server
- **THEN** one line SHALL be logged, the chat SHALL be told at most once and get no hint of its own for that notice, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: App not running

- **WHEN** the GitHub Copilot desktop app is closed (or no chat has loaded a tool server), the Orca plugin does not serve Copilot (Orca is closed or not installed, or its heyfleet plugin is off), and a notice arrives for name `kq` on Copilot
- **THEN** no Copilot mailroom SHALL run, nothing SHALL start the app, and the notice SHALL wait in Google (up to 7 days) until a Copilot app chat loads a tool server or the Orca plugin serves Copilot

#### Scenario: No chat holds the name

- **WHEN** a wake-on notice arrives for name `kq` on Copilot while the app is open and a mailroom runs (in a loaded chat's tool server or in the Orca plugin), no chat holds `kq/home`, the fallback is `main`, a chat holds `main/home` with no earlier wake still outstanding for it, the notice has not yet been announced in it, and no backlog of earlier wakes blocks the waker
- **THEN** within one minute the mailroom SHALL attempt to wake the chat holding `main/home` as for its own notice (and if that stored chat is closed or archived, the attempt fails as in Send fails), and no other chat SHALL be told

#### Scenario: Mailroom takeover before or during send

- **WHEN** another mailroom takes over after the active Copilot mailroom picked notices for a chat, either before `github session send` starts or while it is in flight
- **THEN** before dispatch nothing SHALL be sent, and during dispatch the old round SHALL stop with no repeat and no separate hint; in both cases one line SHALL be logged, the old round SHALL write nothing more, and those notices SHALL get no hint of their own, stay unread for `inbox`, and be counted by later hints

#### Scenario: Inside Orca

- **WHEN** an Orca chat that runs Copilot underneath starts with the Copilot plugin installed (any `ORCA_` variable present)
- **THEN** that chat SHALL have no heyfleet tools or hooks from the Copilot plugin, SHALL NOT open the Copilot store, and SHALL NOT start a Copilot mailroom

#### Scenario: Command line

- **WHEN** the owner runs `copilot` in a terminal with the plugin installed
- **THEN** the plugin SHALL stay off (no tools, hooks print `{}`, no mailroom, nothing opened in the store)

## ADDED Requirements

### Requirement: Copilot's mailroom in the Orca plugin

While Orca is open and its heyfleet plugin is on, the plugin SHALL also serve GitHub Copilot on this Mac: it SHALL run Copilot's mailroom and wake Copilot's chats, so that they are woken also when no Copilot chat is loaded. It SHALL do so only while Copilot is set up (its identity, settings and recorded Node are there) and the heyfleet plugin is switched on in Copilot, and SHALL do nothing for Copilot otherwise. It SHALL NOT need the set-up of Orca itself, and SHALL ask Orca for no access beyond what the Orca plugin already has. Copilot's lease SHALL decide between this mailroom and the one of a loaded chat, as it does between two loaded chats; when the work passes from one to the other, no notice SHALL be lost and none announced twice in a chat. The wake SHALL be the same as from a loaded chat, with the same limits and outcomes, except that right before it would try one it SHALL look whether the GitHub Copilot app itself runs. While the app does not run, or was opened only seconds ago, nothing SHALL be sent, nothing SHALL open the app, and the try SHALL NOT be used up. A failure on the Copilot side SHALL NOT stop or slow Orca's own mailroom or the reopening of Claude Code chats. When Copilot is not set up, or its set-up or its plugin is removed later, the plugin SHALL say so at most once in its log.

#### Scenario: Wake with no Copilot chat loaded

- **WHEN** Orca is open with the plugin on, Copilot is set up and its app runs with no chat loaded, and a wake-on notice arrives for name `kq`, whose chat holds `kq/home` with no earlier wake still outstanding
- **THEN** within one minute that chat SHALL be woken once, with the fixed line of the Copilot plugin

#### Scenario: A Copilot chat loads

- **WHEN** a Copilot chat loads while the Orca plugin runs Copilot's mailroom
- **THEN** there SHALL still be one active Copilot mailroom, that chat's tools SHALL work, and a notice already announced in a chat SHALL NOT be announced in it again

#### Scenario: The last Copilot chat goes

- **WHEN** the app unloads the last Copilot chat, whose tool server ran the mailroom, while Orca is open with the plugin on
- **THEN** the Orca plugin SHALL become Copilot's mailroom, and a wake-on notice that arrives after the chat went SHALL wake its chat within one minute, once

#### Scenario: Copilot app closed

- **WHEN** a wake-on notice for a Copilot chat arrives while Orca is open with the plugin on and the GitHub Copilot app is closed
- **THEN** nothing SHALL be sent and nothing SHALL open the app, and after the app is opened again the chat SHALL be woken within one minute

#### Scenario: Copilot not set up or removed

- **WHEN** Copilot is not set up on this Mac, or its set-up is deleted or its heyfleet plugin uninstalled while Orca is open
- **THEN** the plugin SHALL run nothing for Copilot (from a few seconds after a removal), SHALL create no file for it, and SHALL say so at most once in its log

#### Scenario: Copilot switched on or set up anew

- **WHEN** Copilot is set up or its heyfleet plugin switched on while Orca is open, or its set-up is replaced by another one
- **THEN** within a few seconds the plugin SHALL run Copilot's mailroom on the set-up that is there now, and no longer on the old one

#### Scenario: Trouble on the Copilot side

- **WHEN** Copilot's mailroom in the Orca plugin crashes, does not start or hangs, or its log cannot be read
- **THEN** Orca's own mailroom SHALL go on as before, and Copilot's SHALL be started again when its process has ended
