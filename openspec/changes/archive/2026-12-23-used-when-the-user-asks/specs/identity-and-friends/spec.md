## MODIFIED Requirements

### Requirement: A chat's identity, set once with whoami

A chat SHALL have an identity only after it calls `whoami` with a name and, optionally, a chat name (an Orca bot's Home Chat has one without it); the chat name SHALL default to `home`, the name's persistent chat. A name is any label a chat receives under: a bot name, a project name, `reviewer`, `main`. A chat SHALL set it once, when its user asks for it or has allowed it. A chat with no identity is temporary, and SHALL stay so until then; a worker of an Orca bot SHALL never set one. `whoami` SHALL take the name as `name`, and SHALL still take `bot` as an alias, so chats already set up keep working; a call that gives both with different values SHALL be refused and set nothing. Which chat called SHALL come only from the harness, never from fields the caller passes: either a hook that sees the real calling chat, or a per-chat value that the harness itself sets in that chat's own tool server. Either source SHALL count for a harness's adapter only after the two-chat and missing-id checks pass for that adapter. For Claude Code the missing-id check SHALL be the automated tests only, as docs/design.md says: its plugin hooks load with the plugin and have no trust step of their own. Where a harness gives the plugin no such source, or the value is absent or ambiguous for a call, `whoami` SHALL report no identity and set none. `whoami` without a name, `send` and `inbox` SHALL NOT set or change it. On each harness and machine, one chat at most SHALL hold a given name and chat name, and a chat SHALL hold one pair at most. A chat that holds a pair SHALL keep it: `whoami` with another pair in that chat SHALL be refused. When a chat with no identity takes a pair another chat holds, the pair SHALL move to the new chat, the old chat SHALL keep no identity, and the move SHALL be logged in one line. The harness's own chat ids and the mapping from them to pairs SHALL stay in the identity's local store on that machine: they SHALL NOT go into a card, a message or anything published. Only logical addresses (`person/machine/harness/name`, with an optional `/chat`) travel inside a notice. In Orca, an Orca bot's name SHALL be its folder name under `~/.orca/bots`, every Orca bot SHALL hold its `home`, which is its Orca Home Chat and which no other chat can take, and a named chat SHALL map to an Orca chat id, as docs/design.md says.

#### Scenario: Persistent chat sets its identity

- **WHEN** a new Claude Code chat calls `whoami` with name `kq` and no chat name
- **THEN** it SHALL hold `kq/home`, and `whoami` SHALL answer its address `person/machine/claude-code/kq/home` and the friend code

#### Scenario: The old parameter name

- **WHEN** a new chat calls `whoami` with `bot` `kq` and no `name`
- **THEN** it SHALL hold `kq/home`, as with `name` `kq`

#### Scenario: Name and bot disagree

- **WHEN** a chat with no identity calls `whoami` with `name` `kq` and `bot` `qa`
- **THEN** the call SHALL be refused, and the chat SHALL still have no identity

#### Scenario: Send does not set it

- **WHEN** a chat with no identity calls `send` with `from` `kq` and a reply-to address, and then `inbox`
- **THEN** it SHALL still have no identity

#### Scenario: Set again in another chat

- **WHEN** chat 1 holds `kq/home`, and chat 2 then calls `whoami` with name `kq`
- **THEN** chat 2 SHALL hold `kq/home`, chat 1 SHALL hold no identity, and one line SHALL be logged

#### Scenario: Set once

- **WHEN** a chat holds `kq/home` and calls `whoami` with name `qa`
- **THEN** the call SHALL be refused, and the chat SHALL still hold `kq/home`

#### Scenario: No source that tells the calling chat

- **WHEN** a chat calls `whoami` with name `kq` in a harness whose plugin has no verified hook or per-chat value that tells it the calling chat, or the value is absent for that call
- **THEN** `whoami` SHALL report that the chat has no identity, and no chat SHALL hold `kq/home` because of the call

#### Scenario: Never published

- **WHEN** a chat sets its identity and the mailroom then publishes its card and a notice
- **THEN** neither SHALL carry the harness's id for that chat
