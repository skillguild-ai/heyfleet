## ADDED Requirements

### Requirement: Copilot says when it did not start Heyfleet's tools in a chat

GitHub Copilot can bring back a chat without starting the plugin's tool server for it: the hooks run, but the chat has none of Heyfleet's tools. The plugin SHALL tell the agent of such a chat what its user can do, and SHALL NOT tell it so in a chat whose tools work.

When the plugin's tool server starts in the desktop app with its off-switch on, it SHALL write a start record (the id of its chat that Copilot gives it in `COPILOT_AGENT_SESSION_ID`, or no chat's id when Copilot gives none, the server's process id and its start time) before it does its other work, one file per server, in a folder of its own inside Heyfleet's Copilot folder, and SHALL remove there the records whose process no longer runs. A start record SHALL hold nothing else. The server SHALL write it only once Heyfleet is set up for Copilot (its identity and settings are there): a tool server that is not set up creates no files. A start record that cannot be written SHALL change nothing else of the server; the server SHALL then write, where it can, a record with no chat's id in its place, so that the readers cannot tell rather than see no server. No part of a record SHALL be left behind: a write that fails SHALL remove what it wrote, and the next start SHALL remove what a writer whose process no longer runs left.

When the session-start hook runs with source `resume` in a chat that holds a name, it SHALL look for a start record of that chat whose process runs. When there is none, it SHALL look once more after about 1.5 s. When there is still none, it SHALL add this line to its `additionalContext`, after the unread hint when there is one, on a line of its own:

`heyfleet: Copilot did not start Heyfleet's tools in this chat. Ask your user to type /mcp reload in this chat and send it (it restarts the tools and uses no AI turn), then try again. If the tools are still missing, they should open a new chat.`

The hook SHALL NOT add the line for any other source, in a chat that holds no name, when a start record of that chat names a process that runs, when a start record with no chat's id names a process that runs (then it cannot tell which chat that server is for), or when it cannot read the folder of the start records or this user cannot write in it (then a server could not have written its record). A start record that cannot be read, or that names a process that no longer runs, SHALL count as no record, and a record of another chat SHALL change nothing. Any error while the hook looks SHALL mean no line, and SHALL leave the rest of its answer as it would be without the look.

About 10 s after a wake was sent to a Copilot chat, counted from the moment `github session send` ended well and not from the end of the work on the chat's queue that follows it, the waker SHALL look for a start record of that chat whose process runs. When it can read and write the folder and finds none, it SHALL write one line to its log, where its other lines go:

`heyfleet: wake for <name> sent to chat <chat id>, but Copilot did not start Heyfleet in that chat; its notices stay unread for inbox`

It SHALL do nothing else for it: no further send, and no change to what was announced, tried or held. It SHALL write no such line when a server of that chat runs, when a start record with no chat's id names a process that runs, when it cannot read or write the folder, after a send that failed or whose outcome is uncertain, or when the waker stopped before the 10 s were over.

#### Scenario: Resumed chat with no server

- **WHEN** a chat that holds `kq/home` resumes (session-start with source `resume`), and neither at once nor about 1.5 s later is there a start record of that chat whose process runs
- **THEN** the hook's `additionalContext` SHALL hold the line that Copilot did not start Heyfleet's tools in this chat, with `/mcp reload` first and a new chat second, after the unread hint when there is one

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
