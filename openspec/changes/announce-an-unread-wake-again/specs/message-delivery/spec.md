## MODIFIED Requirements

### Requirement: Every notice wakes its chat

Every notice SHALL wake the chat it is for, as soon as that chat's harness can. The exception is a notice whose wake may have arrived already, because its outcome was uncertain or the mailroom or the chat's session stopped after the notice was claimed and before its wake was known to have gone out: it gets no second wake and stays unread for `inbox`, as the wake table says. There SHALL be no quiet notice, and `send` SHALL have no switch for one. Each plugin SHALL tell and wake the chat a notice is for in its harness's own way, as the wake table says. Several notices that wait for one chat SHALL come with one wake, except in Orca, where each comes as one mail, and except the one retry that harness-plugins "A wake that nobody read is retried once" gives in GitHub Copilot and Codex when that wake was not read. There SHALL be no relay agent and no resident relay chat in any harness. A chat that polls for other chats would be allowed only where a harness's chat cannot be woken from outside, and only after the owner says yes; there is none. No plugin SHALL show a desktop notification.

#### Scenario: Any harness

- **WHEN** a notice arrives for a chat of any harness
- **THEN** no desktop notification SHALL be shown, and no other chat SHALL relay it

#### Scenario: A notice for information wakes too

- **WHEN** a notice sent with `fyi: true` arrives for an idle chat of any harness
- **THEN** that chat SHALL be woken just as for any other notice

#### Scenario: A notice from before the update

- **WHEN** a notice that an older version stored as quiet is still unread, and its harness then runs this version
- **THEN** its chat SHALL be told of it once, as of any unread notice not yet announced there, with the one retry of harness-plugins "A wake that nobody read is retried once" in GitHub Copilot and Codex when that wake is not read

#### Scenario: A mailroom from before the update still runs

- **WHEN** a tool server of this version queues a notice, and the mailroom that publishes it is still of version 0.2.x
- **THEN** the notice SHALL go out with the same meaning as from a mailroom of this version: something is expected, or for information

### Requirement: A chat is told by a fixed hint, as the wake table says

A notice SHALL reach a chat as unread mail. The harness SHALL tell only the chat the routing picks, and only with a fixed hint that starts with "heyfleet: N unread for <name>", never the notice text; what follows differs by app. A chat with no identity SHALL get no hint and no wake. Orca is the exception: a notice for an Orca bot goes as Orca mail carrying the wrapped notice to the chat the routing picks, and counts as read once Orca accepts it. Each notice SHALL be announced at most once per chat, and in GitHub Copilot and Codex at most once more by the retry of a wake that was not read, as harness-plugins "A wake that nobody read is retried once" says; a later wake that another notice causes may count it in its number. It SHALL stay unread until the chat the routing picks reads it. The docs/design.md wake table is the contract. A busy chat SHALL finish its step first. Cards, hellos, accepts, rotates and reads SHALL never reach a chat. An `end` SHALL reach only the chat that waits for it, as "The end of a job travels back" says. A report that the user started a job with a press (chat-views, "The choice in the chat that got a job") SHALL reach only the chat that got the job, and SHALL wake it as a notice does.

#### Scenario: Claude Code, idle

- **WHEN** a notice arrives for a name whose Claude Code desktop chat holds the routing's pick, is open and idle, its session lives, and a waiter is armed for it
- **THEN** the waiter SHALL claim the notice for that chat, and that chat SHALL get the hint without anyone typing

#### Scenario: Claude Code, no waiter

- **WHEN** a notice arrives for a name whose Claude Code desktop chat holds the routing's pick and is open, but no waiter is armed for it (the app stopped the session, or its hook timeout ran out while the chat stayed idle)
- **THEN** no turn SHALL start while no waiter is armed for it (a home chat may be reopened when the Mac is idle, as harness-plugins says), and the chat SHALL get the hint at the first prompt at which the notice is stored locally, still eligible and not yet announced in that chat

#### Scenario: Claude Code, one hint per notice

- **WHEN** the waiter has woken a chat for a notice, and that chat then gets its own prompt and another prompt without the notice being read
- **THEN** that chat SHALL have got one hint for the notice in all

#### Scenario: Claude Code, session stops after the claim

- **WHEN** the waiter has claimed a notice for a chat and the session stops before the hint reaches that chat
- **THEN** that chat SHALL get no hint for the notice, and the notice SHALL stay unread and show at the chat's next inbox call

#### Scenario: Codex, idle

- **WHEN** a notice arrives for a name whose Codex app chat is open, idle and holds the routing's pick
- **THEN** the mailroom SHALL queue one message to that chat to start a turn; the message SHALL carry only the fixed `heyfleet:` line with the unread count, never the notice text; if no turn comes, the notice SHALL stay unread for that chat's next turn or inbox

#### Scenario: Antigravity, idle

- **WHEN** a notice arrives for a name whose Antigravity desktop chat is open, idle and holds the routing's pick
- **THEN** the chat SHALL get only the fixed hint, never the text: at once where the wake table gives a wake path that works for that chat; if no wake path works, lookup fails, or the send fails definitely, with no turn started, at its next turn; after an uncertain send or mailroom takeover, that notice gets no hint of its own, stays unread for `inbox`, and is counted by later hints

#### Scenario: Copilot, idle

- **WHEN** a notice arrives for a name whose GitHub Copilot desktop chat holds the routing's pick, while the app is open, a mailroom runs (in a loaded chat's tool server or in the Orca plugin), no earlier wake is still outstanding for that chat, the notice has not yet been announced in it, and no backlog of earlier wakes blocks the waker
- **THEN** the mailroom SHALL attempt to send that chat one fixed `heyfleet:` line through the app's `github session send` to start a turn, never carrying the notice text; if no turn comes, the notice SHALL stay unread for that chat's next session start or inbox

#### Scenario: Chat with no identity

- **WHEN** a notice arrives for `kq`, and a chat with no identity is open and idle next to the chat holding `kq/home`
- **THEN** the chat with no identity SHALL get no hint and no wake, at once or at its next turn

#### Scenario: The wake did not work

- **WHEN** a wake for a notice definitely failed in Claude Code, Codex, Antigravity or GitHub Copilot, the notice is still unread, and it was not announced already by a first wake that went out (a failed retry releases only the notices first announced in it, as harness-plugins "A wake that nobody read is retried once" says)
- **THEN** the chat SHALL get the hint at its next turn, or in GitHub Copilot at its next session start; in Orca, which has no such hint, the notice SHALL wait for the bot's inbox action, or go to the bot's Home Chat when it was for a named chat that was deleted

#### Scenario: Two chats of one name

- **WHEN** chats holding `kq/home` and `kq/review` are open, and a notice comes for `kq`
- **THEN** only the chat holding `kq/home` SHALL be told

### Requirement: One message at a time

`inbox` SHALL give the oldest unread message; the others SHALL stay unread, and a line above the text SHALL say how many wait and to call `inbox` again. One text SHALL fit one answer, with no parts. Every answer SHALL stay under 10,240 bytes in UTF-8, the smallest limit found in an app, also in the worst case (a 7,500-byte text made only of the shortest lines that get `> `, with the longest addresses and account). A message that an answer left unread SHALL NOT be announced again because of that read, and the line above the text and the skill tell the chat to read on. The only further announcement of a message in a chat is the retry of harness-plugins "A wake that nobody read is retried once", for a wake that no read of that chat followed.

`inbox` with `id` SHALL give that message, also when it was read before and also after its lifetime, as long as the routing picks it for the calling chat and its sender is a friend. It SHALL NOT give a message that arrived unread and expired unread. Orca mail SHALL carry a text whole.

An answer with no message to give SHALL list the jobs that were read under the calling chat's name and have not ended, newest first, one line each: id, sender, when it was read, and whether it waits for the user. It SHALL list at most 5, all read in the last 7 days. When a message is given, a line above the text SHALL say how many such jobs there are besides it, if any.

#### Scenario: A text at the limit in English

- **WHEN** a chat reads a job of 7,500 letters
- **THEN** it SHALL get the whole text in one answer under 10,240 bytes

#### Scenario: A text at the limit in Chinese

- **WHEN** a chat reads a job of 2,500 Chinese characters (7,500 bytes)
- **THEN** it SHALL get the whole text in one answer under 10,240 bytes

#### Scenario: Worst-case quoted text

- **WHEN** a chat reads a 7,500-byte text made only of the shortest lines that get `> `, with the longest addresses and account
- **THEN** it SHALL get the whole text in one answer under 10,240 bytes

#### Scenario: Three messages wait

- **WHEN** three messages are unread, and the chat calls `inbox` three times
- **THEN** each answer SHALL hold one of them, oldest first, the first SHALL say that two more wait, and a `read` SHALL be queued only for a message that was given

#### Scenario: One wake for several messages

- **WHEN** four messages arrive for an idle chat, and the chat reads only the first, within 5 minutes of the wake
- **THEN** the chat SHALL have been woken once, and the other three SHALL stay unread for its next call of `inbox`

#### Scenario: Reading a job again

- **WHEN** a chat that read a job calls `inbox` with its id
- **THEN** it SHALL get the job again, no second `read` SHALL be queued, and the record SHALL keep the first time of reading

#### Scenario: A new chat takes the name

- **WHEN** the chat that read a job is closed before the job ended, a new chat takes its name, and calls `inbox` with nothing unread
- **THEN** the answer SHALL list that job with its id, and `inbox` with that id SHALL give it

#### Scenario: Old open jobs

- **WHEN** seven jobs were read in the last 7 days and three before that, and none has ended
- **THEN** the list SHALL hold the newest five

#### Scenario: Another chat's message

- **WHEN** a chat calls `inbox` with the id of a message that the routing picks for another chat
- **THEN** the call SHALL be refused, and nothing of the message SHALL be shown

### Requirement: What it costs is small and said

Heyfleet SHALL use no cloud service other than Google Cloud Pub/Sub in the user's own project, and no server of its own. With the use that docs/design.md assumes for its estimate (ten apps on two computers, open day and night, 1,000 messages a day, all of them jobs of the longest text), the Pub/Sub bill SHALL stay at about 0.33 US dollars a month or less, and docs/design.md SHALL show how that number is reached. Each message SHALL wake its receiving chat once, which costs one turn of that chat's AI there; in GitHub Copilot and Codex a wake that was not read in 5 minutes is retried once (harness-plugins "A wake that nobody read is retried once"), which can cost one more turn; the README and the skills SHALL say so.

#### Scenario: The estimate

- **WHEN** the estimate of docs/design.md is worked out again for this version
- **THEN** it SHALL come to about 0.33 US dollars a month or less, and the README SHALL give that number

#### Scenario: One wake for each message

- **WHEN** one job arrives for an idle chat, and the chat reads it within 5 minutes of that wake
- **THEN** that chat SHALL be woken once for it
