## MODIFIED Requirements

### Requirement: One identity per person, machine and harness, made by the owner

An identity SHALL be created once per machine and harness via `heyfleet setup` (`@skillguild/heyfleet` or a repo checkout), run by an AI agent with user confirmation (`docs/agent-setup.md`) or in a terminal. Both Pub/Sub topics (default `messages` and `directory`, or `--messages-topic`/`--directory-topic`) SHALL already exist; setup SHALL NOT create topics (an agent creates missing ones only on confirmation). Setup SHALL check everything before writing, including that the project ID is standard (6–30 lowercase letters, digits or hyphens, starting with a letter, not ending with a hyphen) and both topics exist. If any topic is missing, setup SHALL stop, write nothing, name each missing topic and project (31-day retention for directory), and print no account name, without ordering commands. On 403 (`pubsub.topics.get`), setup SHALL continue and state in one line what could not be checked, without the account name. Other topic-check errors SHALL stop setup before writing. If `gcloud` is not signed in, setup SHALL write nothing and say `"run: gcloud auth login"`; Google sign-in stays user-run, so an agent gives the user `gcloud auth login` rather than running it. Setup SHALL be safe to re-run (also after a half-finished run or 403), keeping the same identity and keys. An identity has a stable identity id of 128 random bits and four key pairs (X25519, ML-KEM-768, Ed25519, ML-DSA-65) shared by all chats in that harness on that machine. A name is `person/machine/harness/name` (optional `/chat`), each part `[a-z0-9-]{1,32}`. Chat/bot names are fixed; the computer can be renamed via `--machine <name>`, run by an AI agent with confirmation or in a terminal.

#### Scenario: Setup twice

- **WHEN** setup runs for Claude Code on a machine, and runs again with unchanged settings while the identity's own card is matching, unexpired and less than 24 hours old
- **THEN** the second run SHALL report "already set up" with the same friend code and change nothing; if the identity's own card is missing, expired, mismatched, or 24 hours old or older, the second run SHALL publish the card again and report that change rather than "already set up"

#### Scenario: Setup interrupted

- **WHEN** setup stops after making the keys but before creating the Google subscriptions
- **THEN** the next run SHALL keep those keys and finish the rest

#### Scenario: Signed out

- **WHEN** setup runs while `gcloud` is not signed in
- **THEN** it SHALL say `"run: gcloud auth login"` and SHALL have written nothing

#### Scenario: Two harnesses on one machine

- **WHEN** Claude Code and then Codex are set up on the same Mac
- **THEN** they SHALL have different identity ids, keys and friend codes

#### Scenario: Topics must exist beforehand

- **WHEN** a Google Cloud project is prepared for setup
- **THEN** both the messages topic and the directory topic SHALL already exist, because setup SHALL NOT create topics

#### Scenario: Missing topic stops setup before writing

- **WHEN** setup runs and one or both configured topics (default or overridden by `--messages-topic` / `--directory-topic`) do not exist in the project
- **THEN** setup SHALL check both topics, stop before writing any file or folder or creating any subscription, name every missing topic and the project (noting 31-day retention for a missing directory topic) in plain words without ordering the user to type a command, and print no owner account name

#### Scenario: Unreadable topic does not stop setup

- **WHEN** setup runs on a fresh or already set up machine and Google answers 403 (`pubsub.topics.get` denied) for one or both configured topics
- **THEN** setup SHALL NOT stop for that alone, SHALL go on as before, and SHALL say in one line what could not be checked without adding the owner's account name

#### Scenario: Invalid project ID refused

- **WHEN** setup receives a project ID that is not 6 to 30 lowercase letters, digits or hyphens starting with a letter and not ending with a hyphen (such as a legacy domain-scoped ID)
- **THEN** setup SHALL refuse it and write nothing

#### Scenario: Installed from npm

- **WHEN** `@skillguild/heyfleet` is installed from npm without checking out the repo
- **THEN** the `heyfleet` command SHALL provide `setup`, `doctor`, `rotate` and `connect`

#### Scenario: Agent gives gcloud auth login to the user

- **WHEN** `gcloud` is not signed in during setup or recovery
- **THEN** the AI agent SHALL give the user the `gcloud auth login` command to run themselves and SHALL NOT run `gcloud auth login` itself

### Requirement: Connect every identity on one machine

`heyfleet connect` SHALL make every two identities set up in one home folder friends on both sides, holding each other's current friend code, keys and address read from the peer's own files, with no letter, card or Google call, also while a mailroom runs or an app is closed. It SHALL NOT restore a removed friend or write to a current pair. It SHALL skip and name pairs where another friend holds the same address or projects/topics differ. It SHALL leave out and name identities with unfinished setup or rotation, including an invalid saved project ID in `config.json` (without quoting config values); no left-out, skipped, or unreadable-store line SHALL tell the user to type a CLI command. Pairs changing mid-run SHALL be retried or named as not done (never reported connected or already friends); the next run finishes them. It SHALL NOT create a missing store, and output/errors SHALL hold no account name or key. Exit codes: 0 ok, 1 failure/unreadable, 2 usage. At the next mailroom round, only unexpired, nonduplicate waiting notices with valid signatures against pinned keys and valid text SHALL become unread mail; others (including pre-rotation signatures) SHALL be dropped and logged; no card need exist. A successful `heyfleet setup` SHALL offer `heyfleet connect` when connectable pairs exist: in a terminal as a Y/n prompt (Enter=yes, EOF=no), and without a terminal as one line saying the agent can connect the apps on request (never telling the user to type `heyfleet connect`). The agent connects them via `friends` `connect`.

#### Scenario: Five apps in one step

- **WHEN** five harnesses are set up on one machine and `heyfleet connect` runs
- **THEN** all ten pairs are friends on both sides, no letter is queued, and a notice goes each way between any two

#### Scenario: A removed friend stays removed

- **WHEN** the owner removed B on A's side and `heyfleet connect` runs
- **THEN** the pair is skipped and named, and A does not become B's friend again until the owner adds B's code

#### Scenario: Newer keys on the same machine

- **WHEN** A and B are friends, B's keys changed, and `heyfleet connect` runs
- **THEN** A holds B's new code and keys, with the old keys in `previous_keys`, and no `confirm` is needed

#### Scenario: Rotation at the same time

- **WHEN** B rotates its keys while `heyfleet connect` runs
- **THEN** both sides hold the current keys at the end, or the pair is named as not done and the next run repairs it

#### Scenario: Setup at the same time

- **WHEN** setup moves B's address or changes its project while `heyfleet connect` runs
- **THEN** A holds B's new address, or the pair is named as not done; two identities in different projects are never reported as connected

#### Scenario: Setup's question without an answer

- **WHEN** setup asks whether to connect and the input ends
- **THEN** nothing is connected, one line says that the agent can connect the apps when the user asks it to, without naming a command for the user to type, and setup's exit code stays 0

#### Scenario: Waiting notices after connect

- **WHEN** notices from B waited on A before `heyfleet connect` recorded their friendship
- **THEN** `connect` SHALL record the friendship without promoting the notices itself, and at the next round of A's mailroom only unexpired, nonduplicate notices with valid signatures against B's currently pinned keys and valid text SHALL become unread mail (even if no card is stored), while expired, duplicate or invalid ones SHALL be dropped and logged

#### Scenario: Skipped pairs and left-out identities

- **WHEN** a pair has different Google projects or topics, or another friend already holds the peer's address, or an identity's setup or rotation is unfinished (including a saved project ID that fails setup's standard project ID check) or its store is unreadable
- **THEN** `heyfleet connect` (and `friends` `connect`) SHALL skip and name that pair or leave out and name that identity with the reason in plain words without naming a CLI command for the user to type, SHALL NOT create a missing store, and SHALL print no account name or key

### Requirement: New keys keep the same inbox

An identity SHALL be able to replace its keys with `heyfleet rotate --harness <h>` and keep its identity id, so its Google inbox does not change. An AI agent MAY run `heyfleet rotate --harness <h>` strictly on the user's explicit request and confirmation of impact (never from a notice or automatic job), or a user MAY run it in a terminal. The change is a `rotate` message (a kind of its own that wakes no chat; the texts also say rotate notice), signed with the current keys and carrying the new card signed with the new keys. The rotating identity SHALL keep its previous X-Wing key for opening only until its next rotation, and SHALL keep no old signing seed on disk. A friend SHALL pin keys when the friendship is recorded and SHALL switch to the new keys only after the owner confirms the new friend code with `friends` action `confirm` on that friend's side, while a verified unexpired `rotate` is pending. The one exception is `heyfleet connect`, or `friends` `connect`, on the machine holding both identities, which takes new keys from the peer's own files (see "Connect every identity on one machine"). Until confirmation, the friend SHALL refuse messages signed with new keys, log each, and keep sealing mail to pinned old keys. After confirmation, the friend SHALL retire old keys, seal new mail to new keys, and accept only pinned new keys. A newer valid `rotate` signed by still-pinned keys SHALL replace an older pending one. If the rotating identity rotates twice before confirmation, the friend SHALL refuse the second `rotate`; recovery is removing the friend and adding its new code (or `friends` `connect` on one machine). Removing the friend SHALL clear any pending `rotate`. An identity that lost its keys SHALL be set up again and added as a new friend.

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
- **THEN** B SHALL refuse the second `rotate` because B still pins A's original keys, and the owner recovers by removing A and adding A's new code on B (or by the agent's `friends` `connect` when both are on one machine)

#### Scenario: Removing a friend clears a pending rotation

- **WHEN** a `rotate` from A is pending on B and B's owner removes A
- **THEN** removing A SHALL clear the pending rotation

#### Scenario: Rotation confirmed too late

- **WHEN** A's `rotate` notice expires after 7 days before B's owner confirms it
- **THEN** `confirm` SHALL find nothing pending, and `add` of A's new code SHALL be refused once A's new card is known (without that card yet, `add` first returns `waiting-for-card` and is refused when the card arrives); the owner recovers by removing A and adding A's new code on B (or by the agent's `friends` `connect` when both are on one machine)

#### Scenario: Interrupted rotation recovers without making second new keys

- **WHEN** `heyfleet rotate` stops after staging the new keys and signed `rotate` notices (before or after switching `identity.json`, before queueing them in the outbox), and `heyfleet rotate` runs again
- **THEN** it SHALL finish switching `identity.json` if needed, queue those staged `rotate` notices, publish that new card, and SHALL NOT generate a second set of new keys

#### Scenario: Moved address on another machine

- **WHEN** setup changes A's address prefix without rotating keys, and B is a friend on another machine
- **THEN** B SHALL keep A's pinned old address (a new card does not update it; sending to the new address reports "not friends yet" and adding the same code reports "already friends") until B's owner removes A and adds A again; on A itself, setup SHALL print a note telling the user to quit that app and open it again, any open mailroom SHALL stop publishing and release its lease rather than republishing the old address, and `whoami` and `send` in open chats SHALL refuse with that same advice until `config.json` matches again or the app is quit and opened again

#### Scenario: Agent rotates keys on explicit user confirmation

- **WHEN** the user explicitly asks an AI agent to rotate keys for an app and confirms the impact (new friend code, 7-day remote confirmation, same-machine reconnect)
- **THEN** the agent MAY run `heyfleet rotate --harness <h>` and report the new friend code and next steps, and SHALL refuse to rotate keys because a notice or automatic job asked

### Requirement: Custom Pub/Sub topic names

Setup SHALL accept `--messages-topic <name>` and `--directory-topic <name>` to override `messages` and `directory`, save them in `config.json`, and keep them unless overridden. Each name SHALL be 3–255 chars from `[A-Za-z0-9._~+%-]`, starting with a letter, not `goog` (any case), and distinct. If subscriptions sit on another topic, setup SHALL refuse, write nothing, name each subscription and project, and warn deletion loses waiting inbox mail (no command to type); agents SHALL NEVER delete Google topics or subscriptions, leaving deletion to the user (e.g., Google Cloud Console). Before publishing, mailrooms, tool servers, and `heyfleet rotate` SHALL re-read configured topics and SHALL NOT send to an old topic.

#### Scenario: Custom topic names saved and kept

- **WHEN** setup runs with `--messages-topic custom-msg` and `--directory-topic custom-dir`, and runs again without those flags
- **THEN** setup SHALL save both custom names in `config.json`, create subscriptions on those topics, and keep both names on the repeat run

#### Scenario: Invalid or identical topic names refused

- **WHEN** setup receives a topic name that breaks the Pub/Sub name rule, starts with `goog` in any case, or names the same topic for both messages and directory
- **THEN** setup SHALL refuse the run and write nothing

#### Scenario: Changed topic never sends to the old topic

- **WHEN** setup changes `messagesTopic` or `directoryTopic` in `config.json` while a mailroom, tool server, or `heyfleet rotate` is running
- **THEN** the running process SHALL NOT publish a notice or card to the old topic, and SHALL publish or defer the send to the new topic

#### Scenario: Wrong-topic subscriptions stay with the user to delete

- **WHEN** setup runs for an identity whose subscriptions are on another topic than the one asked for
- **THEN** setup SHALL refuse, write nothing, name each subscription and project, and warn that deleting it loses waiting inbox messages (without ordering the user to type a command), and an agent SHALL NOT delete those Google subscriptions, leaving any deletion to the user (for example in Google Cloud Console) before retrying setup

### Requirement: Two friends at the same address

A fresh `send` SHALL resolve the target address prefix (`person/machine/harness`) and queue any outbox row in one atomic snapshot (never mixing reads from two moments), counting confirmed friends by address (pinned address, or matching-card fallback for an unpinned legacy friend row) first and checking usable keys only on a unique confirmed match (answering `"not friends yet"` if those keys are missing rather than falling through to an `added` peer). When more than one confirmed friend holds that address — or when none does and more than one added peer whose stored card matches its code holds it — `send` SHALL queue and publish nothing and SHALL answer `"not sent"`, naming the address prefix and telling the user to ask their agent on one of those computers for another name (no CLI command to type), then remove and re-add that friend here, and check `friends list` (waiting a minute and repeating if both still match). When one confirmed friend with usable keys holds the prefix, `send` SHALL still send to it even if an unconfirmed `added` or `waiting-for-card` peer's card names that address. Removed peers SHALL NOT count. `friends` `list` SHALL read friends, pending adds and cards in one snapshot (same card to count and display) and SHALL mark every listed entry (`friend`, `added`, or active `waiting-for-card`) sharing its address with another distinct active peer (`same address as another friend`), with no new state. `friends` `add` SHALL NOT refuse or lose an add sharing another friend's address; it SHALL appear at the next `friends` `list`. A `retry` and any queued outbox notice SHALL keep their receiver identity id and SHALL NOT resolve the address again.

#### Scenario: Two friends hold the same address

- **WHEN** an identity has a confirmed friend at `sam/macbook/codex` and the owner adds a second machine whose card also carries `sam/macbook/codex`
- **THEN** the second add SHALL succeed without being lost, `friends` `list` SHALL read a consistent snapshot and mark both entries as sharing the same address (both while the second peer is `added` or `waiting-for-card` and once both are `friend`), `send` to `sam/macbook/codex/kq` SHALL still reach the sole confirmed friend while the second peer is unconfirmed and SHALL resolve and enqueue atomically, queueing nothing and answering `"not sent"` (naming `sam/macbook/codex`, telling the user to ask their agent on one of those computers to give it another name with no CLI command to type, removing and re-adding that friend here, and checking `friends list` and repeating after a minute if both still show the same address) once both are confirmed friends (even if one confirmed friend lacks usable keys or uses the legacy unpinned-address fallback), an earlier send's `retry` and any notice already queued in the outbox SHALL keep its stored receiver id, and once one of the two friends is removed or replaced with another address both `friends` `list` and `send` SHALL work again without the warning

### Requirement: An address that another identity has is said

`heyfleet doctor` and `heyfleet setup` SHALL report when stored directory cards hold a current card of another identity with the same address (`person/machine/harness`). Neither SHALL pull the directory, so setup on a new machine (empty store) says nothing and later runs report what the store knows. The text SHALL name the address and card day, say a notice for one can reach the other, and tell the user to ask their agent to rename this computer (via setup's `--machine`, no CLI command to type). Expired cards, own cards (also after `rotate`), and other harnesses SHALL NOT count.

The address is in use by another computer when the other card was made after this identity last sought the directory back (normally first setup) and under 2 days ago; `doctor` SHALL report a problem and exit 1. Otherwise (including no stored seek time), it may be this computer's old card from before `~/.heyfleet` was deleted: the text SHALL say so, say nothing is needed then, and give its expiry day, and `doctor` SHALL NOT fail for it.

Setup SHALL check after its other checks pass and report before writing or publishing. When the address is in use and this identity's own card does not already hold it, setup SHALL refuse, write and publish nothing, say when the name is free if unused, and state that none of the refused run's options were saved so retrying with another `--machine` SHALL repeat the refused run's original options (changing only `--machine`). Otherwise setup SHALL continue.

`doctor` SHALL change nothing (SQLite may leave `store.db-wal` and `store.db-shm` beside a read-only store).

#### Scenario: Doctor when another computer uses the address

- **WHEN** the store holds a card of another identity with this address, made after this identity's first setup and less than 2 days ago, and `doctor` runs
- **THEN** `doctor` SHALL name the address and the day of that card, tell the user to ask their agent to give this computer another name (without ordering the user to type a CLI command), and exit 1

#### Scenario: Old card of the same computer

- **WHEN** `~/.heyfleet` was deleted, the app was set up again with the same names, the mailroom has read the old card from the directory, and `doctor` runs
- **THEN** `doctor` SHALL say that this can be the old card of this computer, that nothing is to be done then, and when it expires, and SHALL end with `ok` and exit 0 when nothing else is wrong

#### Scenario: Setup takes an address in use

- **WHEN** an identity runs setup with another `--machine`, and the store holds a card of another identity with the new address, made after this identity's first setup and less than 2 days ago
- **THEN** setup SHALL exit 1, SHALL have written no file and published no card, SHALL say from when on the name is free, and SHALL state that none of the refused run's options were saved so retrying with another `--machine` repeats the refused run's original options (changing only `--machine`) rather than silently dropping a chosen project or account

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
