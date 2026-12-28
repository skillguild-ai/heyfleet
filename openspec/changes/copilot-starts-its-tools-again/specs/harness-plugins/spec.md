## ADDED Requirements

### Requirement: Copilot starts Heyfleet's tools again in a chat that lost them

GitHub Copilot can bring back a chat without starting the plugin's tool server for it. In the GitHub Copilot desktop app, the plugin SHALL then start Heyfleet's tool server again for that chat by itself, with no step by the user, no AI turn and no message in the chat, and SHALL leave every chat alone whose Heyfleet tool server runs, is starting, or was turned off by the user.

The plugin SHALL carry an extension that Copilot starts with each chat and again each time it brings a chat back. Where the plugin is switched off (as "Copilot plugin in the desktop app only" says), or when the extension cannot tell whether it is, the extension SHALL do nothing. It SHALL look at Heyfleet's tool server of its chat only when Copilot reports that the chat's tool servers have loaded, that Heyfleet's tool server failed, or that the user sent a message, and never on a timer. When it looks:

- when Heyfleet's tool server runs, or Copilot reports it as connected, starting, turned off, waiting for a sign-in, or stopped, it SHALL do nothing;
- when Copilot lists Heyfleet's tool server for the chat, but it does not run and Copilot reports it as failed, not configured or with no state, it SHALL start that server through the chat's own controls, at most once each time the chat is brought back;
- when Copilot does not list Heyfleet's tool server for the chat at all, it SHALL reload the chat's tool servers once, as `/mcp reload` does, at most once each time the chat is brought back.

The extension SHALL start or reload nothing else, SHALL read and write nothing of Heyfleet's store, and SHALL send nothing over the network. Any error SHALL end that look and change nothing else in the chat. After it started or reloaded, it SHALL write one line to Heyfleet's log where it can: `heyfleet: Copilot did not start Heyfleet's tools in chat <chat id>; started them again` (or `; reloaded the chat's tool servers`).

#### Scenario: A chat comes back without Heyfleet's server

- **WHEN** Copilot brings back a chat in the desktop app, reports that its tool servers have loaded, lists Heyfleet's tool server, and that server does not run and is reported as failed or with no state
- **THEN** the extension SHALL start Heyfleet's tool server for that chat once, with no step by the user and no message in the chat, and Heyfleet's tools SHALL be there for the chat's next tool search or turn

#### Scenario: Heyfleet's server fails in a loaded chat

- **WHEN** Copilot reports that Heyfleet's tool server of a chat failed, and it has not yet been started again since the chat was brought back
- **THEN** the extension SHALL start it once

#### Scenario: Heyfleet's server is not listed

- **WHEN** Copilot reports that a chat's tool servers have loaded and does not list Heyfleet's tool server for it
- **THEN** the extension SHALL reload the chat's tool servers once, and SHALL NOT start a server with a configuration of its own

#### Scenario: A healthy chat

- **WHEN** Heyfleet's tool server of the chat runs, or is reported as connected or starting
- **THEN** the extension SHALL start, stop and reload nothing

#### Scenario: The user turned Heyfleet off in the chat

- **WHEN** Heyfleet's tool server of the chat is reported as turned off, waiting for a sign-in, or stopped
- **THEN** the extension SHALL start, stop and reload nothing

#### Scenario: It keeps failing

- **WHEN** Heyfleet's tool server fails again after the extension started it once since the chat was brought back
- **THEN** the extension SHALL NOT start it again until Copilot brings the chat back the next time, and the agent's line of "Copilot says when it did not start Heyfleet's tools in a chat" stays the way for the user

#### Scenario: Off where the plugin is off

- **WHEN** a chat runs in the `copilot` command line, or in an Orca chat with a non-launch `ORCA_` variable, or the extension cannot tell whether it runs in the desktop app
- **THEN** the extension SHALL do nothing

#### Scenario: No timer

- **WHEN** Copilot reports none of these events for a chat
- **THEN** the extension SHALL look at nothing and do nothing for that chat

## MODIFIED Requirements

### Requirement: Copilot says when it did not start Heyfleet's tools in a chat

GitHub Copilot can bring back a chat without starting the plugin's tool server for it: the hooks run, but the chat has none of Heyfleet's tools. The plugin SHALL tell the agent of such a chat that Heyfleet tries to start the tools again, and what its user can do when they are still missing, and SHALL NOT tell it so in a chat whose tools work.

When the plugin's tool server starts in the desktop app with its off-switch on, it SHALL write a start record (the id of its chat that Copilot gives it in `COPILOT_AGENT_SESSION_ID`, or no chat's id when Copilot gives none, the server's process id and its start time) before it does its other work, one file per server, in a folder of its own inside Heyfleet's Copilot folder, and SHALL remove there the records whose process no longer runs. A start record SHALL hold nothing else. The server SHALL write it only once Heyfleet is set up for Copilot (its identity and settings are there): a tool server that is not set up creates no files. A start record that cannot be written SHALL change nothing else of the server; the server SHALL then write, where it can, a record with no chat's id in its place, so that the readers cannot tell rather than see no server. No part of a record SHALL be left behind: a write that fails SHALL remove what it wrote, and the next start SHALL remove what a writer whose process no longer runs left.

When the session-start hook runs with source `resume` in a chat that holds a name, it SHALL look for a start record of that chat whose process runs. When there is none, it SHALL look once more after about 1.5 s. When there is still none, it SHALL add this line to its `additionalContext`, after the unread hint when there is one, on a line of its own:

`heyfleet: Copilot did not start Heyfleet's tools in this chat at first, and Heyfleet tries to start them again by itself. Look for Heyfleet's tools once more before you say they are missing. If they are still missing, ask your user to type /mcp reload in this chat and send it (it restarts the tools and uses no AI turn), then try again. If the tools are still missing after that, they should open a new chat.`

The hook SHALL NOT add the line for any other source, in a chat that holds no name, when a start record of that chat names a process that runs, when a start record with no chat's id names a process that runs (then it cannot tell which chat that server is for), or when it cannot read the folder of the start records or this user cannot write in it (then a server could not have written its record). A start record that cannot be read, or that names a process that no longer runs, SHALL count as no record, and a record of another chat SHALL change nothing. Any error while the hook looks SHALL mean no line, and SHALL leave the rest of its answer as it would be without the look.

About 10 s after a wake was sent to a Copilot chat, counted from the moment `github session send` ended well and not from the end of the work on the chat's queue that follows it, the waker SHALL look for a start record of that chat whose process runs. When it can read and write the folder and finds none, it SHALL write one line to its log, where its other lines go:

`heyfleet: wake for <name> sent to chat <chat id>, but Copilot did not start Heyfleet in that chat; its notices stay unread for inbox`

It SHALL do nothing else for it: no further send, and no change to what was announced, tried or held. It SHALL write no such line when a server of that chat runs, when a start record with no chat's id names a process that runs, when it cannot read or write the folder, after a send that failed or whose outcome is uncertain, or when the waker stopped before the 10 s were over.

#### Scenario: Resumed chat with no server

- **WHEN** a chat that holds `kq/home` resumes (session-start with source `resume`), and neither at once nor about 1.5 s later is there a start record of that chat whose process runs
- **THEN** the hook's `additionalContext` SHALL hold the line that Copilot did not start Heyfleet's tools in this chat at first and that Heyfleet tries to start them again, with looking for the tools once more first, `/mcp reload` second and a new chat last, after the unread hint when there is one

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
