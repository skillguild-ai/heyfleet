## ADDED Requirements

### Requirement: Copilot starts Heyfleet's tools again in a chat that lost them

GitHub Copilot can bring back a chat without starting the plugin's tool server for it. In the GitHub Copilot desktop app, the plugin SHALL then make a bounded attempt to get Heyfleet's tool server running again for that chat, with no step by the user, no AI turn and no message in the chat, and SHALL leave every chat alone whose Heyfleet tool server runs, is starting, or was turned off by the user. The attempt is not a promise that the tools come back: when it does not help, the plugin SHALL do nothing more for it in that extension process, and the agent's line of "Copilot says when it did not start Heyfleet's tools in a chat" and the user's `/mcp reload` stay the way. A start that failed may have left Heyfleet's own server in a failed state; no other server SHALL have been touched.

The plugin SHALL carry an extension that Copilot may start with each chat it loads. Whether it may run is Copilot's decision: Heyfleet SHALL add no automatic approval, setting or hook for it, and a refusal SHALL leave the plugin's hooks and tools as they are. Before it joins any chat, the extension SHALL check the plugin's off-switch for its process (as "Copilot plugin in the desktop app only" says: off under a non-launch `ORCA_` variable, in the `copilot` command line, and where it cannot tell) and whether Heyfleet is set up for Copilot, by the presence of its identity and settings files only, reading neither, creating nothing, and counting a refused lookup as not set up; when either says no, it SHALL join no chat and end. After it joins, and before it takes any event, it SHALL check the joined chat the way the plugin's hooks do: it reads Copilot's own record of that chat for the name of the client that runs it, and reads no other file's contents. When that record names another client, or names one in a form it cannot read, it SHALL take no events and end; when the record is missing or cannot be read, it SHALL go on, as the hooks do.

It SHALL act only after Copilot reported to it that the tool servers of the chat it joined have loaded; before that it SHALL only take note of events, and a chat that reports no load, such as one that only shows a page, SHALL get no action. After that report it SHALL look at Heyfleet's tool server when Copilot reports the load, a new state of Heyfleet's tool server, or a message of the user, and never on a timer. It SHALL run one look at a time; a state of Heyfleet's tool server reported during a look SHALL make that look act on nothing, and after a look during which such events came it SHALL look once more with fresh answers. After Copilot reports that the chat shuts down it SHALL look no more and start no call.

It SHALL ask Copilot to start Heyfleet's tool server by name, through the chat's own controls, only when every answer agrees that the server is allowed and down: Copilot answers that it does not run; Copilot's list of the chat's tool servers has exactly one entry of that name, that entry comes from this plugin, is turned on, and is reported as failed, not configured or with no state; and Copilot's newest report on it, from the load report or a later report of the server's state, whichever came last, is failed or not configured, or there is none. A newer report replaces an older one: a load report that said connected does not block a start after a later report that the server failed, when the fresh answers agree. Any answer that reports it as running, connected, starting, turned off, waiting for a sign-in or stopped, any entry of another source or plugin, two entries of that name, answers that disagree with no newer report to settle it, an answer that cannot be read, and a list that leaves Heyfleet's tool server out SHALL mean no action. The extension SHALL NOT reload the chat's tool servers, restart a server, start a server with a configuration of its own, or start any other server.

Each extension process SHALL make at most one attempt. The attempt SHALL count as used before the call is made, also when the call is refused, throws or gets no answer, and repeated load reports, messages or new tool servers SHALL NOT give another to the same process. The limit holds per process and not across processes: Copilot was seen to start one extension process per chat load, but if it starts a new one inside the same load, that process may make one more attempt, so Heyfleet's server can then be started more than once in one load, once per such process.

The extension SHALL keep nothing of the events it receives, SHALL use of them only their kind and the name, source, plugin, on/off and state of each server, SHALL open nothing of Heyfleet's store, SHALL write nothing to disk, and SHALL contact no service itself; the server that it starts does its normal work. Any error SHALL end that look and change nothing else in the chat. It SHALL end when Copilot unloads the chat or the app quits, also while a call of it is out.

After the attempt it SHALL write one line where the plugin's other lines go, with the chat's id and no message text: `heyfleet: Heyfleet's tool server was not running in chat <chat id> after it loaded; asked Copilot to start it`, followed by `; it runs now` or `; it still does not run`, as Copilot answers once more after the call, or `; no answer` when the call or that question failed. When the chat shuts down while the call is out, it SHALL write the line with `; the chat closed before an answer` at once, with no further call and without holding up its end. A line that cannot be written SHALL change nothing.

#### Scenario: A chat comes back without Heyfleet's server

- **WHEN** Copilot brings back a chat in the desktop app, reports that its tool servers have loaded, and answers that Heyfleet's tool server does not run while its list holds exactly one entry of that name, from this plugin, turned on, reported as failed or with no state, and no answer disagrees
- **THEN** the extension SHALL ask Copilot once to start Heyfleet's tool server for that chat, with no step by the user and no message in the chat, and SHALL write the line with what Copilot answered after

#### Scenario: Heyfleet's server fails after a load that said connected

- **WHEN** Copilot reported that the chat's tool servers loaded with Heyfleet's server connected, then reports that Heyfleet's server failed, and the fresh answers say it does not run and list it once, from this plugin, turned on, as failed
- **THEN** the extension SHALL ask Copilot once to start it; and when a fresh answer still says it runs or is connected, it SHALL do nothing

#### Scenario: Before the load ends

- **WHEN** Heyfleet's tool server is reported as failed, or the user sends a message, before Copilot reports that the chat's tool servers have loaded
- **THEN** the extension SHALL do nothing then, and SHALL decide only after the load report, by the answers it gets then

#### Scenario: A chat that only shows a page

- **WHEN** Copilot loads a chat for its page and reports no load of its tool servers
- **THEN** the extension SHALL start, stop and reload nothing

#### Scenario: Heyfleet's server fails in a loaded chat

- **WHEN** Copilot reports, after the load, that Heyfleet's tool server of a chat failed, and this extension process has not used its attempt
- **THEN** the extension SHALL look, and ask Copilot once to start it when the conditions above hold

#### Scenario: Heyfleet's server is not listed

- **WHEN** Copilot reports that a chat's tool servers have loaded, and its list leaves Heyfleet's tool server out
- **THEN** the extension SHALL start, stop and reload nothing, and the user's `/mcp reload` stays the way

#### Scenario: Answers that disagree or cannot be read

- **WHEN** one answer reports Heyfleet's tool server as failed and another reports it as running, connected, starting, turned off, waiting for a sign-in or stopped, or the list holds two entries of that name, or one from another source or plugin, or one turned off, or an answer cannot be read
- **THEN** the extension SHALL start, stop and reload nothing

#### Scenario: A healthy chat

- **WHEN** Heyfleet's tool server of the chat runs, or is reported as connected or starting
- **THEN** the extension SHALL start, stop and reload nothing

#### Scenario: The user turned Heyfleet off in the chat

- **WHEN** Heyfleet's tool server of the chat is reported as turned off, waiting for a sign-in, or stopped, also when the user turns it off during a look, and also when a later list leaves it out
- **THEN** the extension SHALL start, stop and reload nothing

#### Scenario: One attempt per extension process

- **WHEN** the extension process used its attempt, whether the call worked, was refused, threw or got no answer, and Heyfleet's tool server is later reported failed again while the same process runs
- **THEN** that process SHALL NOT ask for another start

#### Scenario: A second extension process in the same load

- **WHEN** Copilot starts a new extension process for a chat without unloading it, after an earlier process used its attempt, and the conditions above hold again
- **THEN** the new process MAY ask once for a start of its own, and no more

#### Scenario: Off where the plugin is off or not set up

- **WHEN** the extension's process runs in the `copilot` command line, or under a non-launch `ORCA_` variable, or it cannot tell whether it runs in the desktop app, or Heyfleet's identity or settings file is not there or cannot be looked up
- **THEN** the extension SHALL join no chat, create nothing, and end

#### Scenario: The joined chat is not the app's

- **WHEN** the extension joined a chat whose record in Copilot's folder names another client, or names one in a form the check cannot read
- **THEN** the extension SHALL take no events and SHALL do nothing for that chat

#### Scenario: The chat's record is missing

- **WHEN** the extension joined a chat in the desktop app whose record in Copilot's folder is missing or cannot be read
- **THEN** the extension SHALL take the chat's events and go on, as the plugin's hooks do

#### Scenario: The chat closes during the call

- **WHEN** Copilot reports that the chat shuts down while the extension's start call is out
- **THEN** the extension SHALL write its line with `; the chat closed before an answer`, make no further call, and end without waiting for the answer

#### Scenario: No timer

- **WHEN** Copilot reports none of these events for a chat
- **THEN** the extension SHALL look at nothing and do nothing for that chat

## MODIFIED Requirements

### Requirement: Copilot says when it did not start Heyfleet's tools in a chat

GitHub Copilot can bring back a chat without starting the plugin's tool server for it: the hooks run, but the chat has none of Heyfleet's tools. The plugin SHALL tell the agent of such a chat, when the chat resumes, that Heyfleet's tools were not running when it came back, that Heyfleet's extension may start them again, and what its user can do when they are still missing, and SHALL NOT tell it so in a chat whose tools work. The line comes only at a resume, before the extension can act: a tool server that stops later in a loaded chat gets no line.

When the plugin's tool server starts in the desktop app with its off-switch on, it SHALL write a start record (the id of its chat that Copilot gives it in `COPILOT_AGENT_SESSION_ID`, or no chat's id when Copilot gives none, the server's process id and its start time) before it does its other work, one file per server, in a folder of its own inside Heyfleet's Copilot folder, and SHALL remove there the records whose process no longer runs. A start record SHALL hold nothing else. The server SHALL write it only once Heyfleet is set up for Copilot (its identity and settings are there): a tool server that is not set up creates no files. A start record that cannot be written SHALL change nothing else of the server; the server SHALL then write, where it can, a record with no chat's id in its place, so that the readers cannot tell rather than see no server. No part of a record SHALL be left behind: a write that fails SHALL remove what it wrote, and the next start SHALL remove what a writer whose process no longer runs left.

When the session-start hook runs with source `resume` in a chat that holds a name, it SHALL look for a start record of that chat whose process runs. When there is none, it SHALL look once more after about 1.5 s. When there is still none, it SHALL add this line to its `additionalContext`, after the unread hint when there is one, on a line of its own:

`heyfleet: Heyfleet's tools were not running in this chat when it came back, and Heyfleet's extension may start them again. Look for Heyfleet's tools once more before you say they are missing. If they are still missing, ask your user to type /mcp reload in this chat and send it (it restarts the tools and uses no AI turn), then try again. If the tools are still missing after that, they should open a new chat.`

The hook SHALL NOT add the line for any other source, in a chat that holds no name, when a start record of that chat names a process that runs, when a start record with no chat's id names a process that runs (then it cannot tell which chat that server is for), or when it cannot read the folder of the start records or this user cannot write in it (then a server could not have written its record). A start record that cannot be read, or that names a process that no longer runs, SHALL count as no record, and a record of another chat SHALL change nothing. Any error while the hook looks SHALL mean no line, and SHALL leave the rest of its answer as it would be without the look.

About 10 s after a wake was sent to a Copilot chat, counted from the moment `github session send` ended well and not from the end of the work on the chat's queue that follows it, the waker SHALL look for a start record of that chat whose process runs. When it can read and write the folder and finds none, it SHALL write one line to its log, where its other lines go:

`heyfleet: wake for <name> sent to chat <chat id>, but Copilot did not start Heyfleet in that chat; its notices stay unread for inbox`

It SHALL do nothing else for it: no further send, and no change to what was announced, tried or held. It SHALL write no such line when a server of that chat runs, when a start record with no chat's id names a process that runs, when it cannot read or write the folder, after a send that failed or whose outcome is uncertain, or when the waker stopped before the 10 s were over.

#### Scenario: Resumed chat with no server

- **WHEN** a chat that holds `kq/home` resumes (session-start with source `resume`), and neither at once nor about 1.5 s later is there a start record of that chat whose process runs
- **THEN** the hook's `additionalContext` SHALL hold the line that Heyfleet's tools were not running in this chat when it came back and that Heyfleet's extension may start them again, with looking for the tools once more first, `/mcp reload` second and a new chat last, after the unread hint when there is one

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
