## MODIFIED Requirements

### Requirement: One identity per person, machine and harness, made by the owner

The owner SHALL create an identity with one setup command (`heyfleet setup`, from the `@skillguild/heyfleet` npm package or a repo checkout) per machine and harness. Both Pub/Sub topics (default `messages` and `directory`, or the configured `--messages-topic` and `--directory-topic` names) SHALL already exist before setup runs, and setup SHALL NOT create topics. Setup SHALL check everything before it writes anything, including that the Google Cloud project ID is a standard project ID (6 to 30 lowercase letters, digits or hyphens, starting with a letter and not ending with a hyphen) and that both configured Pub/Sub topics exist. When one or both topics are missing, setup SHALL stop, write nothing, name every missing topic, and print the command that creates each (`gcloud pubsub topics create <name> --project <project>`, and `--message-retention-duration=31d` for the directory topic). When Google answers 403 (permission denied on `pubsub.topics.get`) for a topic, setup SHALL NOT stop for that alone; it SHALL go on and say in one line what could not be checked, without printing the owner's account name in that line or in missing-topic messages. Any other failure while checking a topic SHALL stop setup before writing anything. Setup SHALL be safe to run again: a repeat run, or a run after a half-finished one, keeps the same identity and keys, including when the topics cannot be read (403). An identity has a stable identity id of 128 random bits and four key pairs: X25519, ML-KEM-768, Ed25519 and ML-DSA-65. All chats in that harness on that machine share it. A name is addressed as `person/machine/harness/name`, optionally followed by `/chat`, and each part matches `[a-z0-9-]{1,32}`. The name of a chat or bot is fixed: it is not renamed. The computer can get another name, with `heyfleet setup --harness <app> --machine <name>`.

#### Scenario: Setup twice

- **WHEN** the owner runs setup for Claude Code on a machine, and runs it again with unchanged settings while the identity's own card is matching, unexpired and less than 24 hours old
- **THEN** the second run SHALL report "already set up" with the same friend code and change nothing; if the identity's own card is missing, expired, mismatched, or 24 hours old or older, the second run SHALL publish the card again and report that change rather than "already set up"

#### Scenario: Setup interrupted

- **WHEN** setup stops after making the keys but before creating the Google subscriptions
- **THEN** the next run SHALL keep those keys and finish the rest

#### Scenario: Signed out

- **WHEN** setup runs while gcloud is not signed in
- **THEN** it SHALL say "run: gcloud auth login" and SHALL have written nothing

#### Scenario: Two harnesses on one machine

- **WHEN** the owner sets up Claude Code and then Codex on the same Mac
- **THEN** they SHALL have different identity ids, keys and friend codes

#### Scenario: Topics must exist beforehand

- **WHEN** the owner prepares a Google Cloud project for setup
- **THEN** both the messages topic and the directory topic SHALL already exist, because setup SHALL NOT create topics

#### Scenario: Missing topic stops setup before writing

- **WHEN** setup runs and one or both configured topics (default or overridden by `--messages-topic` / `--directory-topic`) do not exist in the project
- **THEN** setup SHALL check both topics, stop before writing any file or folder or creating any subscription, name every missing topic, print `gcloud pubsub topics create <name> --project <project>` for a missing messages topic and `gcloud pubsub topics create <name> --message-retention-duration=31d --project <project>` for a missing directory topic, and print no owner account name in those messages

#### Scenario: Unreadable topic does not stop setup

- **WHEN** setup runs on a fresh or already set up machine and Google answers 403 (`pubsub.topics.get` denied) for one or both configured topics
- **THEN** setup SHALL NOT stop for that alone, SHALL go on as before, and SHALL say in one line what could not be checked without adding the owner's account name

#### Scenario: Invalid project ID refused

- **WHEN** setup receives a project ID that is not 6 to 30 lowercase letters, digits or hyphens starting with a letter and not ending with a hyphen (such as a legacy domain-scoped ID)
- **THEN** setup SHALL refuse it and write nothing

#### Scenario: Installed from npm

- **WHEN** the owner installs `@skillguild/heyfleet` from npm without checking out the repo
- **THEN** the `heyfleet` command SHALL provide `setup`, `doctor`, `rotate` and `connect`

### Requirement: A chat's identity, set once with whoami

A chat SHALL have an identity only after it calls `whoami` with a name and, optionally, a chat name (an Orca bot's Home Chat has one without it); the chat name SHALL default to `home`, the name's persistent chat. A name is any label a chat receives under: a bot name, a project name, `reviewer`, `main`. A persistent chat SHALL set it once; a temporary chat never sets one. `whoami` SHALL take the name as `name`, and SHALL still take `bot` as an alias, so chats already set up keep working; a call that gives both with different values SHALL be refused and set nothing. Which chat called SHALL come only from the harness, never from fields the caller passes: either a hook that sees the real calling chat, or a per-chat value that the harness itself sets in that chat's own tool server. Either source SHALL count for a harness's adapter only after the two-chat and missing-id checks pass for that adapter. For Claude Code the missing-id check SHALL be the automated tests only, as docs/design.md says: its plugin hooks load with the plugin and have no trust step of their own. Where a harness gives the plugin no such source, or the value is absent or ambiguous for a call, `whoami` SHALL report no identity and set none. `whoami` without a name, `send` and `inbox` SHALL NOT set or change it. On each harness and machine, one chat at most SHALL hold a given name and chat name, and a chat SHALL hold one pair at most. A chat that holds a pair SHALL keep it: `whoami` with another pair in that chat SHALL be refused. When a chat with no identity takes a pair another chat holds, the pair SHALL move to the new chat, the old chat SHALL keep no identity, and the move SHALL be logged in one line. The harness's own chat ids and the mapping from them to pairs SHALL stay in the identity's local store on that machine: they SHALL NOT go into a card, a message or anything published. Only logical addresses (`person/machine/harness/name`, with an optional `/chat`) travel inside a notice. In Orca, an Orca bot's name SHALL be its folder name under `~/.orca/bots`, every Orca bot SHALL hold its `home`, which is its Orca Home Chat and which no other chat can take, and a named chat SHALL map to an Orca chat id, as docs/design.md says.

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

### Requirement: Friend code

An identity's friend code SHALL be the RFC 4648 base32 encoding (uppercase, no padding) of SHA-256 over its identity id and its four raw public keys, in the order fixed in docs/design.md. It is 52 characters long. Adding a friend SHALL need the whole code. The owner gets a peer's code from that peer's `whoami`, setup, `doctor` or `rotate`, never from a card. On one machine, `heyfleet connect` derives each peer's code from that peer's own files and never from a card.

#### Scenario: Known answer

- **WHEN** the fixture identity of docs/design.md is encoded on macOS, Linux and Windows
- **THEN** each SHALL give the same 52-character code written in the fixture

#### Scenario: Short code refused

- **WHEN** the owner gives the first 8 characters of a code
- **THEN** adding SHALL be refused with "give the whole friend code"

#### Scenario: Own friend code refused

- **WHEN** the owner calls `friends` with action `add` or `confirm` and this identity's own friend code
- **THEN** the call SHALL be refused with `"that is this identity's own code"`

### Requirement: Remove a friend

The owner SHALL be able to remove a friend on one side. From then on, that side SHALL refuse notices to and from it. Removal is local and SHALL NOT notify the other side. An old hello or acceptance arriving later, or an add that the owner requested before the removal and that was still waiting for a card, SHALL NOT restore the friendship. Only a new add by the owner SHALL. When a removal only cancels an add that the mailroom has not done yet, and this side holds no friend record and no kept hello of that peer, no time is recorded: a hello from before it still counts for a new add. After a new add, a notice created at or before the removal (by the times the two sides signed and recorded) SHALL be refused as stale on arrival and if it waited before friendship was recorded (while the peer is still removed, notices are refused as not friends); notices already stored before the removal SHALL stay hidden. A notice that this side wrote to the friend before the removal and that has not gone out SHALL never go out, also after a new add, neither from the outbox nor on a `retry`. For these notices of this side, before and after SHALL be the order in which its own store recorded them, whatever its clock says. When an in-flight `friends` `add` call is cancelled by a removal while waiting for the mailroom, it SHALL answer with status `cancelled` and one plain sentence saying that the peer was removed rather than answering `queued`.

#### Scenario: Late acceptance after removal

- **WHEN** the owner removes B on A, and an acceptance from B sent before the removal arrives afterwards
- **THEN** B SHALL stay removed on A

#### Scenario: Waiting add after removal

- **WHEN** an add of B's older code still waits for its card on A, the owner removes B on A, and that card arrives afterwards
- **THEN** the add ends as cancelled, and B SHALL stay removed on A

#### Scenario: In-flight add cancelled while waiting

- **WHEN** A has B's card stored, `friends` `add` is called for B's code and waits for the mailroom, and B is removed on A before the mailroom processes the add (or the mailroom finds the add void after removal)
- **THEN** the `friends` `add` call SHALL return status `cancelled` with a plain sentence stating that B was removed, rather than `queued`

#### Scenario: Removal is not told to the other side

- **WHEN** the owner removes B on A without removing A on B, and B sends a notice to A
- **THEN** B SHALL still list A as `friend` and `send` SHALL report "published" when Google accepts it, while A SHALL refuse and drop the notice on arrival

#### Scenario: Pre-removal notice after re-add

- **WHEN** B creates a notice to A, A's owner removes B and later adds B again, and a notice created at or before the removal, by the times that the two sides signed and recorded, arrives on A (or waited while friendship was not yet recorded)
- **THEN** A SHALL refuse and drop it as stale rather than storing it, and it SHALL never reach a chat

#### Scenario: Removing an already-removed friend again

- **WHEN** the owner calls `friends` action `remove` a second time for a removed peer whose `friends` record retains its code
- **THEN** `friends` SHALL answer `"removed"` again rather than `"not a friend"`

#### Scenario: Our own waiting notice after a new add

- **WHEN** a notice to B waits in A's outbox, the owner removes B on A and adds B again, and then a mailroom runs
- **THEN** A SHALL NOT publish that notice, and a `retry` of it SHALL answer "not sent" and say that B was removed after it was written

#### Scenario: The clock is set back

- **WHEN** the owner removes B on A and adds B again, A's clock is set back to before the removal, and A sends a new notice to B
- **THEN** the new notice SHALL go out, and a notice written before the removal SHALL NOT, whatever times they carry

### Requirement: New keys keep the same inbox

An identity SHALL be able to replace its keys with `heyfleet rotate --harness <h>` and keep its identity id, so its Google inbox does not change. The change is a `rotate` notice signed with the current keys and carrying the new card signed with the new keys. The rotating identity SHALL keep its previous X-Wing key for opening only until its next rotation, and SHALL keep no old signing seed on disk. A friend SHALL pin keys when the friendship is recorded and SHALL switch to the new keys only after the owner confirms the new friend code with `friends` action `confirm` on that friend's side, while a verified unexpired `rotate` is pending. The one exception is `heyfleet connect` on the machine that holds both identities, which takes the new keys from the peer's own files (see "Connect every identity on one machine"). Until confirmation, the friend SHALL refuse messages signed with the new keys and log each one, and SHALL keep sealing mail to the pinned old keys. After confirmation, the friend SHALL retire the old keys, seal new mail to the new keys, and accept only the pinned new keys. When a friend receives a newer valid `rotate` signed by the keys it still pins, that `rotate` SHALL replace the older pending one. If the rotating identity rotates a second time before the friend confirms the first, the friend SHALL refuse the second `rotate` because it still pins the original keys; the owner recovers by removing the friend and adding its new code, or by running `heyfleet connect` when both are on one machine. Removing the friend SHALL clear any pending `rotate`. An identity that lost its keys SHALL be set up again and added as a new friend.

#### Scenario: Reply after confirmed rotation

- **WHEN** A replaces its keys, the owner confirms on B, and B replies
- **THEN** A SHALL receive and open the reply in its unchanged inbox

#### Scenario: Refused and logged until confirmed

- **WHEN** A replaces its keys and sends a notice signed with the new keys before B's owner confirms
- **THEN** B SHALL refuse the notice, log the refusal, and SHALL NOT deliver it to any chat

#### Scenario: Unconfirmed new-key notice stays refused after confirmation

- **WHEN** B already holds A's pending `rotate`, A sends a notice signed with those pending new keys, B refuses it, B then confirms A's new keys, and Pub/Sub delivers that same notice again
- **THEN** B SHALL refuse it again and SHALL NOT deliver it to any chat

#### Scenario: In-flight mail sealed to previous key

- **WHEN** A replaces its keys, and B sends a notice sealed to A's previous X-Wing key before confirming
- **THEN** A SHALL still open and receive that notice until A rotates again

#### Scenario: Old keys refused after confirmation

- **WHEN** B's owner confirms A's new keys, and a message signed with A's old keys (other than an unexpired redelivery of the last applied `rotate` itself) arrives on B afterwards
- **THEN** B SHALL refuse it and log the refusal

#### Scenario: Applied rotate redelivered after confirmation

- **WHEN** B has applied and confirmed A's `rotate`, and Pub/Sub delivers that same `rotate` again before it expires and before another rotation replaces the previous keys
- **THEN** B SHALL acknowledge it and log it as a duplicate rather than a signature refusal

#### Scenario: Newer valid rotation replaces older

- **WHEN** B receives a newer valid `rotate` from A signed by the keys B still pins while an earlier `rotate` from A is still pending on B
- **THEN** the newer valid `rotate` SHALL replace the older pending one

#### Scenario: Second rotation before confirmation refused

- **WHEN** A rotates a second time before B's owner confirms A's first rotation
- **THEN** B SHALL refuse the second `rotate` because B still pins A's original keys, and the owner recovers by removing A and adding A's new code on B (or running `heyfleet connect` when both are on one machine)

#### Scenario: Removing a friend clears a pending rotation

- **WHEN** a `rotate` from A is pending on B and B's owner removes A
- **THEN** removing A SHALL clear the pending rotation

#### Scenario: Rotation confirmed too late

- **WHEN** A's `rotate` notice expires after 7 days before B's owner confirms it
- **THEN** `confirm` SHALL find nothing pending, and `add` of A's new code SHALL be refused once A's new card is known (without that card yet, `add` first returns `waiting-for-card` and is refused when the card arrives); the owner recovers by removing A and adding A's new code on B (or running `heyfleet connect` when both are on one machine)

#### Scenario: Interrupted rotation recovers without making second new keys

- **WHEN** `heyfleet rotate` stops after staging the new keys and signed `rotate` notices (before or after switching `identity.json`, before queueing them in the outbox), and the owner runs `heyfleet rotate` again
- **THEN** it SHALL finish switching `identity.json` if needed, queue those staged `rotate` notices, publish that new card, and SHALL NOT generate a second set of new keys

#### Scenario: Moved address on another machine

- **WHEN** setup changes A's address prefix without rotating keys, and B is a friend on another machine
- **THEN** B SHALL keep A's pinned old address (a new card does not update it; sending to the new address reports "not friends yet" and adding the same code reports "already friends") until B's owner removes A and adds A again; on A itself, setup SHALL print a note telling the owner to quit that app and open it again, any open mailroom SHALL stop publishing and release its lease rather than republishing the old address, and `whoami` and `send` in open chats SHALL refuse with that same advice until `config.json` matches again or the app is quit and opened again

### Requirement: Custom Pub/Sub topic names

Setup SHALL accept `--messages-topic <name>` and `--directory-topic <name>` to override the default `messages` and `directory` topics, save custom names in `config.json` and keep them on repeat runs unless overridden. Each topic name SHALL be 3 to 255 characters from `[A-Za-z0-9._~+%-]`, starting with a letter and not starting with `goog` in any case, and the two topics SHALL differ. For an identity whose subscriptions are on another topic than the one asked for, setup SHALL refuse, write nothing, and name each such subscription and the command that deletes it; what waits in a deleted inbox is lost. Before publishing, a mailroom, tool server, or `heyfleet rotate` SHALL re-read the configured topic name and SHALL NOT send to an old topic after a change.

#### Scenario: Custom topic names saved and kept

- **WHEN** the owner runs setup with `--messages-topic custom-msg` and `--directory-topic custom-dir`, and runs setup again without those flags
- **THEN** setup SHALL save both custom names in `config.json`, create subscriptions on those topics, and keep both names on the repeat run

#### Scenario: Invalid or identical topic names refused

- **WHEN** the owner passes a topic name that breaks the Pub/Sub name rule, starts with `goog` in any case, or names the same topic for both messages and directory
- **THEN** setup SHALL refuse the run and write nothing

#### Scenario: Changed topic never sends to the old topic

- **WHEN** setup changes `messagesTopic` or `directoryTopic` in `config.json` while a mailroom, tool server, or `heyfleet rotate` is running
- **THEN** the running process SHALL NOT publish a notice or card to the old topic, and SHALL publish or defer the send to the new topic

### Requirement: Open apps stop when setup changes the address

When `config.json` changes `person` or `machine` — including a field missing where it stood before or added where it was missing — just as for `project`, `account`, or `robot`, an open mailroom SHALL stop publishing, release its lease, and report a plain-words error telling the user to quit the app and open it again (naming Claude, Codex, Orca, Antigravity, or GitHub Copilot where known), logged once per change to stderr in Claude Code, Codex and Copilot. Copilot's mailroom in the Orca plugin reports nothing: it ends and is started again with the new settings. In an open chat of any harness, `whoami` and `send` SHALL refuse with that same advice instead of returning or using the old address. Case or surrounding-space differences and repeat setups with the same names SHALL NOT stop a running app. When `setup` replaces `config.json` with another address on an existing setup, it SHALL print a one-line note telling the owner to quit that app and open it again.

#### Scenario: Running mailroom does not republish old address

- **WHEN** a mailroom is running for `owner/mac-a/<harness>`, `config.json` is changed to machine `mac-b` (or person `alice`, or a field is removed or added where it stood or was missing before), and a card refresh becomes due or the next loop tick runs
- **THEN** the running mailroom SHALL publish no card with `owner/mac-a/<harness>`, SHALL stop Pub/Sub activity and release its lease, and SHALL report a plain-words error telling the user to quit the app (by name where known) and open it again; in `core/tool-server.js` (Claude Code, Codex, Copilot) without a caller `onError`, one line that names what changed and gives that advice SHALL be written to stderr once per change rather than on every standby round

#### Scenario: Open chat whoami and send refuse after address or project change

- **WHEN** a chat's tool server is open in any supported harness (Claude Code, Codex, Copilot, Antigravity, or Orca) and `config.json` changes `person`, `machine`, `project`, `account`, or `robot`
- **THEN** `whoami` SHALL be refused without returning the old address and without changing chat identity, and `send` SHALL be refused as "not sent" without queueing a notice or embedding the old address, both naming the cause and telling the user to quit the app (Claude, Codex, Orca, Antigravity, or GitHub Copilot) and open it again

#### Scenario: Setup prints restart note only when this run replaced the address

- **WHEN** `heyfleet setup` replaces `config.json` with a different `person` or `machine` on an identity that was already set up
- **THEN** setup SHALL include a one-line note telling the owner to quit that app (Claude, Codex, Orca, Antigravity, or GitHub Copilot) and open it again (without printing any account name or secret), and SHALL NOT include that note on a fresh setup, on a Phase 1 failure, when `person` and `machine` stay the same, or when a concurrent setup already wrote that address before this run wrote `config.json`

#### Scenario: Harmless config variations do not stop a running app

- **WHEN** a running app reloads `config.json` where `person` or `machine` has different letter case or surrounding spaces, or after `setup` runs again with the same `person` and `machine`
- **THEN** the running mailroom and open chats SHALL continue working normally without stopping or refusing

### Requirement: An address that another identity has is said

`heyfleet doctor` and `heyfleet setup` SHALL say it when the directory cards in the identity's own store hold a current card of another identity with the same address (`person/machine/harness`). Neither SHALL pull the directory for it, so setup on a new machine, whose store is empty, says nothing, and a later run says what the store knows. The text SHALL name the address and the day of the other card, say that a notice for one of the two can reach the other, and give the exact setup command that gives this computer another name. An expired card, a card of the own identity (also after `rotate`) and a card of another harness SHALL NOT count.

The address is in use by another computer when the other card was made after this identity last sought the directory back (normally in its first setup) and less than 2 days ago. Then `doctor` SHALL report a problem and exit 1. In every other case, also when the store has no record of that moment, the card can be the old one of this same computer, from before `~/.heyfleet` was deleted. Then the text SHALL say so, say that there is nothing to do in that case, and give the day on which that card expires, and `doctor` SHALL NOT fail for it.

Setup SHALL look once its other checks have passed, and SHALL say it before it writes or publishes anything. When the address is in use and this identity's own card in the store does not have it already, setup SHALL refuse, write and publish nothing, and say from when on the name is free if the other computer does not use it any more. The command in a refusal SHALL repeat the options that the refused run was given, because that run saved none of them. Otherwise setup SHALL go on.

`doctor` SHALL change nothing for this check; SQLite itself can leave its side files `store.db-wal` and `store.db-shm` beside a store that is only read.

#### Scenario: Doctor when another computer uses the address

- **WHEN** the store holds a card of another identity with this address, made after this identity's first setup and less than 2 days ago, and the owner runs `doctor`
- **THEN** `doctor` SHALL name the address and the day of that card, give `heyfleet setup --harness <h> --machine <new-name>`, and exit 1

#### Scenario: Old card of the same computer

- **WHEN** `~/.heyfleet` was deleted, the app was set up again with the same names, the mailroom has read the old card from the directory, and the owner runs `doctor`
- **THEN** `doctor` SHALL say that this can be the old card of this computer, that nothing is to be done then, and when it expires, and SHALL end with `ok` and exit 0 when nothing else is wrong

#### Scenario: Setup takes an address in use

- **WHEN** an identity runs setup with another `--machine`, and the store holds a card of another identity with the new address, made after this identity's first setup and less than 2 days ago
- **THEN** setup SHALL exit 1, SHALL have written no file and published no card, and SHALL say from when on the name is free

#### Scenario: Setup takes an address that may be its own old one

- **WHEN** an identity runs setup with another `--machine`, and the store holds a current card of another identity with the new address that is older than this identity's first setup
- **THEN** setup SHALL say it before it writes or publishes anything, and SHALL go on and publish the card

#### Scenario: Setup again with the address it already has

- **WHEN** an identity whose own card already has an address runs setup again with that address, and another computer uses the same address
- **THEN** setup SHALL say it and SHALL succeed

#### Scenario: Refused setup and a store that a killed mailroom left

- **WHEN** setup refuses an address in use, and `store.db-wal` holds content that is not yet in `store.db`
- **THEN** `store.db` and `store.db-wal` SHALL be unchanged

#### Scenario: Store without a record of the first setup

- **WHEN** the store has no `state` table and holds a current card of another identity with this address
- **THEN** `doctor` and setup SHALL say it as the unclear case

#### Scenario: Own card cannot be read

- **WHEN** the row of the own card in the store is damaged, and the identity runs setup to newly take an address in use
- **THEN** setup SHALL refuse as with a readable own card

#### Scenario: No clash

- **WHEN** the store holds only an expired card of another identity with this address, the own card, and cards of the other apps of this machine
- **THEN** `doctor` and setup SHALL say nothing about the address
