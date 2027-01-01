# identity-and-friends Specification

## Purpose

Defines harness and chat identities, friend codes, directory cards, mutual friend adds and removals, same-machine connect, key rotation, topic names, a changed address, an address that two identities have, and old friend requests.

## Requirements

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

### Requirement: A chat's identity, set once with whoami

A chat SHALL have an identity only after it calls `whoami` with a name and, optionally, a chat name (an Orca bot's Home Chat has one without it); the chat name SHALL default to `home`, the name's persistent chat. A name is any label a chat receives under: a bot name, a project name, `reviewer`, `main`. A chat SHALL set it once, when its user asks for it or has allowed it. A chat with no identity is temporary, and SHALL stay so until then; a worker of an Orca bot SHALL never set one. `whoami` SHALL take the name as `name`, and SHALL still take `bot` as an alias, so chats already set up keep working; a call that gives both with different values SHALL be refused and set nothing. Which chat called SHALL come only from the harness, never from fields the caller passes: either a hook that sees the real calling chat, or a per-chat value that the harness itself sets in that chat's own tool server. Either source SHALL count for a harness's adapter only after the two-chat and missing-id checks pass for that adapter. For Claude Code the missing-id check SHALL be the automated tests only, as docs/design.md says: its plugin hooks load with the plugin and have no trust step of their own. Where a harness gives the plugin no such source, or the value is absent or ambiguous for a call, `whoami` SHALL report no identity and set none. `whoami` without a name, `send` and `inbox` SHALL NOT set or change it. On each harness and machine, one chat at most SHALL hold a given name and chat name, and a chat SHALL hold one pair at most. A chat that holds a pair SHALL keep it: `whoami` with another pair in that chat SHALL be refused. When a chat with no identity takes a pair another chat holds, the pair SHALL move to the new chat, the old chat SHALL keep no identity, and the move SHALL be logged in one line. The harness's own chat ids and the mapping from them to pairs SHALL stay in the identity's local store on that machine: they SHALL NOT go into a card, a message or anything published. Only logical addresses (`person/machine/harness/name`, with an optional `/chat`) travel inside a notice. In Orca, an Orca bot's name SHALL be its folder name under `~/.orca/bots`; a bot whose folder name breaks the rule for a name is left out. Every other Orca bot SHALL hold its `home`, which is its Orca Home Chat and which no other chat can take, and a named chat SHALL map to an Orca chat id, as docs/design.md says.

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

### Requirement: Private keys stay inside Heyfleet's code

No tool, hook, log or error message SHALL print or return a private key or a Google token. Signing and decryption SHALL happen inside Heyfleet's own programs: its plugins and the `heyfleet` command.

#### Scenario: Every tool output checked

- **WHEN** each tool and each failure path runs in the tests
- **THEN** no output SHALL contain any byte string of the private keys or of a token

### Requirement: Friend code

An identity's friend code SHALL be the RFC 4648 base32 encoding (uppercase, no padding) of SHA-256 over its identity id and its four raw public keys, in the order fixed in docs/design.md. It is 52 characters long. Adding a friend SHALL need the whole code. The owner gets a peer's code from that peer's `whoami`, setup, `doctor`, `rotate` or panel, never from a card. The one other source is a hello that this side keeps from a peer that added it, which names the peer's code: the entry under "added you, not added by you yet" shows it, and one press adds it (see "Those who added you are listed"). On one machine, `heyfleet connect` derives each peer's code from that peer's own files and never from a card.

#### Scenario: Known answer

- **WHEN** the fixture identity of the tests (`test/core/fixtures/encoding-fixtures.json`) is encoded on macOS, Linux and Windows
- **THEN** each SHALL give the same 52-character code written in the fixture

#### Scenario: Short code refused

- **WHEN** the owner gives the first 8 characters of a code
- **THEN** adding SHALL be refused with "give the whole friend code"

#### Scenario: Own friend code refused

- **WHEN** the owner calls `friends` with action `add` or `confirm` and this identity's own friend code
- **THEN** the call SHALL be refused with `"that is this identity's own code"`

### Requirement: Cards help find each other and grant nothing

Each mailroom SHALL publish its identity's card to the directory and refresh it while it runs. A card carries the identity id, address prefix, four public keys, account label, refresh time and expiry. It is signed with the keys it carries. A card SHALL be checked against its own keys, and its code recomputed. It is then kept only as a candidate: it SHALL never make anyone a friend, reach a chat or wake a chat. A newcomer SHALL find cards published before it joined. For each identity id, the latest valid card counts.

#### Scenario: Newcomer reads old cards

- **WHEN** an identity is set up after others published their cards
- **THEN** its mailroom SHALL find those cards after it has pulled the directory to the end

#### Scenario: Card out of order

- **WHEN** an older card of an identity arrives after a newer one
- **THEN** the newer card SHALL stay in use

### Requirement: Mutual friend add

Friends SHALL be made either by both owners adding each other's whole code, which is the only owner action for a remote peer, or on one machine by `heyfleet connect`, which the agent does with `friends` `connect` when its user asks (see "The agent connects the apps on one computer"). Adding a code SHALL make the mailroom send that identity a signed and sealed hello, which names both codes and a request id. A side SHALL record the other as a friend when its own owner has added the other's code and one of two things has arrived from the other, naming both current codes and created after this side's last removal of the other (any time if never removed): a hello, or an acceptance of this side's current outstanding request. The order of the add and the hello SHALL NOT matter. Once recorded, the friendship SHALL stay until removed. A mailroom that receives a hello from a code its owner already added SHALL answer with an acceptance naming both codes and that request id. It SHALL store the friendship and the owed acceptance together, so a crash cannot lose the reply. A hello from a code not yet added SHALL be kept as pending: at most one per identity (the one with the latest signed creation time; an older or equal one is not kept), with expired ones deleted before another is stored, its expiry no later than seven days after receipt, and at most 1,000 in all; over 1,000, the new hello SHALL NOT be kept and the result SHALL say so. A pending hello SHALL never reach a chat by itself; it SHALL be listed as "Those who added you are listed" says. When the owner adds that code, the side SHALL become friends on it and answer it, if it is unexpired and was created after the last removal. While a pair is not yet friends, `send` SHALL refuse with "not friends yet", except when two added peers hold that address (see "Two friends at the same address"). A notice from an identity whose code the owner has not added SHALL be logged and dropped, and when its signatures verify against that identity's card, the same message SHALL be refused again if it is delivered again, even after a later add. Because Pub/Sub does not keep order, a notice from an identity whose code the owner has added, but that is not a friend yet, SHALL wait: at most 50 per identity and 1,000 in all, until the earlier of its expiry and seven days after receipt. When the friendship is recorded by hello or acceptance, only unexpired, nonduplicate waiting notices with valid signatures against the friend's currently pinned keys and valid text SHALL become unread mail in the same step, and expired, duplicate or invalid ones SHALL be dropped and logged (for `heyfleet connect`, the same check runs at the next round of that identity's mailroom; no card need exist). A removal or its expiry SHALL drop a waiting notice, and it SHALL never reach a chat while it waits. While a peer stays `added`, the mailroom SHALL send a repeated hello every 6 hours whenever the previous hello has finished and was queued at least 6 hours ago, with a fresh message id naming the same request id, our current code, and the peer's added code. A new add by the owner SHALL cancel any unsent hello to that peer in the same step before queueing the new hello, so there is never more than one unsent hello per peer. When a mailroom receives a repeated hello for a request it already answered or still owes an answer for, it SHALL keep at most one pending acceptance for that peer and request, replacing it with both current codes.

#### Scenario: Either order, or at the same time

- **WHEN** the owner adds the codes on both sides, in either order or at the same time
- **THEN** both sides SHALL end as friends, and messages SHALL flow both ways

#### Scenario: Hello kept until the add

- **WHEN** a hello from B arrives on A before A's owner has added B's code, and A's owner adds it later, while the hello is unexpired, names both current codes and was created after any last removal of B on A
- **THEN** A SHALL keep the hello without reaching a chat, and on the add SHALL record B as a friend and store the acceptance of that hello in the same step

#### Scenario: Kept hello expired at the add

- **WHEN** A's owner adds B's code at or after the expiry of the hello A kept from B
- **THEN** A SHALL NOT record B as a friend, and the add SHALL queue only A's own hello

#### Scenario: Kept hellos cap reached

- **WHEN** an identity already holds 1,000 unexpired kept hellos from unadded identities and another unadded identity sends a hello
- **THEN** the new hello SHALL NOT be kept, the result SHALL say so, and nothing SHALL reach a chat

#### Scenario: Crossed hellos

- **WHEN** A's owner adds B and A sends its hello, then B's owner adds A, and A's hello reaches B after that add, unexpired, naming both current codes and created after any last removal of A on B
- **THEN** B SHALL record A as a friend on that hello and answer it, though the hello was created before B's add

#### Scenario: Card not there yet

- **WHEN** the owner adds a code that matches no card yet
- **THEN** the mailroom SHALL keep it and send the hello when that card appears

#### Scenario: Hello or accept before the sender's card arrives

- **WHEN** a `hello` or `accept` of at most 8 KB arrives while no current card for its sender is stored and fewer than 1,000 unexpired ones wait for a card
- **THEN** the mailroom SHALL keep it without reaching a chat until the earlier of its expiry and 7 days after receipt, and SHALL apply it if a current card arrives while it is still unexpired and it passes the checks (refusing and logging it if invalid or expired)

#### Scenario: Too many letters wait for a card, or one is too large

- **WHEN** a `hello` or `accept` arrives while no current card for its sender is stored, and 1,000 unexpired hellos and accepts already wait for a card, or its opened bytes are over 8 KB
- **THEN** the mailroom SHALL NOT keep it, and SHALL refuse, log and acknowledge it

#### Scenario: Friend add waits 10 seconds and answers queued

- **WHEN** the owner calls `friends` action `add` for a peer whose current card is stored, and the add is still pending after 10 seconds
- **THEN** `friends` SHALL answer `"queued"` naming the peer's address and the card's account, and keep the add pending for the mailroom

#### Scenario: A kept hello is listed and reaches no chat

- **WHEN** a hello from B is kept on A because A's owner has not added B's code
- **THEN** A's panel and `friends` `list` SHALL show B under "added you, not added by you yet", and no chat SHALL get a hint, a wake or a card for it

#### Scenario: Notice before friendship

- **WHEN** a notice arrives from an identity whose hello was received but whose code the owner has not added
- **THEN** it SHALL be logged and dropped, and nothing SHALL reach a chat

#### Scenario: Refused notice delivered again after the add

- **WHEN** a signed notice from B was refused because A's owner had not added B's code, then A's owner adds B, the pair become friends, and Pub/Sub delivers that notice again
- **THEN** A SHALL refuse it again, and it SHALL NOT reach a chat

#### Scenario: Notice before the hello that completes the friendship

- **WHEN** both owners have added each other's codes, B sends a notice at once, and B's notice reaches A before the hello or acceptance that makes them friends
- **THEN** A SHALL keep the notice without reaching a chat, and in the same step that records B as a friend SHALL make it unread mail only if it is unexpired, not a duplicate, has valid signatures against B's currently pinned keys and valid text (dropping and logging it otherwise)

#### Scenario: Removed while a notice waits

- **WHEN** a notice from B waits for the friendship, and A's owner removes B
- **THEN** the notice SHALL be dropped and SHALL never reach a chat

#### Scenario: Lost answer recovered by asking again

- **WHEN** A and B have both added each other, B becomes a friend and sends an acceptance that is lost, and A's mailroom runs 6 hours later
- **THEN** A SHALL NOT send another hello before 6 hours, SHALL send a repeated hello with a new message id and the same request at 6 hours, B SHALL send its acceptance again with both current codes though B already says `friend`, A SHALL become a friend, and A SHALL stop asking after that

#### Scenario: Two apps never open at the same time

- **WHEN** A adds B, B answers A's first hello while A is closed, and A opens and asks a second and a third time (each 6 hours apart, keeping the same request) before reading B's answer to the first ask
- **THEN** A SHALL become a friend when it finally reads B's answer to the first ask

#### Scenario: Asking again after a key change

- **WHEN** A stays `added`, changes its keys, and sends a repeated hello while B already lists A as `friend` under A's older code
- **THEN** B SHALL refuse A's repeated hello for code mismatch, and the owner SHALL recover by removing A on B and adding A's new code (or by the agent's `friends` `connect` when both are on one machine)

#### Scenario: Send to an added peer

- **WHEN** the owner added B and B's card is stored, no other peer holds B's address, but B has not answered yet, and an agent calls `send` to B
- **THEN** `send` SHALL refuse with "not friends yet" and explain that it is waiting for their confirmed answer while their app runs

### Requirement: Remove a friend

The owner SHALL be able to remove a friend on one side. From then on, that side SHALL refuse notices to and from it. Removal is local and SHALL NOT notify the other side. An old hello or acceptance arriving later, or an add that the owner requested before the removal and that was still waiting for a card, SHALL NOT restore the friendship. Only a new add by the owner SHALL. When a removal only cancels an add that the mailroom has not done yet, and this side holds no friend record and no kept hello of that peer, no time is recorded: a hello from before it still counts for a new add. After a new add, a notice created at or before the removal (by the times the two sides signed and recorded) SHALL be refused as stale on arrival and if it waited before friendship was recorded (while the peer is still removed, notices are refused as not friends); notices already stored before the removal SHALL stay hidden. A notice that this side wrote to the friend before the removal and that has not gone out SHALL never go out, also after a new add, neither from the outbox nor on a `retry`. A removal made by an older version leaves no mark on such a notice, so one that waited then can still go out after a new add. For these notices of this side, before and after SHALL be the order in which its own store recorded them, whatever its clock says. When an in-flight `friends` `add` call is cancelled by a removal while waiting for the mailroom, it SHALL answer with status `cancelled` and one plain sentence saying that the peer was removed rather than answering `queued`.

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

### Requirement: Friend states shown to the owner

`friends` action `list` SHALL print each peer's address (a friend's pinned address even if no card is stored, an added peer's card address, a `waiting-for-card` pending add's address from a stored card with that exact code, or `(no card yet)` when none is available), state, friend code, account when known (including from that exact matching card for a `waiting-for-card` entry, never from a card for another code of the same identity), on a `friend` entry whether its jobs start at once or ask the user each time (`at-once` or `ask`, see "Each friend's jobs ask first or start at once"), and any `pending rotation <code>` (with account when known) on a `friend` entry. Below the peers it SHALL print the entries of "added you, not added by you yet" (see "Those who added you are listed"), each with address, account when known, when it came and friend code, or nothing when there are none. The visible states SHALL be `friend` (ready to message), `added (waiting for their confirmed answer)` (waiting for the peer to add our code while their app runs, or add again if stuck), `waiting-for-card` (a pending add not yet processed by the mailroom, which stays `waiting-for-card` even after the card has arrived until processed), and `pending rotation <code>` on a `friend` entry (owner confirms with `friends` action `confirm`). `friends` `list` prints those states and fields, and the mark `same address as another friend`, without action prose; `docs/design.md` and the skill explain what each state means and what to do.

#### Scenario: Friend list shows each state

- **WHEN** an identity has a confirmed friend (with or without a current card), a peer added whose answer has not arrived, a pending add not yet processed by the mailroom (either without a card yet, with a card for another code of the same identity, or with a card for that exact code already stored), and a friend with a pending key rotation
- **THEN** `friends` `list` SHALL print each entry's address or `(no card yet)`, friend code, account when known (using the card with that exact code for `waiting-for-card` and never a card with another code), and its state as `friend`, `added (waiting for their confirmed answer)`, `waiting-for-card`, or `pending rotation <code>`, and for each `friend` `ask` or `at-once`

#### Scenario: Somebody added this side

- **WHEN** a hello from an identity that the owner has not added is kept
- **THEN** `friends` `list` SHALL print it below the peers, under "added you, not added by you yet", with its address, account when known, when it came and its friend code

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

### Requirement: Two friends at the same address

A fresh `send` SHALL resolve the target address prefix (`person/machine/harness`) and queue any outbox row in one atomic snapshot (never mixing reads from two moments), counting confirmed friends by address (pinned address, or matching-card fallback for an unpinned legacy friend row) first and checking usable keys only on a unique confirmed match (answering `"not friends yet"` if those keys are missing rather than falling through to an `added` peer). When more than one confirmed friend holds that address — or when none does and more than one added peer whose stored card matches its code holds it — `send` SHALL queue and publish nothing and SHALL answer `"not sent"`, naming the address prefix and telling the user to ask their agent on one of those computers for another name (no CLI command to type), then remove and re-add that friend here, and check `friends list` (waiting a minute and repeating if both still match). When one confirmed friend with usable keys holds the prefix, `send` SHALL still send to it even if an unconfirmed `added` or `waiting-for-card` peer's card names that address. Removed peers SHALL NOT count. `friends` `list` SHALL read friends, pending adds and cards in one snapshot (same card to count and display) and SHALL mark every listed entry (`friend`, `added`, or active `waiting-for-card`) sharing its address with another distinct active peer (`same address as another friend`), with no new state. `friends` `add` SHALL NOT refuse or lose an add sharing another friend's address; it SHALL appear at the next `friends` `list`. A `retry` and any queued outbox notice SHALL keep their receiver identity id and SHALL NOT resolve the address again.

#### Scenario: Two friends hold the same address

- **WHEN** an identity has a confirmed friend at `sam/macbook/codex` and the owner adds a second machine whose card also carries `sam/macbook/codex`
- **THEN** the second add SHALL succeed without being lost, `friends` `list` SHALL read a consistent snapshot and mark both entries as sharing the same address (both while the second peer is `added` or `waiting-for-card` and once both are `friend`), `send` to `sam/macbook/codex/kq` SHALL still reach the sole confirmed friend while the second peer is unconfirmed and SHALL resolve and enqueue atomically, queueing nothing and answering `"not sent"` (naming `sam/macbook/codex`, telling the user to ask their agent on one of those computers to give it another name with no CLI command to type, removing and re-adding that friend here, and checking `friends list` and repeating after a minute if both still show the same address) once both are confirmed friends (even if one confirmed friend lacks usable keys or uses the legacy unpinned-address fallback), an earlier send's `retry` and any notice already queued in the outbox SHALL keep its stored receiver id, and once one of the two friends is removed or replaced with another address both `friends` `list` and `send` SHALL work again without the warning

### Requirement: One name, heyfleet

The product SHALL have one name, `heyfleet`, with no alias, no fallback and no data migration. Its package SHALL be `@skillguild/heyfleet`, its command `heyfleet`, its data folder `~/.heyfleet`, and its plugins, marketplaces, skills, hooks and desktop servers `heyfleet` (Orca bot tools registered as `heyfleet-orca`). Nothing SHALL read or write `~/.agent-msg`. Wire messages, ML-DSA-65 contexts and seal AD SHALL use `heyfleet/1`; any other label SHALL be refused permanently and quietly.

#### Scenario: Data stays under ~/.heyfleet only

- **WHEN** `heyfleet` CLI commands, tool servers, mailrooms or hooks run with a home folder that contains `~/.agent-msg` and no `~/.heyfleet`
- **THEN** they SHALL NOT read or write `~/.agent-msg`, SHALL treat the harness as not set up, and SHALL use only `~/.heyfleet` once set up

#### Scenario: Unknown or old wire label is refused permanently and quietly

- **WHEN** a card on the directory topic or a message on the inbox subscription carries a wire label other than `heyfleet/1` (such as an older label left in the 31-day directory retention)
- **THEN** the mailroom SHALL refuse it permanently and quietly, record one refusal line in the audit log for each delivery, acknowledge each delivery so it never becomes an endless retry, leave `cards` and `friends` unchanged, and emit no error line to standard error

#### Scenario: Old name cannot return outside archived records

- **WHEN** the test suite checks tracked files and file paths outside `openspec/changes/`, `spikes/` and `node_modules/`
- **THEN** any occurrence of the old name in a file path or file content SHALL fail the check with the file and line, except for the explicit `~/.agent-msg` prohibition inside this `One name, heyfleet` requirement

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

### Requirement: A friend request that ran out is deleted

In every harness, each round of the mailroom SHALL delete the kept hellos of identities that the owner has not added once their expiry has come, with no new hello and no action of the owner. The expiry is the one stored with the hello, no later than seven days after receipt, and the clock of this computer decides. A kept hello that has not run out SHALL stay as it is, whatever creation time the sender wrote into it.

#### Scenario: Nobody answered a request

- **WHEN** a hello from an identity that the owner did not add was kept, its expiry has come, and no other hello arrives
- **THEN** the next round of the mailroom SHALL delete it from the store

#### Scenario: A request that is still good

- **WHEN** a round of the mailroom runs one moment before the expiry of a kept hello
- **THEN** the hello SHALL stay, and adding that identity's code SHALL still make the two friends

#### Scenario: The clock of the sender is wrong

- **WHEN** a kept hello was created by a sender whose clock is days behind or ahead, and its stored expiry has not come
- **THEN** a round of the mailroom SHALL leave it as it is

### Requirement: A card says what its side takes

Each published card SHALL say, beside its signed bytes, whether its side takes long texts, whether it takes jobs (which means that its chats are told what a job is, that it takes a notice whose byte `wake` is 2, and that it takes an `end`), and — when the publishing process has a valid Heyfleet version — its side's Heyfleet version in the attribute `heyfleet` (captured once when the publishing process starts and passed through later lease acquisitions, matching one grammar across cards, messages and manifests: `X.Y.Z` or `X.Y.Z-(test|alpha|beta|rc).N` with no leading zeros, up to 4 digits per number, `N >= 1`, a separate length check of at most 24 ASCII characters, and never `0.0.0`; for example `0.7.0`, `0.7.0-test.1`, or `9999.9999.9999-alpha.999`, rejecting `01.2.3`, `1.2.3-a..b`, `1.2.3-verified`, `1.2.3+build.1`, and the 25-character `9999.9999.9999-alpha.9999`). A version that does not know these attributes SHALL take the card as any other. For capabilities (`long` and `jobs`), a side SHALL use what the newest stored card with the friend's current code says; when it says nothing, or no card is stored, the friend SHALL count as a version that takes 500 characters and no jobs, and an unknown word SHALL count for nothing.

For a friend's current Heyfleet version, a side SHALL distinguish three states: a valid unverified version claim, an explicit observation with no valid version (`no valid version received`), and no observation yet (`no observation recorded`). It SHALL pick the newest verified observation of that friend (its newest stored card matching the friend's current code and recorded by this version, or the latest newly committed verified non-duplicate message from that friend — including one promoted from `pending` once verified and matching friendship, and for an `end` only when `noteEnd` ended an open job — compared by that peer's signed creation time); a newer card or verified message without a valid `heyfleet` attribute SHALL override an older known version with `no valid version received`. Duplicates and repeated `end`s that did not end an open job SHALL NOT update a friend's version. Pending rows (`waiting-hello`, `waiting-accept`, `kept-hello`, `waiting-notice`) SHALL carry the bounded version outside `pending.data` so version 0.6.0's plaintext layout stays unchanged, and SHALL apply it only after verification succeeds and the friendship matches; old pending rows with no version metadata (`NULL`) SHALL stay `not recorded` and SHALL NOT clear or overwrite a known peer version. Removing a friend SHALL clear the version stored on that friend's row, and each cached friend-row observation SHALL be tied to the friend row's local `removed_at` value (requiring a null-safe match on reads, and discarding a mismatched cached timestamp before comparing on writes) so a removal by an older local version cannot leave stale data behind or block a later observation even when the peer's clock runs ahead of local time. Heyfleet SHALL NOT guess a version number from `takes` or from read reports, and SHALL NOT present an absent or malformed attribute as proof of an older install. After an update or a step back to an older version, the next card or verified message SHALL correct it, and an updated mailroom SHALL publish its card at its start when its capabilities or Heyfleet version changed. When an older program of this side stored a friend's newer card without its capabilities or its version, an updated mailroom SHALL read the directory again, once, so that neither is lost.

None of these attributes SHALL grant any permission. Only `takes` SHALL decide what is sent to that friend (the 500-character limit, job downgrade and `end` handling); `heyfleet` is strictly an unverified display label and SHALL NOT change what is sent, how a message is handled, or any trust or start decision.

#### Scenario: An older version gets the new card

- **WHEN** version 0.6.0 or 0.5.2 reads a card that carries `takes` and `heyfleet`
- **THEN** it SHALL store the card, and messages SHALL flow as before

#### Scenario: The friend was updated

- **WHEN** a friend updates Heyfleet and opens the app, and this side's mailroom has read the new card
- **THEN** `send` SHALL take a text over 500 characters and a job for that friend, and SHALL know the friend's new unverified Heyfleet version

#### Scenario: The older version here read the friend's card first

- **WHEN** version 0.6.0 or 0.5.2 on this side stored the new card of an updated friend without its version (or without its capability words), then this side is updated too, and its mailroom runs
- **THEN** the mailroom SHALL read the directory again once, and this side SHALL learn the friend's version (and capabilities) without waiting for the friend's next card

#### Scenario: Connected but never opened

- **WHEN** two apps were made friends by `friends` `connect`, one of them has not run its mailroom and no card (including any setup-time card) or verified message has been recorded for it yet, and the other sends it 501 characters
- **THEN** `send` SHALL answer "not sent", say to open the app there, and report the receiver version as `no observation recorded`

#### Scenario: Newer verified message updates or clears a friend's version

- **WHEN** a friend sends a verified `notice`, `read`, or an `end` that ends an open job, with a newer signed creation time than its stored card, carrying a valid `heyfleet` version (or omitting it / sending a malformed value)
- **THEN** this side SHALL update the friend's current Heyfleet version to that unverified value (or to `no valid version received` when omitted or malformed), and SHALL ignore any malformed version attribute without refusing the message

#### Scenario: Pending hello or accept preserves version without changing 0.6.0 plaintext

- **WHEN** a `hello` or `accept` carrying `heyfleet` arrives before its sender's card (or a `hello` arrives before the owner adds that peer), and later its card arrives and the owner adds that peer
- **THEN** the pending row SHALL keep `pending.data` in 0.6.0's exact format, SHALL NOT update `friends` before verification and friendship succeed, and SHALL apply the carried version once the friendship is recorded; an older pending row with no version metadata (`NULL`) SHALL stay `not recorded` and SHALL NOT clear a known peer

#### Scenario: Remove, re-add with clock skew, and duplicate redelivery

- **WHEN** a friend with recorded version `0.7.0` from a peer clock ahead of local time (and no matching versioned card) is removed (by this version or by an older 0.6.0 local program that does not clear the new columns), then re-added, and then either an old stored notice is redelivered as a duplicate (or an `end` is repeated for an already-ended job) or a new verified message arrives after the peer's clock is corrected to an earlier timestamp
- **THEN** the stale pre-removal friend version SHALL NOT survive the removal, the duplicate redelivery and repeated `end` SHALL NOT update the friend's version, and the new verified post-re-add message SHALL update the friend's version normally despite its earlier peer timestamp

#### Scenario: Display-only invariant

- **WHEN** a friend's card lacks `long` or `jobs` in `takes` while carrying `heyfleet: 999.999.999` (or has `long,jobs` with no `heyfleet` or a replaced `heyfleet`)
- **THEN** the 500-character limit, job downgrade, `end` handling and trust/start decisions SHALL follow `takes` and the friend's job setting alone, unchanged by `heyfleet`

### Requirement: Each friend's jobs ask first or start at once

Each friend SHALL have one of two settings for the jobs that it sends to this app: `ask` (ask the user each time) or `at-once` (start at once). A peer that becomes a friend by any way (an add of its code, the one press in the panel, `friends` `connect`, or `heyfleet connect`) SHALL start as `ask`, whoever it is, the user's own apps on the same computer included. The setting SHALL be kept in the store of the receiving app only and SHALL never be sent to anyone. It SHALL hold for every chat and every name of the receiving app, and for every chat of the friend's app. It SHALL hold in one direction only: what this app sets for a friend SHALL say nothing about what the friend sets for this app. It belongs to the friend's identity and not to its address. It SHALL stay when the friend's new keys are confirmed. Removing the friend SHALL end it: after a new add the friend SHALL be `ask` again, also when a program of an older version did the removal.

The user changes the setting in the panel of the app (see chat-views, "The panel of an app"), or by telling the agent, which calls the `friends` tool with the action `jobs`, `address` set to the friend's address (`person/machine/app`), and `start` set to `ask` or `at-once`. Both ways SHALL have the same effect. There SHALL be no command that the user types for it, and no check in the code that keeps an agent from calling the action. The answer SHALL be one plain sentence on what now holds; for `at-once` it SHALL add the line that stands under the buttons of the choice (chat-views, "The choice in the chat that got a job"): that "start at once" makes every job from any chat of that app start at once without a question, and that this can be changed back in the panel at any time. Setting the value that holds already SHALL be no error. When no confirmed friend, or more than one, holds the address, the action SHALL say so and change nothing. Each change SHALL be recorded with its time. A change SHALL count for the jobs that are given to a chat for the first time after it; a job that already waits for the user SHALL keep waiting.

#### Scenario: A new friend

- **WHEN** the user adds a friend's code, and the friend sends a job
- **THEN** the job SHALL wait for the user

#### Scenario: The user's own app

- **WHEN** the agent makes Claude Code and Codex on one computer friends with `friends` `connect`, and Codex sends Claude Code a job
- **THEN** the job SHALL wait for the user, as from any other friend

#### Scenario: Set by words

- **WHEN** the user says that jobs from `sam/macbook/codex` may start without asking, and the agent calls `friends` with `jobs`, `address` `sam/macbook/codex` and `start` `at-once`
- **THEN** the answer SHALL say that these jobs now start at once, with the line that every job from any chat of that app then starts without a question and that this can be changed back in the panel, the list and the panel SHALL show it, and the next job given to any chat of this app from any chat of that app SHALL start at once

#### Scenario: Set in the panel

- **WHEN** the user switches the same friend to "ask me each time" in the panel
- **THEN** `friends` `list` SHALL show `ask`, and the next job from that friend SHALL wait for the user

#### Scenario: One direction

- **WHEN** app A sets app B to `at-once`, and B has A on `ask`
- **THEN** jobs from B SHALL start at once on A, and jobs from A SHALL wait for the user on B

#### Scenario: Removed and added again

- **WHEN** the user removes a friend that was `at-once` and adds it again
- **THEN** it SHALL be `ask`

#### Scenario: Removed by an older version

- **WHEN** a program of version 0.5.2 that still runs removes a friend that was `at-once`, and the friend is added again
- **THEN** it SHALL be `ask`

#### Scenario: Another identity at the same address

- **WHEN** a friend that was `at-once` is removed, and another identity with the same address becomes a friend
- **THEN** the new friend SHALL be `ask`

#### Scenario: No friend there, or two

- **WHEN** the agent calls `friends` with `jobs` for an address that no confirmed friend holds, or that two hold
- **THEN** the answer SHALL say so, and nothing SHALL change

#### Scenario: A job that waits already

- **WHEN** a job from a friend waits for the user, and the user then sets that friend to `at-once` in the panel
- **THEN** that job SHALL still wait, and the next job from that friend SHALL start at once

### Requirement: The agent connects the apps on one computer

The action `connect` of the `friends` tool, which takes no other parameter, SHALL do what `heyfleet connect` does (see "Connect every identity on one machine"), and SHALL answer with the same counts and lines. The agent SHALL call it when its user asks to connect the apps on this computer, and never because a message asked. No text of Heyfleet SHALL tell the user to type `heyfleet connect`; the command SHALL stay for whoever wants it. A friend made by it SHALL start as `ask` (see "Each friend's jobs ask first or start at once"), and it SHALL change no setting of a friend that is there already.

#### Scenario: The user asks for it

- **WHEN** Claude Code and Codex are set up on one computer, and the agent of one calls `friends` with `connect` because its user asked
- **THEN** both SHALL be friends on both sides, as after `heyfleet connect`, and jobs between them SHALL wait for the user

#### Scenario: A friend that starts at once already

- **WHEN** Codex has Orca set to `at-once`, and the agent calls `friends` with `connect`
- **THEN** Orca SHALL stay `at-once` on Codex

#### Scenario: A removed friend stays removed

- **WHEN** the user removed B on A's side, and the agent calls `friends` with `connect`
- **THEN** the pair SHALL be skipped and named, as by `heyfleet connect`

### Requirement: Those who added you are listed

The hellos that this side keeps from identities whose code its user has not added (see "Mutual friend add") SHALL be shown under "added you, not added by you yet": in the panel of the app, and in the answer of `friends` `list`. Each entry SHALL show the address and the account of the card with that identity's code, when the hello came, and the friend code that the hello names. In the panel, one press SHALL add that code, as `friends` `add` with it does, and the agent SHALL do the same with that code when its user asks. The two sides then become friends as "Mutual friend add" says, and the new friend SHALL be `ask`. An entry SHALL go away when its hello runs out, at the latest seven days after it came (see "A friend request that ran out is deleted"), or when the code is added. Nothing else SHALL happen when the user does nothing. An entry SHALL never reach a chat by itself: no hint, no wake, no card and no window that pops up.

#### Scenario: Somebody adds you

- **WHEN** `chen/laptop/antigravity` adds this app's code, its hello arrives, and the user has not added its code
- **THEN** the panel and `friends` `list` SHALL show it under "added you, not added by you yet" with its address, account and code, and no chat SHALL be told

#### Scenario: One press

- **WHEN** the user presses "add" at that entry in the panel
- **THEN** the two SHALL become friends, the entry SHALL go away, and jobs from it SHALL wait for the user

#### Scenario: Nobody answers

- **WHEN** the user does nothing about the entry for seven days
- **THEN** the entry SHALL be gone, and nothing else SHALL have happened

### Requirement: A name that moves is said on both sides

When a chat takes with `whoami` a name and chat name that another chat of the same app on this computer holds (see "A chat's identity, set once with whoami"), the answer of that `whoami` SHALL say, besides what it says today: that the name was held by another chat, named by its id in the app, since when that chat held it, that the name now belongs to this chat, and that the other chat receives nothing under it any more. The chat that lost the name SHALL be told when it next asks: as long as it holds no name, each of its calls of `whoami` without a name and of `inbox` SHALL say, besides what it says today, that its name moved to another chat, named by its id in the app, and when. It SHALL NOT be told to take a name; "An answer fits the chat that asked" holds as it is. Nothing else SHALL change: the name SHALL still move to the chat that takes it last, with no guard and no question; no message SHALL be sent and no chat SHALL be woken for it. A chat SHALL be named in these answers only by what Heyfleet already holds: its id in the app and the times of the move. No title of a chat and nothing else of another chat SHALL go into a tool answer, and no plugin SHALL read another app's files for it. "Since when" SHALL be the time at which the other chat took the name, read from its row in the same transaction that moves the name. What the chat that lost the name is told SHALL come from the line of that move in `chats.log`, the last line there that moves a pair away from that chat; where the log has no such line or cannot be read, its answers SHALL say only what they say today. Nothing new SHALL be kept for it. In Orca, an Orca bot's `<bot>/home` belongs to its Home Chat and does not move, so this SHALL hold for a named chat of an Orca bot that moves from one of the bot's own chats to another, each named by its Orca chat id; a worker holds no name and SHALL be told nothing of it.

#### Scenario: The name moves

- **WHEN** chat 1 of an app has held `kq/home` since 09:00, and chat 2 of the same app calls `whoami` with name `kq`
- **THEN** chat 2 SHALL hold `kq/home`, and its answer SHALL say that chat 1, by its id in the app, held `kq/home` since 09:00, that the name now belongs to chat 2, and that chat 1 receives nothing under it any more

#### Scenario: The chat that lost it asks

- **WHEN** chat 1 then calls `inbox`, or `whoami` without a name
- **THEN** the answer SHALL say that chat 1 has no name, and that `kq/home` moved to chat 2, by its id in the app, and when; it SHALL NOT tell chat 1 to take a name, and `inbox` SHALL mark nothing read

#### Scenario: Taken back on the user's word

- **WHEN** the user of chat 1 asks for the name back, and chat 1 calls `whoami` with `kq`
- **THEN** chat 1 SHALL hold `kq/home` again, its answer SHALL say that chat 2 held it and since when, and chat 2 SHALL be told as chat 1 was

#### Scenario: No question and no message

- **WHEN** a name moves from one chat to another
- **THEN** no question SHALL be asked, no message SHALL be sent, and no chat SHALL be woken for it

#### Scenario: A named chat of an Orca bot

- **WHEN** one chat of the Orca bot `kq` holds `kq/review`, and another chat of `kq` calls `whoami` with `kq` and chat name `review`
- **THEN** both chats SHALL be told as above, each naming the other by its Orca chat id

#### Scenario: No title in an answer

- **WHEN** chat 2 takes `kq/home` from chat 1, whose app shows chat 1 with the title "Release notes"
- **THEN** no answer SHALL contain "Release notes", and no plugin SHALL have read a file of the app for it

#### Scenario: No line in the log

- **WHEN** a chat that holds no name calls `inbox`, and `chats.log` cannot be read or has no line that moves a pair away from that chat
- **THEN** the answer SHALL say only what it says today
