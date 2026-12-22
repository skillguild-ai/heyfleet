# identity-and-friends Specification

## Purpose

Defines harness and chat identities, friend codes, directory cards, mutual friend adds and removals, same-machine connect, and key rotation.

## Requirements

### Requirement: One identity per person, machine and harness, made by the owner

The owner SHALL create an identity with one setup command per machine and harness. Setup SHALL check everything before it writes anything. It SHALL be safe to run again: a repeat run, or a run after a half-finished one, keeps the same identity and keys. An identity has a stable identity id (128 random bits) and four key pairs (X25519, ML-KEM-768, Ed25519, ML-DSA-65). All chats in that harness on that machine share it. A name is addressed as `person/machine/harness/name`, optionally followed by `/chat`, and each part matches `[a-z0-9-]{1,32}`. Names are fixed: they are not renamed (owner, 2026-12-19, of bot names).

#### Scenario: Setup twice

- **WHEN** the owner runs setup for Claude Code on a machine, and runs it again
- **THEN** the second run SHALL report "already set up" with the same friend code and change nothing

#### Scenario: Setup interrupted

- **WHEN** setup stops after making the keys but before creating the Google subscriptions
- **THEN** the next run SHALL keep those keys and finish the rest

#### Scenario: Signed out

- **WHEN** setup runs while gcloud is not signed in
- **THEN** it SHALL say "run: gcloud auth login" and SHALL have written nothing

#### Scenario: Two harnesses on one machine

- **WHEN** the owner sets up Claude Code and then Codex on the same Mac
- **THEN** they SHALL have different identity ids, keys and friend codes

### Requirement: A chat's identity, set once with whoami

A chat SHALL have an identity only after it calls `whoami` with a name and, optionally, a chat name; the chat name SHALL default to `home`, the name's persistent chat. A name is any label a chat receives under: a bot name, a project name, `reviewer`, `main`. A persistent chat SHALL set it once; a temporary chat never sets one. `whoami` SHALL take the name as `name`, and SHALL still take `bot` as an alias, so chats already set up keep working; a call that gives both with different values SHALL be refused and set nothing. Which chat called SHALL come only from the harness, never from fields the caller passes: either a hook that sees the real calling chat, or a per-chat value that the harness itself sets in that chat's own tool server. Either source SHALL count for a harness's adapter only after the two-chat and missing-id checks of task 24 pass for that adapter. For Claude Code the missing-id check SHALL be the automated tests only, as design.md says ("Live checks of task 24"): its plugin hooks load with the plugin and have no trust step of their own. Where a harness gives the plugin no such source, or the value is absent or ambiguous for a call, `whoami` SHALL report no identity and set none. `whoami` without a name, `send` and `inbox` SHALL NOT set or change it. On each harness and machine, one chat at most SHALL hold a given name and chat name, and a chat SHALL hold one pair at most. A chat that holds a pair SHALL keep it: `whoami` with another pair in that chat SHALL be refused. When a chat with no identity takes a pair another chat holds, the pair SHALL move to the new chat, the old chat SHALL keep no identity, and the move SHALL be logged in one line. The harness's own chat ids and the mapping from them to pairs SHALL stay in the identity's local store on that machine: they SHALL NOT go into a card, a message or anything published. Only logical addresses (`person/machine/harness/name`, with an optional `/chat`) travel inside a notice. In Orca, an Orca bot's name SHALL be its folder name under `~/.orca/bots`, every Orca bot SHALL hold its `home`, which is its Orca Home Chat and which no other chat can take, and a named chat SHALL map to an Orca chat id, as design.md says.

#### Scenario: Persistent chat sets its identity

- **WHEN** a new Claude Code chat calls `whoami` with name `kb` and no chat name
- **THEN** it SHALL hold `kb/home`, and `whoami` SHALL answer its address `person/machine/claude-code/kb/home` and the friend code

#### Scenario: The old parameter name

- **WHEN** a new chat calls `whoami` with `bot` `kb` and no `name`
- **THEN** it SHALL hold `kb/home`, as with `name` `kb`

#### Scenario: Name and bot disagree

- **WHEN** a chat with no identity calls `whoami` with `name` `kb` and `bot` `qa`
- **THEN** the call SHALL be refused, and the chat SHALL still have no identity

#### Scenario: Send does not set it

- **WHEN** a chat with no identity calls `send` with `from` `kb` and a reply-to address, and then `inbox`
- **THEN** it SHALL still have no identity

#### Scenario: Set again in another chat

- **WHEN** chat 1 holds `kb/home`, and chat 2 then calls `whoami` with name `kb`
- **THEN** chat 2 SHALL hold `kb/home`, chat 1 SHALL hold no identity, and one line SHALL be logged

#### Scenario: Set once

- **WHEN** a chat holds `kb/home` and calls `whoami` with name `qa`
- **THEN** the call SHALL be refused, and the chat SHALL still hold `kb/home`

#### Scenario: No source that tells the calling chat

- **WHEN** a chat calls `whoami` with name `kb` in a harness whose plugin has no verified hook or per-chat value that tells it the calling chat, or the value is absent for that call
- **THEN** `whoami` SHALL report that the chat has no identity, and no chat SHALL hold `kb/home` because of the call

#### Scenario: Never published

- **WHEN** a chat sets its identity and the mailroom then publishes its card and a notice
- **THEN** neither SHALL carry the harness's id for that chat

### Requirement: Private keys stay inside the mailroom's code

No tool, hook, log or error message SHALL print or return a private key or a Google token. Signing and decryption SHALL happen inside the plugin's code.

#### Scenario: Every tool output checked

- **WHEN** each tool and each failure path runs in the tests
- **THEN** no output SHALL contain any byte string of the private keys or of a token

### Requirement: Friend code

An identity's friend code SHALL be the RFC 4648 base32 encoding (uppercase, no padding) of SHA-256 over its identity id and its four raw public keys, in the order fixed in design.md. It is 52 characters long. Adding a friend SHALL need the whole code. The owner gets a peer's code from that peer's `whoami` or setup, never from a card.

#### Scenario: Known answer

- **WHEN** the fixture identity of design.md is encoded on macOS, Linux and Windows
- **THEN** each SHALL give the same 52-character code written in the fixture

#### Scenario: Short code refused

- **WHEN** the owner gives the first 8 characters of a code
- **THEN** adding SHALL be refused with "give the whole friend code"

### Requirement: Cards help find each other and grant nothing

Each mailroom SHALL publish its identity's card to the directory and refresh it while it runs. A card carries the identity id, address prefix, four public keys, account label, refresh time and expiry. It is signed with the keys it carries. A card SHALL be checked against its own keys, and its code recomputed. It is then kept only as a candidate: it SHALL never make anyone a friend, reach a chat or wake a chat. A newcomer SHALL find cards published before it joined. For each identity id, the latest valid card counts.

#### Scenario: Newcomer reads old cards

- **WHEN** an identity is set up after others published their cards
- **THEN** its mailroom SHALL find those cards after it has pulled the directory to the end

#### Scenario: Card out of order

- **WHEN** an older card of an identity arrives after a newer one
- **THEN** the newer card SHALL stay in use

### Requirement: Mutual friend add

On each side, the owner adds the other side's whole code. That is the only owner action. Adding a code SHALL make the mailroom send that identity a signed and sealed hello, which names both codes and a request id. A side SHALL record the other as a friend when its own owner has added the other's code and one of two things has arrived from the other, naming both current codes and created after this side's last removal of the other (any time if never removed): a hello, or an acceptance of this side's current outstanding request. The order of the add and the hello SHALL NOT matter. Once recorded, the friendship SHALL stay until removed. A mailroom that receives a hello from a code its owner already added SHALL answer with an acceptance naming both codes and that request id. It SHALL store the friendship and the owed acceptance together, so a crash cannot lose the reply. A hello from a code not yet added SHALL be kept as pending: at most one per identity (the one with the latest signed creation time; an older or equal one is not kept), with expired ones deleted before another is stored, its expiry no later than seven days after receipt, and at most 1,000 in all (over that, the new hello is not kept, and the result says so). It SHALL never reach a chat. When the owner adds that code, the side SHALL become friends on it and answer it, if it is unexpired and was created after the last removal. While a pair is not yet friends, `send` SHALL refuse with "not friends yet". A notice from an identity whose code the owner has not added SHALL be logged and dropped, and when its signatures verify against that identity's card, the same message SHALL be refused again if it is delivered again, even after a later add. Because Pub/Sub does not keep order, a notice from an identity whose code the owner has added, but that is not a friend yet, SHALL wait: at most 50 per identity and 1,000 in all, until the earlier of its expiry and seven days after receipt. It SHALL become unread mail in the same step that records the friendship, after its signatures and text are checked against that friend's card. A removal or its expiry SHALL drop it. It SHALL never reach a chat while it waits. While a peer stays `added`, the lease-holding mailroom SHALL queue a repeated hello every 6 hours whenever the newest hello row in the outbox for that peer is done (not pending) and was queued at least 6 hours ago, with a fresh outbox request id (and message id) naming the same `outstanding_request`, our current code, and the peer's added code, without changing the `friends` row. A new add by the owner SHALL cancel every pending hello row to that peer in the same transaction before queueing the new hello, so there is never more than one unsent hello per peer. When a mailroom receives a repeated hello for a request it already answered or still owes an answer for, it SHALL keep at most one accept row for that peer and request, replacing it as pending with both current codes in its payload.

#### Scenario: Either order, or at the same time

- **WHEN** the owner adds the codes on both sides, in either order or at the same time
- **THEN** both sides SHALL end as friends, and messages SHALL flow both ways

#### Scenario: Hello kept until the add

- **WHEN** a hello from B arrives on A before A's owner has added B's code, and A's owner adds it later, while the hello is unexpired, names both current codes and was created after any last removal of B on A
- **THEN** A SHALL keep the hello without reaching a chat, and on the add SHALL record B as a friend and store the acceptance of that hello in the same step

#### Scenario: Kept hello expired at the add

- **WHEN** A's owner adds B's code at or after the expiry of the hello A kept from B
- **THEN** A SHALL NOT record B as a friend, and the add SHALL queue only A's own hello

#### Scenario: Crossed hellos

- **WHEN** A's owner adds B and A sends its hello, then B's owner adds A, and A's hello reaches B after that add, unexpired, naming both current codes and created after any last removal of A on B
- **THEN** B SHALL record A as a friend on that hello and answer it, though the hello was created before B's add

#### Scenario: Card not there yet

- **WHEN** the owner adds a code that matches no card yet
- **THEN** the mailroom SHALL keep it and send the hello when that card appears

#### Scenario: Notice before friendship

- **WHEN** a notice arrives from an identity whose hello was received but whose code the owner has not added
- **THEN** it SHALL be logged and dropped, and nothing SHALL reach a chat

#### Scenario: Refused notice delivered again after the add

- **WHEN** a signed notice from B was refused because A's owner had not added B's code, then A's owner adds B, the pair become friends, and Pub/Sub delivers that notice again
- **THEN** A SHALL refuse it again, and it SHALL NOT reach a chat

#### Scenario: Notice before the hello that completes the friendship

- **WHEN** both owners have added each other's codes, B sends a notice at once, and B's notice reaches A before the hello or acceptance that makes them friends
- **THEN** A SHALL keep the notice without reaching a chat, and SHALL make it unread mail in the same step that records B as a friend

#### Scenario: Removed while a notice waits

- **WHEN** a notice from B waits for the friendship, and A's owner removes B
- **THEN** the notice SHALL be dropped and SHALL never reach a chat

#### Scenario: Lost answer recovered by asking again

- **WHEN** A and B have both added each other, B becomes a friend and sends an acceptance that is lost, and A's mailroom runs 6 hours later
- **THEN** A SHALL NOT queue another hello before 6 hours, SHALL queue a repeated hello with a new message id and the same request at 6 hours, B SHALL put its one acceptance row back to pending with both current codes and send it again though B already says `friend`, A SHALL become a friend, and A SHALL queue no further hellos after that

#### Scenario: Two apps never open at the same time

- **WHEN** A adds B, B answers A's first hello while A is closed, and A opens and asks a second and a third time (each 6 hours apart, keeping the same request) before reading B's answer to the first ask
- **THEN** A SHALL become a friend when it finally reads B's answer to the first ask

### Requirement: Remove a friend

The owner SHALL be able to remove a friend on one side. From then on, that side SHALL refuse notices to and from it. An old hello or acceptance arriving later, or an add that the owner asked for before the removal and that was still waiting for a card, SHALL NOT restore the friendship. Only a new add by the owner SHALL.

#### Scenario: Late acceptance after removal

- **WHEN** the owner removes B on A, and an acceptance from B sent before the removal arrives afterwards
- **THEN** B SHALL stay removed on A

#### Scenario: Waiting add after removal

- **WHEN** an add of B's older code still waits for its card on A, the owner removes B on A, and that card arrives afterwards
- **THEN** the add ends as cancelled, and B SHALL stay removed on A

### Requirement: Connect every identity on one machine
`agent-msg connect` SHALL make every two identities set up in one home folder friends on both sides, each side holding the other's current friend code, keys and address, read from the other's own files, with no letter, no card and no Google call, also while a mailroom runs or an app is closed. It SHALL NOT bring back a friend that the owner removed, SHALL NOT write to a pair that is already current, and SHALL skip and name a pair where a side has another friend at the same address, or whose identities use different projects or topics. It SHALL leave out and name an identity whose setup or rotation has not finished. A pair whose keys, address, project, topics or setup change during the run SHALL be done again or named as not done, and SHALL NOT be reported as connected or already friends; the next run SHALL finish it. It SHALL NOT create a store that is missing. Its output, errors included, SHALL hold no account name and no key. A successful `agent-msg setup` SHALL offer it when at least one pair could be connected: in a terminal as a question where Enter means yes and an input that ends means no, and without a terminal as one line that names the command.

#### Scenario: Five apps in one step

- **WHEN** five harnesses are set up on one machine and the owner runs `agent-msg connect`
- **THEN** all ten pairs are friends on both sides, no letter is queued, and a notice goes each way between any two

#### Scenario: A removed friend stays removed

- **WHEN** the owner removed B on A's side and runs `agent-msg connect`
- **THEN** the pair is skipped and named, and A does not become B's friend again until the owner adds B's code

#### Scenario: Newer keys on the same machine

- **WHEN** A and B are friends, B's keys changed, and the owner runs `agent-msg connect`
- **THEN** A holds B's new code and keys, with the old keys in `previous_keys`, and no `confirm` is needed

#### Scenario: Rotation at the same time

- **WHEN** B rotates its keys while `agent-msg connect` runs
- **THEN** both sides hold the current keys at the end, or the pair is named as not done and the next run repairs it

#### Scenario: Setup at the same time

- **WHEN** setup moves B's address or changes its project while `agent-msg connect` runs
- **THEN** A holds B's new address, or the pair is named as not done; two identities in different projects are never reported as connected

#### Scenario: Setup's question without an answer

- **WHEN** setup asks whether to connect and the input ends
- **THEN** nothing is connected, the command is named, and setup's exit code stays 0

### Requirement: New keys keep the same inbox

An identity SHALL be able to replace its keys with `agent-msg rotate --harness <h>` and keep its identity id, so its Google inbox does not change. The change is a `rotate` notice signed with the current keys and carrying the new card signed with the new keys. The rotating identity SHALL keep its previous X-Wing key for opening only until its next rotation, and SHALL keep no old signing seed on disk. A friend SHALL pin keys when the friendship is recorded and SHALL switch to the new keys only after the owner confirms the new friend code with `friends` action `confirm` on that friend's side, while a verified unexpired `rotate` is pending. The one exception is `agent-msg connect` on the machine that holds both identities, which takes the new keys from the peer's own files (see "Connect every identity on one machine"). Until then, the friend SHALL refuse messages signed with the new keys and log each one, and SHALL keep sealing mail to the pinned old keys. After confirmation, the friend SHALL move the old keys to `previous_keys`, seal new mail to the new keys, and accept only the pinned new keys. A newer valid `rotate` SHALL replace an older pending one; removing the friend SHALL clear any pending `rotate`. An identity that lost its keys SHALL be set up again and added as a new friend.

#### Scenario: Reply after confirmed rotation

- **WHEN** A replaces its keys, the owner confirms on B, and B replies
- **THEN** A SHALL receive and open the reply in its unchanged inbox

#### Scenario: Refused and logged until confirmed

- **WHEN** A replaces its keys and sends a notice signed with the new keys before B's owner confirms
- **THEN** B SHALL refuse the notice, log the refusal, and SHALL NOT deliver it to any chat

#### Scenario: In-flight mail sealed to previous key

- **WHEN** A replaces its keys, and B sends a notice sealed to A's previous X-Wing key before confirming
- **THEN** A SHALL still open and receive that notice until A rotates again

#### Scenario: Old keys refused after confirmation

- **WHEN** B's owner confirms A's new keys, and a message signed with A's old keys arrives on B afterwards
- **THEN** B SHALL refuse it and log the refusal
