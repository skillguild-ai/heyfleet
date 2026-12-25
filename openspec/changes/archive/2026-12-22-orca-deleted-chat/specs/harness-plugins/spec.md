## ADDED Requirements

### Requirement: A deleted Orca chat gives up its name

When Orca refuses a mail to a named chat of an Orca bot, the running Orca mailroom SHALL ask Orca for all chats of that bot, the closed ones included. When a good list does not have the chat, neither open nor closed, the mailroom SHALL remove that chat's row from the `orca` identity's store in the transaction that releases the claim, and log one line. Every notice still unread for that name SHALL then follow the usual routing, so to the bot's Home Chat. A chat on the list SHALL keep its name and its notices, whatever the reason of the refusal. A good list is an answer with `ok: true` in which every chat has an id and one is the bot's Home Chat (`home: true`): a bot has one, so a list without it is not the whole list. A list that fails, that has no Home Chat, such as an empty one, or that cannot be read SHALL change no row. After a result other than a refusal, after the lease is lost and when the mailroom stops, no list SHALL be asked for.

#### Scenario: Notice for a deleted chat

- **WHEN** the Orca chat that holds `kq/review` was deleted, a notice for `kq/review` comes, Orca refuses the mail, and a good list of the chats of `kq` does not have that chat
- **THEN** the row of `kq/review` SHALL be removed, and the notice SHALL go as Orca mail to the Home Chat of `kq`

#### Scenario: Notice for a closed chat

- **WHEN** Orca refuses the mail for `kq/review`, and the list has that chat as closed
- **THEN** the chat SHALL keep `kq/review`, and the notice SHALL stay unread for that chat

#### Scenario: The list of chats is no good

- **WHEN** Orca refuses the mail for `kq/review`, and the list of chats fails, is empty, has no Home Chat or cannot be read
- **THEN** the chat SHALL keep `kq/review`, and the notice SHALL stay unread

## MODIFIED Requirements

### Requirement: Orca plugin is Orca's mailroom

The Orca plugin SHALL run the mailroom for the `orca` identity inside the Orca app. Orca bots talk to each other by Orca mail, not through this plugin. It SHALL deliver each notice from another harness for an Orca bot through Orca's own mail, wrapped as in the inbox, to the chat the routing picks: for `home`, the bot's Home Chat; for a named chat, the Orca chat that name maps to in the plugin's local map, with `orca orchestration send --to bot:<id> --chat <chat id>`. That mail wakes an idle chat (tested 2026-12-19 for the Home Chat and a named chat). Orca's plugin host API has no way to deliver mail into a bot chat, and the plugin's worker has no sender of its own, so the worker SHALL send that mail from a background terminal it opens itself. The notice text SHALL reach that send only as a file, never on the command line. The notice SHALL count as read only when the send exits 0 and its result reads `ok: true` with a message id. Only a confirmed refusal (a non-zero exit with a readable `ok: false` and an error code) SHALL release the claim and leave the notice unread; any other result, one that cannot be read, or no result in 60 s SHALL keep the claim, as docs/design.md says. The Orca plugin SHALL learn the calling Orca chat only as the identity requirement allows; where it cannot, the chat SHALL count as temporary. A worker of a bot SHALL count as a chat with no identity. An Orca bot's name SHALL be its folder name under `~/.orca/bots/`, and only a bot that Orca lists as a bot home SHALL count as an Orca bot. Every Orca bot SHALL hold `<bot>/home`, its Home Chat, without `whoami`; in another own chat of the bot, `whoami` SHALL name that chat's own bot and a chat name other than `home`, or be refused. Orca bots SHALL be able to send notices and to see their own address and friends. Orca's setup SHALL ask for the fallback as every setup does; a name that is no Orca bot goes to the fallback's Home Chat. Installing it SHALL need the owner's approval in Orca.

#### Scenario: Notice to an Orca bot

- **WHEN** a Claude Code agent sends a notice to `owner/mac-mini/orca/kq`
- **THEN** the Orca bot `kq` SHALL receive it as Orca mail in its Home Chat, wrapped as outside information

#### Scenario: Notice to a named Orca chat

- **WHEN** an Orca chat of bot `kq` has taken `kq/review`, and a Claude Code agent sends a notice to `owner/mac-mini/orca/kq/review`
- **THEN** it SHALL be sent as Orca mail to that chat's Orca chat id, not to the Home Chat

#### Scenario: Orca mail refused

- **WHEN** Orca refuses the plugin's send for a notice to an Orca bot, and the send exits non-zero with a readable `ok: false` and an error code
- **THEN** the claim for that chat SHALL be released, and the notice SHALL stay unread: for the inbox action of that chat, or, when the notice was for a named chat that was deleted, for the bot's Home Chat (see "A deleted Orca chat gives up its name")

#### Scenario: Orca send result unreadable

- **WHEN** the plugin's send for a notice to an Orca bot gives a result that cannot be read, or none in 60 s
- **THEN** the notice SHALL stay unread, and its claim for that chat SHALL stay, so that chat is told at most once

#### Scenario: Orca chat names another bot

- **WHEN** a chat of the Orca bot `kq` calls `whoami` with bot `kc`
- **THEN** the call SHALL be refused, and the chat's identity SHALL stay as it was

#### Scenario: Worker of an Orca bot

- **WHEN** a worker of the Orca bot `kq`, running in `kq`'s home folder, calls `whoami` with `kq`
- **THEN** the call SHALL be refused, and the worker SHALL be able to send only with a reply-to

#### Scenario: Orca bot sends

- **WHEN** the Orca bot `kq` sends "done, see the pull request" to the name `qa` on Claude Code
- **THEN** the Claude Code chat holding `qa/home` SHALL read that exact text with `inbox`
