## MODIFIED Requirements

### Requirement: Mutual friend add

Friends SHALL be made either by both owners adding each other's whole code, which is the only owner action for a remote peer, or on one machine by running `heyfleet connect`. Adding a code SHALL make the mailroom send that identity a signed and sealed hello, which names both codes and a request id. A side SHALL record the other as a friend when its own owner has added the other's code and one of two things has arrived from the other, naming both current codes and created after this side's last removal of the other (any time if never removed): a hello, or an acceptance of this side's current outstanding request. The order of the add and the hello SHALL NOT matter. Once recorded, the friendship SHALL stay until removed. A mailroom that receives a hello from a code its owner already added SHALL answer with an acceptance naming both codes and that request id. It SHALL store the friendship and the owed acceptance together, so a crash cannot lose the reply. A hello from a code not yet added SHALL be kept as pending: at most one per identity (the one with the latest signed creation time; an older or equal one is not kept), with expired ones deleted before another is stored, its expiry no later than seven days after receipt, and at most 1,000 in all; over 1,000, the new hello SHALL NOT be kept and the result SHALL say so. A pending hello SHALL never reach a chat. When the owner adds that code, the side SHALL become friends on it and answer it, if it is unexpired and was created after the last removal. While a pair is not yet friends, `send` SHALL refuse with "not friends yet". A notice from an identity whose code the owner has not added SHALL be logged and dropped, and when its signatures verify against that identity's card, the same message SHALL be refused again if it is delivered again, even after a later add. Because Pub/Sub does not keep order, a notice from an identity whose code the owner has added, but that is not a friend yet, SHALL wait: at most 50 per identity and 1,000 in all, until the earlier of its expiry and seven days after receipt. When the friendship is recorded by hello or acceptance, only unexpired, nonduplicate waiting notices with valid signatures against the friend's currently pinned keys and valid text SHALL become unread mail in the same step, and expired, duplicate or invalid ones SHALL be dropped and logged (for `heyfleet connect`, the same check runs at the next round of that identity's mailroom; no card need exist). A removal or its expiry SHALL drop a waiting notice, and it SHALL never reach a chat while it waits. While a peer stays `added`, the mailroom SHALL send a repeated hello every 6 hours whenever the previous hello has finished and was queued at least 6 hours ago, with a fresh message id naming the same request id, our current code, and the peer's added code. A new add by the owner SHALL cancel any unsent hello to that peer in the same step before queueing the new hello, so there is never more than one unsent hello per peer. When a mailroom receives a repeated hello for a request it already answered or still owes an answer for, it SHALL keep at most one pending acceptance for that peer and request, replacing it with both current codes.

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
- **THEN** B SHALL refuse A's repeated hello for code mismatch, and the owner SHALL recover by removing A on B and adding A's new code (or running `heyfleet connect` when both are on one machine)

#### Scenario: Send to an added peer

- **WHEN** the owner added B and B's card is stored, but B has not answered yet, and an agent calls `send` to B
- **THEN** `send` SHALL refuse with "not friends yet" and explain that it is waiting for their confirmed answer while their app runs
