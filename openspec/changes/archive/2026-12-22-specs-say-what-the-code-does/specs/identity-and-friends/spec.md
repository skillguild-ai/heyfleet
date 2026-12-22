## MODIFIED Requirements

### Requirement: Friend code

An identity's friend code SHALL be the RFC 4648 base32 encoding (uppercase, no padding) of SHA-256 over its identity id and its four raw public keys, in the order fixed in design.md. It is 52 characters long. Adding a friend SHALL need the whole code. The owner gets a peer's code from that peer's `whoami` or setup, never from a card. On one machine, `agent-msg connect` derives each peer's code from that peer's own files and never from a card.

#### Scenario: Known answer

- **WHEN** the fixture identity of design.md is encoded on macOS, Linux and Windows
- **THEN** each SHALL give the same 52-character code written in the fixture

#### Scenario: Short code refused

- **WHEN** the owner gives the first 8 characters of a code
- **THEN** adding SHALL be refused with "give the whole friend code"

#### Scenario: Own friend code refused

- **WHEN** the owner calls `friends` with action `add` or `confirm` and this identity's own friend code
- **THEN** the call SHALL be refused with `"that is this identity's own code"`

### Requirement: Mutual friend add

Friends SHALL be made either by both owners adding each other's whole code, which is the only owner action for a remote peer, or on one machine by running `agent-msg connect`. Adding a code SHALL make the mailroom send that identity a signed and sealed hello, which names both codes and a request id. A side SHALL record the other as a friend when its own owner has added the other's code and one of two things has arrived from the other, naming both current codes and created after this side's last removal of the other (any time if never removed): a hello, or an acceptance of this side's current outstanding request. The order of the add and the hello SHALL NOT matter. Once recorded, the friendship SHALL stay until removed. A mailroom that receives a hello from a code its owner already added SHALL answer with an acceptance naming both codes and that request id. It SHALL store the friendship and the owed acceptance together, so a crash cannot lose the reply. A hello from a code not yet added SHALL be kept as pending: at most one per identity (the one with the latest signed creation time; an older or equal one is not kept), with expired ones deleted before another is stored, its expiry no later than seven days after receipt, and at most 1,000 in all; over 1,000, the new hello SHALL NOT be kept and the result SHALL say so. A pending hello SHALL never reach a chat. When the owner adds that code, the side SHALL become friends on it and answer it, if it is unexpired and was created after the last removal. While a pair is not yet friends, `send` SHALL refuse with "not friends yet". A notice from an identity whose code the owner has not added SHALL be logged and dropped, and when its signatures verify against that identity's card, the same message SHALL be refused again if it is delivered again, even after a later add. Because Pub/Sub does not keep order, a notice from an identity whose code the owner has added, but that is not a friend yet, SHALL wait: at most 50 per identity and 1,000 in all, until the earlier of its expiry and seven days after receipt. When the friendship is recorded by hello or acceptance, only unexpired, nonduplicate waiting notices with valid signatures against the friend's currently pinned keys and valid text SHALL become unread mail in the same step, and expired, duplicate or invalid ones SHALL be dropped and logged (for `agent-msg connect`, the same check runs at the next round of that identity's mailroom; no card need exist). A removal or its expiry SHALL drop a waiting notice, and it SHALL never reach a chat while it waits. While a peer stays `added`, the mailroom SHALL send a repeated hello every 6 hours whenever the previous hello has finished and was queued at least 6 hours ago, with a fresh message id naming the same request id, our current code, and the peer's added code. A new add by the owner SHALL cancel any unsent hello to that peer in the same step before queueing the new hello, so there is never more than one unsent hello per peer. When a mailroom receives a repeated hello for a request it already answered or still owes an answer for, it SHALL keep at most one pending acceptance for that peer and request, replacing it with both current codes.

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

- **WHEN** a `hello` or `accept` arrives while no current card for its sender is stored
- **THEN** the mailroom SHALL keep it without reaching a chat until the earlier of its expiry and 7 days after receipt, and SHALL apply it if a current card arrives while it is still unexpired and it passes the checks (refusing and logging it if invalid or expired)

#### Scenario: Friend add waits 10 seconds and answers queued

- **WHEN** the owner calls `friends` action `add` for a peer whose current card is stored, and the add is still pending after 10 seconds
- **THEN** `friends` SHALL answer `"queued"` naming the peer's address and the card's account, and keep the add pending for the mailroom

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
- **THEN** B SHALL refuse A's repeated hello for code mismatch, and the owner SHALL recover by removing A on B and adding A's new code (or running `agent-msg connect` when both are on one machine)

#### Scenario: Send to an added peer

- **WHEN** the owner added B and B's card is stored, but B has not answered yet, and an agent calls `send` to B
- **THEN** `send` SHALL refuse with "not friends yet" and explain that it is waiting for their confirmed answer while their app runs

### Requirement: Remove a friend

The owner SHALL be able to remove a friend on one side. From then on, that side SHALL refuse notices to and from it. Removal is local and SHALL NOT notify the other side. An old hello or acceptance arriving later, or an add that the owner asked for before the removal and that was still waiting for a card, SHALL NOT restore the friendship. Only a new add by the owner SHALL. After a new add, a notice created at or before the removal (by the times the two sides signed and recorded) SHALL be refused as stale on arrival and if it waited before friendship was recorded (while the peer is still removed, notices are refused as not friends); notices already stored before the removal SHALL stay hidden. When an in-flight `friends` `add` call is cancelled by a removal while waiting for the mailroom, it SHALL answer with status `cancelled` and one plain sentence saying that the peer was removed rather than answering `queued`.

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

### Requirement: New keys keep the same inbox

An identity SHALL be able to replace its keys with `agent-msg rotate --harness <h>` and keep its identity id, so its Google inbox does not change. The change is a `rotate` notice signed with the current keys and carrying the new card signed with the new keys. The rotating identity SHALL keep its previous X-Wing key for opening only until its next rotation, and SHALL keep no old signing seed on disk. A friend SHALL pin keys when the friendship is recorded and SHALL switch to the new keys only after the owner confirms the new friend code with `friends` action `confirm` on that friend's side, while a verified unexpired `rotate` is pending. The one exception is `agent-msg connect` on the machine that holds both identities, which takes the new keys from the peer's own files (see "Connect every identity on one machine"). Until confirmation, the friend SHALL refuse messages signed with the new keys and log each one, and SHALL keep sealing mail to the pinned old keys. After confirmation, the friend SHALL retire the old keys, seal new mail to the new keys, and accept only the pinned new keys. When a friend receives a newer valid `rotate` signed by the keys it still pins, that `rotate` SHALL replace the older pending one. If the rotating identity rotates a second time before the friend confirms the first, the friend SHALL refuse the second `rotate` because it still pins the original keys; the owner recovers by removing the friend and adding its new code, or by running `agent-msg connect` when both are on one machine. Removing the friend SHALL clear any pending `rotate`. An identity that lost its keys SHALL be set up again and added as a new friend.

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
- **THEN** B SHALL refuse the second `rotate` because B still pins A's original keys, and the owner recovers by removing A and adding A's new code on B (or running `agent-msg connect` when both are on one machine)

#### Scenario: Removing a friend clears a pending rotation

- **WHEN** a `rotate` from A is pending on B and B's owner removes A
- **THEN** removing A SHALL clear the pending rotation

#### Scenario: Rotation confirmed too late

- **WHEN** A's `rotate` notice expires after 7 days before B's owner confirms it
- **THEN** `confirm` SHALL find nothing pending, and `add` of A's new code SHALL be refused once A's new card is known (without that card yet, `add` first returns `waiting-for-card` and is refused when the card arrives); the owner recovers by removing A and adding A's new code on B (or running `agent-msg connect` when both are on one machine)

#### Scenario: Interrupted rotation recovers without making second new keys

- **WHEN** `agent-msg rotate` stops after staging the new keys and signed `rotate` notices (before or after switching `identity.json`, before queueing them in the outbox), and the owner runs `agent-msg rotate` again
- **THEN** it SHALL finish switching `identity.json` if needed, queue those staged `rotate` notices, publish that new card, and SHALL NOT generate a second set of new keys

#### Scenario: Moved address on another machine

- **WHEN** setup changes A's address prefix without rotating keys, and B is a friend on another machine
- **THEN** B SHALL keep A's pinned old address (a new card does not update it; sending to the new address reports "not friends yet" and adding the same code reports "already friends") until B's owner removes A and adds A again; on A itself, setup SHALL print a note telling the owner to quit that app and open it again, any open mailroom SHALL stop publishing and release its lease rather than republishing the old address, and `whoami` and `send` in open chats SHALL refuse with that same advice until the app is quit and opened again

### Requirement: Custom Pub/Sub topic names

Setup SHALL accept `--messages-topic <name>` and `--directory-topic <name>` to override the default `messages` and `directory` topics, save custom names in `config.json` and keep them on repeat runs unless overridden. Each topic name SHALL be 3 to 255 characters from `[A-Za-z0-9._~+%-]`, starting with a letter and not starting with `goog` in any case, and the two topics SHALL differ. Before publishing, a mailroom, tool server, or `agent-msg rotate` SHALL re-read the configured topic name and SHALL NOT send to an old topic after a change.

#### Scenario: Custom topic names saved and kept

- **WHEN** the owner runs setup with `--messages-topic custom-msg` and `--directory-topic custom-dir`, and runs setup again without those flags
- **THEN** setup SHALL save both custom names in `config.json`, create subscriptions on those topics, and keep both names on the repeat run

#### Scenario: Invalid or identical topic names refused

- **WHEN** the owner passes a topic name that breaks the Pub/Sub name rule, starts with `goog` in any case, or names the same topic for both messages and directory
- **THEN** setup SHALL refuse the run and write nothing

#### Scenario: Changed topic never sends to the old topic

- **WHEN** setup changes `messagesTopic` or `directoryTopic` in `config.json` while a mailroom, tool server, or `agent-msg rotate` is running
- **THEN** the running process SHALL NOT publish a notice or card to the old topic, and SHALL publish or defer the send to the new topic
