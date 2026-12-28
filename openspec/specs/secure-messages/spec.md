# secure-messages Specification

## Purpose

Defines the v1 wire format, X-Wing and AES-256-GCM sealing, dual Ed25519 and ML-DSA-65 signatures, duplicate and lifetime checks, plain-text limits and Google account proof.

## Requirements

### Requirement: One exact wire format

Every kind (card, hello, accept, rotate, notice, read, end) SHALL be encoded exactly as the v1 table in docs/design.md says. Two encoders that follow it SHALL produce the same signed bytes. A notice SHALL carry, inside its signed bytes, the addressee's chat name (empty when none) and the reply-to address; the receiver SHALL refuse a notice whose chat name or reply-to breaks the address rule. A notice SHALL carry in its byte `wake` one of three values: 0 for information, 1 when the sender expects something, and 2 for a job; the receiver SHALL refuse any other value. A `read` SHALL carry the 16-byte id of the notice that was read and nothing else. An `end` SHALL carry the 16-byte id of the job's notice, the outcome (done, refused or failed), how the start was allowed (none recorded, at once by the friend's setting, by a press of the user, or by the user's word as the chat reported it) with its time in Unix milliseconds (0 when none is recorded), and the result as text, and nothing else; the receiver SHALL refuse one with any other value. The bytes of the other kinds, and of a notice with the values 0 and 1, SHALL NOT change. A version that does not know a kind SHALL refuse that message, acknowledge it, write one line in its log and go on. The repo SHALL hold one byte fixture per kind, written by the test author from the table and not by the encoder.

#### Scenario: Fixtures

- **WHEN** the encoder builds each fixture's input
- **THEN** its signed bytes SHALL equal the fixture byte for byte

#### Scenario: Reply-to and chat name in the notice

- **WHEN** a notice is sent to `kq/review` with reply-to `owner/mac-mini/codex/qa/home`
- **THEN** its signed bytes SHALL carry the chat name `review` and that reply-to, and the receiver SHALL read both back

#### Scenario: Malformed reply-to

- **WHEN** a correctly signed notice arrives whose reply-to is not a well-formed address
- **THEN** the receiver SHALL refuse it and log the refusal

#### Scenario: Attribute order

- **WHEN** Pub/Sub hands over the attributes in a different order
- **THEN** the message SHALL still open, because the associated data uses the fixed order of docs/design.md

#### Scenario: A version from before the sixth kind

- **WHEN** version 0.3.0 pulls a `read`
- **THEN** it SHALL refuse it with one line in its log, acknowledge it, show nothing, and go on with the next message

#### Scenario: A version from before the seventh kind

- **WHEN** version 0.5.2 pulls an `end`, or a notice whose byte `wake` is 2
- **THEN** it SHALL refuse it with one line in its log, acknowledge it, show nothing, and go on with the next message

#### Scenario: An `end` with an unknown outcome

- **WHEN** a correctly signed `end` arrives whose outcome or start is none of the values above
- **THEN** the receiver SHALL refuse it, log the refusal, and leave the record of the job as it was

#### Scenario: A job on the wire

- **WHEN** a job is encoded
- **THEN** its signed bytes SHALL equal those of the notice fixture for the same input except for the byte `wake`, which SHALL be 2

### Requirement: Only the receiver can read a message

Every hello, accept, rotate, notice, read and end SHALL be sealed for its one receiver with X-Wing (X25519 + ML-KEM-768). Each message SHALL get a fresh encapsulation, and its 32-byte shared secret SHALL serve as a single-use AES-256-GCM key, with the associated data of docs/design.md. The X-Wing code differs from the draft in one point: when the X25519 part of a ciphertext is a low-order point, opening fails, where the draft would compute a secret. Google and anyone with permission to read messages from the messages topic or its subscriptions SHALL see only sealed bytes plus the Pub/Sub attributes: wire format version (`v`), kind (`k`), receiver identity id (`to`), and — when the publishing process has a valid Heyfleet version — its Heyfleet version (`heyfleet`, matching the release-and-test grammar of at most 24 ASCII characters, unsigned and not part of the associated data so older receivers ignore it on every kind they support). Google also knows which account sent the message, and when. A card SHALL NOT be sealed: it is signed on the directory topic, and Google and anyone with permission to read the directory topic or its subscriptions can read its address prefix, public keys, account label, what its side takes, and its Heyfleet version (see identity-and-friends, "A card says what its side takes").

#### Scenario: Another identity's keys

- **WHEN** an identity other than the receiver tries to open the sealed bytes
- **THEN** opening SHALL fail

#### Scenario: One changed byte

- **WHEN** any byte of the sealed data or of the three attributes `v`, `k` and `to` is changed
- **THEN** opening SHALL fail

#### Scenario: X-Wing conformance

- **WHEN** the X-Wing code runs the decapsulation test vectors of draft-connolly-cfrg-xwing-kem-11 from their seeds
- **THEN** every shared secret SHALL match the draft byte for byte, the combiner SHALL give the draft's combined result from the component values that the fixture step works out (the draft gives only the combined result), and a fresh encapsulation SHALL open with the matching key

#### Scenario: Cards are signed but not sealed

- **WHEN** an identity publishes its card to the directory topic
- **THEN** the card SHALL carry both signatures over unsealed bytes, so Google and directory readers can read its address prefix, public keys, account label, what its side takes and, when valid, its Heyfleet version

#### Scenario: Older receiver ignores the Heyfleet version attribute

- **WHEN** a message of a kind supported by version 0.6.0 or 0.5.2 is sealed with the `heyfleet` attribute alongside `v`, `k` and `to`, and opened by a receiver that computes associated data from only `v`, `k` and `to`
- **THEN** opening SHALL succeed and the message SHALL be accepted as before

### Requirement: Every message is signed twice

Every kind SHALL carry an Ed25519 signature and an ML-DSA-65 signature (context `heyfleet/1`) over the same signed bytes. A receiver SHALL accept a message only when both verify against the sender identity named inside the signed bytes. A card is checked against the keys it carries, and SHALL carry 16 zero bytes as receiver with no outer receiver attribute. A hello or accept is checked against the newest card of that sender, which must be current (not expired) and whose recomputed code must equal the signed sender code; with no current card it waits. A notice, rotate, read or end of a friend is checked against the keys pinned for that friend, or, for a friendship from before keys were pinned, against the keys of the card with that friend's code. A notice of a peer that the owner added and that is not a friend yet is checked against its stored card, also an expired one, whose code must be the added code; with no card it waits with its signatures unchecked. In both cases it becomes mail only when it verifies against the keys pinned with the friendship. The new card inside a rotate is checked against the keys that it carries. A rotate that was already confirmed and is delivered again is checked against the friend's previous keys, only to tell it as a duplicate. For every kind except a card (hello, accept, rotate, notice, read and end), the receiver identity id inside the signed bytes SHALL equal both the outer receiver attribute and the receiving identity.

#### Scenario: One signature fails

- **WHEN** a message's ML-DSA-65 signature verifies but its Ed25519 signature does not (and the other way round)
- **THEN** the receiver SHALL refuse it and log the refusal

#### Scenario: Sent to someone else

- **WHEN** a correctly signed message (other than a card) names another receiver identity than the one that opened it
- **THEN** the receiver SHALL refuse it

#### Scenario: Card carries a zero receiver and no outer receiver attribute

- **WHEN** an identity publishes a card to the directory topic
- **THEN** the card SHALL have 16 zero bytes in its receiver field and no outer receiver attribute, and a receiver SHALL accept it when both signatures verify against the keys it carries

### Requirement: No duplicates, nothing stale

The mailroom SHALL store each message id at most once until its expiry, also across restarts and redeliveries. A message SHALL count as expired when the time is at or after its expiry. A message SHALL be refused when its lifetime is under 1 second or over 7 days, or, for a card, over 30 days. The default lifetime of a notice is 7 days. A `read` lives 7 days from the reading.

#### Scenario: Redelivered after it was read

- **WHEN** Pub/Sub delivers a notice again after a chat has read it
- **THEN** the mailroom SHALL acknowledge it and SHALL NOT show it or hint about it again

#### Scenario: Expired on arrival

- **WHEN** a notice arrives at or after its expiry
- **THEN** it SHALL be logged, acknowledged and dropped, and SHALL never reach a chat

### Requirement: Plain, short text only

Only the body of a notice and the result of an `end` carry text; this requirement calls both the body. Both have the same limit. The account label of every letter and card SHALL be 1 to 320 characters long, with only ASCII letters, digits and the signs that docs/design.md lists: no space, no line break, no parenthesis and none of `[`, `]`, `<` and `>`. Sender and receiver SHALL refuse any other label, and setup SHALL refuse to set up an identity with one before it writes anything. The sender SHALL clean the body before signing. Cleaning turns each tab into one space and removes other control characters except newline, plus zero-width characters, direction controls, byte-order marks, variation selectors and tag characters. A body longer than 7,500 bytes in UTF-8 after cleaning SHALL be refused, and one longer than 500 Unicode code points too when the friend does not say that it takes long texts (see identity-and-friends, "A card says what its side takes"). Heyfleet SHALL NOT cut, split or shorten a body, and SHALL NOT offer to. For the limit of 7,500 bytes the refusal SHALL say how many bytes the text has, the limit (about 7,500 English letters or 2,500 Chinese characters), and to put the text where both sides can open it and send the link. For the limit of 500 characters it SHALL say that, as far as Heyfleet knows, the other side's version takes 500 characters, to update Heyfleet there, or to put the text where both sides can open it and send the link. A refused body SHALL queue nothing. The chat name and the reply-to are addresses, held to the address rule, and do not count toward either limit. The receiver SHALL verify the signed bytes first, then run the same cleaning. When the result differs from the signed body or is longer than 7,500 bytes in UTF-8, the receiver SHALL refuse the message and log it.

#### Scenario: 7,500 and 7,501 bytes

- **WHEN** an agent sends exactly 7,500 ASCII bytes to a friend that takes long texts, and then 7,501
- **THEN** the first SHALL be published and arrive unchanged, and the second SHALL be refused as "not sent" with its byte count and the limit of 7,500 bytes, and nothing SHALL be queued

#### Scenario: Chinese text

- **WHEN** an agent sends 2,500 Chinese characters (7,500 bytes) to a friend that takes long texts, and then 2,501 (7,503 bytes)
- **THEN** the first SHALL be published and arrive unchanged, and the second SHALL be refused as "not sent" with 7,503 bytes and the limit of 7,500

#### Scenario: 500 and 501

- **WHEN** an agent sends exactly 500 code points to a friend that does not say that it takes long texts, and then 501
- **THEN** the first SHALL be published, and the second SHALL be refused as "not sent" with nothing queued, saying that the other side's version takes 500 characters, as far as Heyfleet knows, and what to do instead

#### Scenario: No parts

- **WHEN** an agent sends a text of 9,000 bytes
- **THEN** nothing SHALL be sent, not even a first part, and the answer SHALL NOT offer to split it

#### Scenario: A tab

- **WHEN** an agent sends a text with a tab between two words
- **THEN** the published body SHALL have one space there

#### Scenario: A result over its limit

- **WHEN** a correctly signed `end` arrives whose result has 7,501 UTF-8 bytes
- **THEN** the receiver SHALL refuse it, log the refusal, and leave the record of the job as it was

#### Scenario: Hidden characters

- **WHEN** an agent sends a body with zero-width characters or Unicode tag characters
- **THEN** the published body SHALL have them removed

#### Scenario: A label with a line of its own

- **WHEN** a friend's correctly signed notice arrives whose account label holds a line break and the first line of a report
- **THEN** the receiver SHALL refuse it, log the refusal without the label, and show nothing of it in `inbox`

#### Scenario: A card with text in its label

- **WHEN** a correctly signed card arrives whose account label holds a space or a line break
- **THEN** it SHALL be refused and not stored, and `friends` SHALL show nothing of it

#### Scenario: Setup with an account that cannot be a label

- **WHEN** setup runs with a robot, or with no robot and an account, that breaks the rule of the label
- **THEN** it SHALL write and publish nothing, and say which account it is and what to give instead

#### Scenario: A pending rotation from an older version

- **WHEN** an older version stored a pending rotation whose card has a label that breaks the rule
- **THEN** `friends` SHALL NOT list it, and a confirm SHALL answer as if there were none

#### Scenario: Labels in use

- **WHEN** the account is a user's email address or a robot account
- **THEN** the label SHALL pass

### Requirement: The sending Google account is logged, and checked where Google can

Each message SHALL carry the sender's Google account as a signed label. For every kind except a card, a sender that publishes as a robot (service) account SHALL also attach a Google ID token whose audience is `msg:` followed by the lowercase hex SHA-256 of the signed bytes. Cards SHALL carry no Google ID token. The receiver SHALL run the token checks in the order fixed in docs/design.md, stopping at the first decisive result (key lookup precedes signature, issuer and audience; audience precedes expiry; expiry precedes not-yet-valid and email checks), and SHALL record exactly one of these, unless Google's public keys cannot be read, which is a temporary failure and records none:

- "label only": no token;
- "late, not checked": key lookup finds no matching Google key, or checks reach expiry after signature, issuer and audience pass and the token has expired;
- "token did not match": the first failed validation check (malformed token or header, bad RS256 signature, wrong issuer `https://accounts.google.com`, wrong audience, invalid time fields, not yet valid, `email_verified` not true, or `email` not equal to the signed label);
- "verified by Google": all checks pass in order.

No outcome SHALL by itself refuse a notice from a friend. Both ends SHALL log every message sent or received (time, id, kind, from, to, account, outcome and result), never a body and never a token. The line for a refused card, or for a message refused before its signed bytes could be read, has no id, sender or account. A changed account SHALL only be logged.

#### Scenario: Robot account within the hour

- **WHEN** a notice sent as a robot account arrives within the token's hour and Google's signature, issuer `https://accounts.google.com`, audience, time window, verified email and match against the signed label all check out
- **THEN** the receiver's log SHALL show that account as "verified by Google"

#### Scenario: Token from another message

- **WHEN** a token made for one message is attached to another (even if the token is also expired, because audience is checked before expiry) or another validation check fails first
- **THEN** the log SHALL show "token did not match" and the notice SHALL still be delivered

#### Scenario: Next-day delivery

- **WHEN** a robot-account notice is opened the next day and either Google's key is no longer published or signature, issuer and audience pass and the token has expired
- **THEN** the log SHALL show "late, not checked"

#### Scenario: Account changes

- **WHEN** a friend that used account X sends with account Y
- **THEN** the notice SHALL be delivered and the log SHALL show "account changed from X to Y"

#### Scenario: Reminder at friend add

- **WHEN** the owner adds a new friend whose current card is here
- **THEN** the reply SHALL show the account named on that friend's card

#### Scenario: Cards carry no Google ID token

- **WHEN** an identity publishes a card using a robot account
- **THEN** the card SHALL carry the account as a signed label with no Google ID token, and receivers SHALL log it as "label only"

#### Scenario: Google's public keys cannot be read

- **WHEN** a robot-account notice arrives and Google's public key list cannot be fetched or is not a usable list
- **THEN** the mailroom SHALL treat it as a temporary failure, leaving it unstored, unrefused and unacknowledged, so that Google can deliver it again
