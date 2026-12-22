## MODIFIED Requirements

### Requirement: Only the receiver can read a message

Every hello, accept, rotate and notice SHALL be sealed for its one receiver with X-Wing (X25519 + ML-KEM-768). Each message SHALL get a fresh encapsulation, and its 32-byte shared secret SHALL serve as a single-use AES-256-GCM key, with the associated data of design.md. Google and every other identity SHALL see only sealed bytes plus three attributes: version, kind and receiver identity id. A card SHALL NOT be sealed: it is signed on the directory topic, and Google can read its address prefix, public keys and account label.

#### Scenario: Another identity's keys

- **WHEN** an identity other than the receiver tries to open the sealed bytes
- **THEN** opening SHALL fail

#### Scenario: One changed byte

- **WHEN** any byte of the sealed data or of the three attributes is changed
- **THEN** opening SHALL fail

#### Scenario: X-Wing conformance

- **WHEN** the X-Wing code runs the decapsulation test vectors of draft-connolly-cfrg-xwing-kem-11 from their seeds
- **THEN** every shared secret SHALL match the draft byte for byte, the combiner SHALL give the draft's output from the draft's component values, and a fresh encapsulation SHALL open with the matching key

#### Scenario: Cards are signed but not sealed

- **WHEN** an identity publishes its card to the directory topic
- **THEN** the card SHALL carry both signatures over unsealed bytes, so Google can read its address prefix, public keys and account label

### Requirement: Every message is signed twice

Every kind SHALL carry an Ed25519 signature and an ML-DSA-65 signature (context `agent-msg/1`) over the same signed bytes. A receiver SHALL accept a message only when both verify against the sender identity named inside the signed bytes. A card is checked against the keys it carries, and SHALL carry 16 zero bytes as receiver with no outer receiver attribute. A hello or accept is checked against the newest valid card of that sender, whose recomputed code must equal the signed sender code. A notice or rotate is checked against the keys pinned for that friend. For every kind except a card (hello, accept, rotate and notice), the receiver identity id inside the signed bytes SHALL equal both the outer receiver attribute and the receiving identity.

#### Scenario: One signature fails

- **WHEN** a message's ML-DSA-65 signature verifies but its Ed25519 signature does not (and the other way round)
- **THEN** the receiver SHALL refuse it and log the refusal

#### Scenario: Sent to someone else

- **WHEN** a correctly signed message (other than a card) names another receiver identity than the one that opened it
- **THEN** the receiver SHALL refuse it

#### Scenario: Card carries a zero receiver and no outer receiver attribute

- **WHEN** an identity publishes a card to the directory topic
- **THEN** the card SHALL have 16 zero bytes in its receiver field and no outer receiver attribute, and a receiver SHALL accept it when both signatures verify against the keys it carries

### Requirement: The sending Google account is logged, and checked where Google can

Each message SHALL carry the sender's Google account as a signed label. For every kind except a card, a sender that publishes as a robot (service) account SHALL also attach a Google ID token whose audience is `msg:` followed by the lowercase hex SHA-256 of the signed bytes. Cards SHALL carry no Google ID token. The receiver SHALL run the token checks in the order fixed in design.md, stopping at the first decisive result (key lookup precedes signature, issuer and audience; audience precedes expiry; expiry precedes not-yet-valid and email checks), and SHALL record exactly one of:

- "label only": no token;
- "late, not checked": key lookup finds no matching Google key, or checks reach expiry after signature, issuer and audience pass and the token has expired;
- "token did not match": the first failed validation check (malformed token or header, bad RS256 signature, wrong issuer `https://accounts.google.com`, wrong audience, invalid time fields, not yet valid, `email_verified` not true, or `email` not equal to the signed label);
- "verified by Google": all checks pass in order.

No outcome SHALL by itself refuse a notice from a friend. Both ends SHALL log every message sent or received (time, id, kind, from, to, account, outcome and result), never a body and never a token. A changed account SHALL only be logged.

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

- **WHEN** the owner adds a friend
- **THEN** the reply SHALL show the account named on that friend's card

#### Scenario: Cards carry no Google ID token

- **WHEN** an identity publishes a card using a robot account
- **THEN** the card SHALL carry the account as a signed label with no Google ID token, and receivers SHALL log it as "label only"
