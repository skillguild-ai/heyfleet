## ADDED Requirements

### Requirement: Copilot starts Heyfleet's tools again when the agent asks

GitHub Copilot can bring back a chat without starting the plugin's tool server for it, and a tool server can stop in a loaded chat. The GitHub Copilot plugin SHALL give the agent a tool, `heyfleet_start_tools`, that makes a bounded attempt to get Heyfleet's tool server running again in its chat of the desktop app, with no step by the user and no AI turn of its own, and that SHALL leave every chat alone whose Heyfleet tool server runs, is starting, or was turned off by the user. The attempt is not a promise that the tools come back: when it does not help, the tool SHALL tell the agent to ask its user for `/mcp reload`, and the agent's line of "Copilot says when it did not start Heyfleet's tools in a chat" and the user's `/mcp reload` stay the way. A start that failed may have left Heyfleet's own server in a failed state; no other server SHALL have been touched.

The plugin SHALL provide the tool through an extension that Copilot starts only when the tool is called: the plugin SHALL declare the tool in the extension's `extension.json`, so that no process of the extension runs in a chat whose agent does not call it, and Heyfleet SHALL NOT start the extension in any other way, nor on a timer or an event. Once started, the extension MAY run until Copilot unloads the chat or the app quits, and SHALL NOT hold up that end. Whether the extension may run is Copilot's decision: Heyfleet SHALL add no approval of its own for its launch, and a refusal SHALL leave the plugin's hooks and tools as they are. Calling the tool SHALL need no approval card: the plugin SHALL declare it with Copilot's `skipPermission`, and setup and the install ask to the owner SHALL say so.

On each call the extension SHALL first check the plugin's off-switch for its process (as "Copilot plugin in the desktop app only" says), whether Heyfleet is set up for Copilot by the presence of its identity and settings files only (reading neither, creating nothing, and counting a refused lookup as not set up), and the chat the way the plugin's hooks do, by Copilot's own record of that chat (it reads no other file's contents; a record that names another client, or names one in a form it cannot read, means off; a record that is missing or cannot be read means on, as for the hooks). When any of them says off, the tool SHALL start nothing and answer `Heyfleet is off in this chat. Nothing was started.`

Otherwise it SHALL ask Copilot, through the chat's own controls, whether Heyfleet's tool server runs and which tool servers the chat lists, and SHALL answer:

- `Heyfleet's tools run in this chat.` when the server runs or is listed once as connected;
- `Heyfleet's tools are starting in this chat. Try them again.` when it does not run and is listed once as starting;
- `Heyfleet's tools were already started once in this chat. Ask your user to type /mcp reload in this chat and send it, then try again.` when this extension process already used its start;
- after a start: `Started Heyfleet's tools again in this chat. Use them now.` when Copilot answers once more after the call that the server runs, else `Asked Copilot to start Heyfleet's tools, but they do not run. Ask your user to type /mcp reload in this chat and send it, then try again.`;
- in every other case: `Heyfleet's tools do not run in this chat, and this tool cannot start them here. Ask your user to type /mcp reload in this chat and send it, then try again.`

It SHALL ask Copilot to start Heyfleet's tool server by name only when every answer agrees that the server is allowed and down: Copilot answers that it does not run, and Copilot's list of the chat's tool servers has exactly one entry of that name, that entry comes from this plugin, is turned on, and is reported as failed, not configured or with no state. Any answer that reports it as running, connected, starting, turned off, waiting for a sign-in or stopped, any entry of another source or plugin, two entries of that name, answers that disagree, an answer that cannot be read, and a list that leaves Heyfleet's tool server out SHALL mean no start. The extension SHALL NOT reload the chat's tool servers, restart a server, start a server with a configuration of its own, or start any other server.

Each extension process SHALL make at most one start. The start SHALL count as used before the call is made, also when the call is refused, throws or gets no answer. The limit holds per process and not across processes. The extension SHALL handle one call at a time; a call that comes during another SHALL be answered after it, by fresh answers.

The extension SHALL keep nothing of what it receives, SHALL use only the name, source, plugin, on/off and state of each of the chat's tool servers, SHALL open nothing of Heyfleet's store, SHALL write nothing to disk, and SHALL contact no service itself; the server that it starts does its normal work. An error SHALL end that call with the answer for the case it reached and change nothing else in the chat. After a start it SHALL write one line where the plugin's other lines go, with the chat's id and no message text: `heyfleet: Heyfleet's tool server was not running in chat <chat id>; started it on the agent's request`, followed by `; it runs now` or `; it still does not run`. A line that cannot be written SHALL change nothing.

#### Scenario: The agent starts the tools in a chat that came back without them

- **WHEN** the agent of a chat of the desktop app calls `heyfleet_start_tools`, and Copilot answers that Heyfleet's tool server does not run while its list holds exactly one entry of that name, from this plugin, turned on, reported as failed, not configured or with no state, and no answer disagrees
- **THEN** the extension SHALL ask Copilot once to start Heyfleet's tool server by name, with no step by the user, SHALL answer whether it runs after, and SHALL write its line

#### Scenario: No process in a chat that does not call it

- **WHEN** a chat of the desktop app loads, and its agent does not call `heyfleet_start_tools`
- **THEN** no process of Heyfleet's extension SHALL run for that chat

#### Scenario: A healthy chat

- **WHEN** the agent calls the tool and Heyfleet's tool server of the chat runs, or is reported as connected or starting
- **THEN** the extension SHALL start, stop and reload nothing, and SHALL answer that the tools run, or are starting

#### Scenario: The user turned Heyfleet off in the chat

- **WHEN** the agent calls the tool and Heyfleet's tool server of the chat is reported as turned off, waiting for a sign-in, or stopped
- **THEN** the extension SHALL start, stop and reload nothing

#### Scenario: Heyfleet's server is not listed

- **WHEN** the agent calls the tool and Copilot's list leaves Heyfleet's tool server out
- **THEN** the extension SHALL start, stop and reload nothing, and SHALL tell the agent to ask its user for `/mcp reload`

#### Scenario: Answers that disagree or cannot be read

- **WHEN** one answer reports Heyfleet's tool server as failed and another reports it as running, connected, starting, turned off, waiting for a sign-in or stopped, or the list holds two entries of that name, or one from another source or plugin, or one turned off, or an answer cannot be read
- **THEN** the extension SHALL start, stop and reload nothing

#### Scenario: One start per extension process

- **WHEN** the extension process used its start, whether the call worked, was refused, threw or got no answer, and the agent calls the tool again while Heyfleet's tool server is down
- **THEN** that process SHALL NOT ask for another start, and SHALL tell the agent to ask its user for `/mcp reload`

#### Scenario: Off where the plugin is off or not set up

- **WHEN** the tool is called where the plugin is off (the `copilot` command line, a non-launch `ORCA_` variable, or where it cannot tell), or Heyfleet's identity or settings file is not there or cannot be looked up, or the chat's record in Copilot's folder names another client
- **THEN** the extension SHALL start nothing, create nothing, and answer that Heyfleet is off in this chat

#### Scenario: No approval card

- **WHEN** the agent of a chat that asks for approval calls `heyfleet_start_tools`
- **THEN** the plugin SHALL have declared the tool with `skipPermission`, so that Copilot runs the call with no approval card

#### Scenario: No timer

- **WHEN** no agent calls the tool
- **THEN** the extension SHALL look at nothing and do nothing

## MODIFIED Requirements

### Requirement: Copilot says when it did not start Heyfleet's tools in a chat

GitHub Copilot can bring back a chat without starting the plugin's tool server for it: the hooks run, but the chat has none of Heyfleet's tools. The plugin SHALL tell the agent of such a chat, when the chat resumes, that Heyfleet's tools were not running when it came back, that it can start them again with the tool `heyfleet_start_tools`, and what its user can do when they are still missing, and SHALL NOT tell it so in a chat whose tools work. The line comes only at a resume: a tool server that stops later in a loaded chat gets no line; there the plugin's skill tells the agent to call the same tool when a Heyfleet tool is missing or fails because its server does not run.

When the plugin's tool server starts in the desktop app with its off-switch on, it SHALL write a start record (the id of its chat that Copilot gives it in `COPILOT_AGENT_SESSION_ID`, or no chat's id when Copilot gives none, the server's process id and its start time) before it does its other work, one file per server, in a folder of its own inside Heyfleet's Copilot folder, and SHALL remove there the records whose process no longer runs. A start record SHALL hold nothing else. The server SHALL write it only once Heyfleet is set up for Copilot (its identity and settings are there): a tool server that is not set up creates no files. A start record that cannot be written SHALL change nothing else of the server; the server SHALL then write, where it can, a record with no chat's id in its place, so that the readers cannot tell rather than see no server. No part of a record SHALL be left behind: a write that fails SHALL remove what it wrote, and the next start SHALL remove what a writer whose process no longer runs left.

When the session-start hook runs with source `resume` in a chat that holds a name, it SHALL look for a start record of that chat whose process runs. When there is none, it SHALL look once more after about 1.5 s. When there is still none, it SHALL add this line to its `additionalContext`, after the unread hint when there is one, on a line of its own:

`heyfleet: Heyfleet's tools were not running in this chat when it came back. Call the tool heyfleet_start_tools once to start them again, then use them. If they still do not run, ask your user to type /mcp reload in this chat and send it (it restarts the tools and uses no AI turn), then try again. If the tools are still missing after that, they should open a new chat.`

The hook SHALL NOT add the line for any other source, in a chat that holds no name, when a start record of that chat names a process that runs, when a start record with no chat's id names a process that runs (then it cannot tell which chat that server is for), or when it cannot read the folder of the start records or this user cannot write in it (then a server could not have written its record). A start record that cannot be read, or that names a process that no longer runs, SHALL count as no record, and a record of another chat SHALL change nothing. Any error while the hook looks SHALL mean no line, and SHALL leave the rest of its answer as it would be without the look.

About 10 s after a wake was sent to a Copilot chat, counted from the moment `github session send` ended well and not from the end of the work on the chat's queue that follows it, the waker SHALL look for a start record of that chat whose process runs. When it can read and write the folder and finds none, it SHALL write one line to its log, where its other lines go:

`heyfleet: wake for <name> sent to chat <chat id>, but Copilot did not start Heyfleet in that chat; its notices stay unread for inbox`

It SHALL do nothing else for it: no further send, and no change to what was announced, tried or held. It SHALL write no such line when a server of that chat runs, when a start record with no chat's id names a process that runs, when it cannot read or write the folder, after a send that failed or whose outcome is uncertain, or when the waker stopped before the 10 s were over.

#### Scenario: Resumed chat with no server

- **WHEN** a chat that holds `kq/home` resumes (session-start with source `resume`), and neither at once nor about 1.5 s later is there a start record of that chat whose process runs
- **THEN** the hook's `additionalContext` SHALL hold the line that Heyfleet's tools were not running in this chat when it came back, with calling `heyfleet_start_tools` first, `/mcp reload` second and a new chat last, after the unread hint when there is one

#### Scenario: Resumed chat whose server runs

- **WHEN** a chat that holds `kq/home` resumes, and a start record of that chat names a process that runs
- **THEN** the hook SHALL NOT add the line, and its answer SHALL be what it is today

#### Scenario: The server starts during the second look

- **WHEN** a chat that holds `kq/home` resumes, there is no start record of that chat at first, and one whose process runs is written within about 1.5 s
- **THEN** the hook SHALL NOT add the line

#### Scenario: Only other records

- **WHEN** a chat that holds `kq/home` resumes, and the only start records are of other chats, or of this chat with a process that no longer runs, or cannot be read
- **THEN** the hook SHALL add the line, and the records of other chats SHALL change nothing

#### Scenario: New chat, start, or no name

- **WHEN** session-start runs with source `new` or `startup`, or in a chat that holds no name
- **THEN** the hook SHALL NOT add the line, whatever the start records say

#### Scenario: The check fails

- **WHEN** the folder of the start records is missing, cannot be read, or cannot be written by this user, or looking at the records fails in any other way
- **THEN** the hook SHALL NOT add the line, and SHALL still give the unread hint as it would without the look

#### Scenario: A server that could not write its record

- **WHEN** a chat that holds `kq/home` resumes while its tool server runs, and that server could not write its record because the folder of the start records cannot be written
- **THEN** the hook SHALL NOT add the line, and SHALL still give the unread hint, and the waker SHALL write no line for that chat either

#### Scenario: No part of a record is left

- **WHEN** writing a start record fails part way, or a server stopped while it wrote its record
- **THEN** no part of the record SHALL stay once the write has failed or, for a server that stopped, at the next start of a tool server

#### Scenario: A server that does not know its chat

- **WHEN** a chat that holds `kq/home` resumes, there is no start record of that chat whose process runs, and a start record with no chat's id names a process that runs
- **THEN** the hook SHALL NOT add the line

#### Scenario: A woken chat gets no server

- **WHEN** a wake was sent to a Copilot chat with `github session send`, and about 10 s after that command ended well, also while the waker is still working on the chat's queue, there is no start record of that chat whose process runs
- **THEN** the waker SHALL write one line to its log that the wake was sent, but Copilot did not start Heyfleet in that chat, so its notices stay unread for inbox, and SHALL change nothing else

#### Scenario: A woken chat gets its server

- **WHEN** a wake was sent to a Copilot chat, and its tool server starts and writes its start record within about 10 s
- **THEN** the waker SHALL write no line about it

#### Scenario: A server that stops in a loaded chat

- **WHEN** a chat resumed with its Heyfleet tool server running, and that server stops later while the chat stays loaded
- **THEN** the hook SHALL add no line for it, as it runs only when the chat resumes

### Requirement: Copilot plugin in the desktop app only

The GitHub Copilot plugin SHALL work in chats of the GitHub Copilot desktop app only. It SHALL switch itself off (no tools, no hooks, no mailroom, nothing opened in the store) when any `ORCA_` environment variable is present (including an unknown or empty one), except the launch variables Orca's computer use hands to an app it starts (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`), and in the `copilot` command line. One tool is the exception to "no tools": Copilot reads the start tool `heyfleet_start_tools` of "Copilot starts Heyfleet's tools again when the agent asks" from the plugin's files before any of the plugin's code runs, so it may list that tool where the plugin is off; called there, it SHALL start, stop and reload nothing, open nothing in the store, and only answer that Heyfleet is off in this chat. Starting the GitHub Copilot desktop app through Orca's computer use SHALL NOT count as running inside Orca: the plugin's tools, hooks and mailroom SHALL keep working as when the app is started from the Dock, whereas starting the app from a shell inside an Orca chat keeps it off. Its mailroom SHALL run in the plugin's tool server of a loaded desktop app chat, or in the Orca plugin as "Copilot's mailroom in the Orca plugin" says; the one lease decides which. To identify the calling chat and keep a woken chat from waiting at an approval card, calling `whoami`, `send` or `inbox` of this plugin's own server SHALL need no approval card (through the plugin's `permissionRequest` hook answering `allow` only for those three tools, never `friends`, other servers or near names), and the `preToolUse` hook SHALL add a one-time ticket for the calling chat's `sessionId` to those same three tools, replacing any `chat_ticket` the caller passed. Setup and the install ask to the owner SHALL state that the plugin allows its own three tools, that its start tool `heyfleet_start_tools` runs with no approval card, and that it leaves `friends` to the app's own approval setting: an approval card in a chat that asks for approval, and no card in a chat set to approve everything, without the plugin forcing a card. When a notice arrives and a chat holds the routing's pick while the app is open and a mailroom runs, the mailroom SHALL try to wake that chat by running `/Applications/GitHub Copilot.app/Contents/MacOS/github session send <chat id> <fixed line>` with no shell and a time limit, as the Codex plugin runs `codex queue`, only if at least one due notice has not yet been announced in that chat. When that chat is in a turn, the wake SHALL come into the running turn, as an urgent message of the user can, and SHALL start no turn of its own afterwards: after a send that ended well, the mailroom SHALL look in the chat's queue in the app for its own line, by the exact text, and move that one item, named by its id, into the running turn. It SHALL move nothing else: a message that the user queued SHALL stay where it is. Whatever goes wrong after the send (no queue, no such item, another answer, a time limit, or a stop) SHALL change nothing: the wake SHALL count as sent, and the app then starts a turn with it once the running one ends. The fixed line SHALL start with `heyfleet:`, give the unread count for the name, say it comes from the plugin and not the user, and say to read them with the inbox tool, and SHALL carry no notice text. At most one wake per receiving chat SHALL be outstanding: none again for that chat until it calls `inbox` or 15 minutes have passed. A wake for another chat of the same name SHALL NOT wait for it. A send that definitely failed (missing or wrong app executable, spawn error, or exit not 0, for example an archived chat answering "not found") while this mailroom is still active SHALL be logged in one line and leave the notice unread and eligible for the chat's next session start (`sessionStart` hint if resumed) or its `inbox`. A send whose outcome is uncertain — a timeout, termination by any signal, child output exceeding the output limit, or a stop when the app closes the tool server — SHALL be logged in one line; the chat SHALL be told at most once, that notice SHALL get no hint of its own, and it SHALL stay unread for the next `inbox` call and be counted by later hints. On a mailroom takeover before dispatch, nothing SHALL be sent, one line SHALL be logged, and the old round SHALL stop without writing; on a takeover while a send is in flight, the wake may already have arrived, one line SHALL be logged, and the old round SHALL stop without writing, with no repeat and no separate hint; in both cases those notices SHALL get no hint of their own, stay unread for that chat's `inbox`, and be counted by later hints. A woken chat can come up without the plugin's tools (seen once on 2026-12-21, cause not known): the wake then counts as sent, and the notice stays unread and is not sent again. No desktop notification SHALL be shown.

#### Scenario: Desktop

- **WHEN** the owner sends the first message in a chat of the GitHub Copilot desktop app (opening the chat alone starts no tool server)
- **THEN** the plugin's tools, hooks and skill SHALL load in that chat, calling `whoami`, `send` or `inbox` SHALL need no approval card (through `permissionRequest` allow and `preToolUse` replacing any caller-passed `chat_ticket` with a one-time ticket for `sessionId`), calling the start tool `heyfleet_start_tools` SHALL need no approval card either (through its `skipPermission`), and `friends` and other servers' tools SHALL follow the chat's own approval setting: an approval card in a chat that asks for approval, and no card in a chat set to approve everything, without the plugin forcing a card

#### Scenario: Started through Orca computer use

- **WHEN** the GitHub Copilot desktop app was started through Orca's computer use, inheriting only the launch variables (`ORCA_COMPUTER_*`, `ORCA_APP_VERSION`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE`) and no other `ORCA_` variable
- **THEN** the plugin's tools, hooks and mailroom SHALL run as when the app is started from the Dock

#### Scenario: Notice for an idle chat

- **WHEN** a notice arrives for name `kq` on Copilot while the app is open, a mailroom runs (in a loaded chat's tool server or in the Orca plugin), an idle chat holds `kq/home` (whether loaded or unloaded) with no earlier wake still outstanding for it, the notice has not yet been announced in that chat, and no backlog of earlier wakes blocks the waker
- **THEN** within one minute the mailroom SHALL run `/Applications/GitHub Copilot.app/Contents/MacOS/github session send <chat id> <fixed line>` with no shell and a time limit, carrying only the fixed `heyfleet:` line with the unread count and never the notice text

#### Scenario: Notice for a chat in a turn

- **WHEN** a notice arrives for name `kq` on Copilot under the same conditions, but the chat that holds `kq/home` is in a turn, and the user has a message of their own in that chat's queue
- **THEN** within one minute the fixed line SHALL be sent and moved from the queue into the running turn, no further turn SHALL start for it, and the user's message SHALL stay in the queue

#### Scenario: The line cannot be moved into the turn

- **WHEN** the send ended well, and then the app does not list the chat's queue, lists no item with exactly the fixed line, gives an answer that cannot be read, or does not answer in time, or moving the item fails
- **THEN** nothing more SHALL be sent or moved, the wake SHALL count as sent, and the failed move SHALL NOT be logged

#### Scenario: Send fails

- **WHEN** a notice arrives for name `kq` on Copilot and `github session send` definitely fails (for example exits non-zero on an archived chat with "not found", or a spawn error) while this mailroom is still active
- **THEN** one line SHALL be logged, and the notice SHALL stay unread and eligible for the chat's next session start or its `inbox`

#### Scenario: Send times out

- **WHEN** a notice arrives for name `kq` on Copilot and `github session send` times out
- **THEN** one line SHALL be logged, the chat SHALL be told at most once and get no hint of its own for that notice, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: Send outcome unknown on signal, output overflow or server close

- **WHEN** `github session send` is terminated by any signal, exceeds the child output limit, or is stopped because the app closed the tool server
- **THEN** one line SHALL be logged, the chat SHALL be told at most once and get no hint of its own for that notice, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: App not running

- **WHEN** the GitHub Copilot desktop app is closed (or no chat has loaded a tool server), the Orca plugin does not serve Copilot (Orca is closed or not installed, or its heyfleet plugin is off), and a notice arrives for name `kq` on Copilot
- **THEN** no Copilot mailroom SHALL run, nothing SHALL start the app, and the notice SHALL wait in Google (up to 7 days) until a Copilot app chat loads a tool server or the Orca plugin serves Copilot

#### Scenario: No chat holds the name

- **WHEN** a notice arrives for name `kq` on Copilot while the app is open and a mailroom runs (in a loaded chat's tool server or in the Orca plugin), no chat holds `kq/home`, the fallback is `main`, a chat holds `main/home` with no earlier wake still outstanding for it, the notice has not yet been announced in it, and no backlog of earlier wakes blocks the waker
- **THEN** within one minute the mailroom SHALL attempt to wake the chat holding `main/home` as for its own notice (and if that stored chat is closed or archived, the attempt fails as in Send fails), and no other chat SHALL be told

#### Scenario: Mailroom takeover before or during send

- **WHEN** another mailroom takes over after the active Copilot mailroom picked notices for a chat, either before `github session send` starts or while it is in flight
- **THEN** before dispatch nothing SHALL be sent, and during dispatch the old round SHALL stop with no repeat and no separate hint; in both cases one line SHALL be logged, the old round SHALL write nothing more, and those notices SHALL get no hint of their own, stay unread for `inbox`, and be counted by later hints

#### Scenario: Inside Orca

- **WHEN** an Orca chat that runs Copilot underneath starts with the Copilot plugin installed and any `ORCA_` variable other than the computer-use launch variables present (including an unknown or empty one)
- **THEN** that chat SHALL have no heyfleet tools or hooks from the Copilot plugin, SHALL NOT open the Copilot store, and SHALL NOT start a Copilot mailroom

#### Scenario: Command line

- **WHEN** the owner runs `copilot` in a terminal with the plugin installed
- **THEN** the plugin SHALL stay off (no tools, hooks print `{}`, no mailroom, nothing opened in the store)

#### Scenario: The start tool where the plugin is off

- **WHEN** an agent calls `heyfleet_start_tools` in the `copilot` command line, or in a chat of an app started with a non-launch `ORCA_` variable
- **THEN** it SHALL start, stop and reload nothing, open nothing in the store, and answer that Heyfleet is off in this chat
