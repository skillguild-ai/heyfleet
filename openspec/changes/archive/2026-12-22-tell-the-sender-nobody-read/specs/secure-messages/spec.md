## MODIFIED Requirements

### Requirement: One exact wire format

Every kind (card, hello, accept, rotate, notice, read) SHALL be encoded exactly as the v1 table in docs/design.md says. Two encoders that follow it SHALL produce the same signed bytes. A notice SHALL carry, inside its signed bytes, the addressee's chat name (empty when none) and the reply-to address; the receiver SHALL refuse a notice whose chat name or reply-to breaks the address rule. A `read` SHALL carry the 16-byte id of the notice that was read and nothing else. A version that does not know a kind SHALL refuse that message, acknowledge it, write one line in its log and go on. The repo SHALL hold one byte fixture per kind, written by the test author from the table and not by the encoder.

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

### Requirement: Only the receiver can read a message

Every hello, accept, rotate, notice and read SHALL be sealed for its one receiver with X-Wing (X25519 + ML-KEM-768). Each message SHALL get a fresh encapsulation, and its 32-byte shared secret SHALL serve as a single-use AES-256-GCM key, with the associated data of docs/design.md. Google and every other identity SHALL see only sealed bytes plus three attributes: version, kind and receiver identity id. A card SHALL NOT be sealed: it is signed on the directory topic, and Google can read its address prefix, public keys and account label.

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

Every kind SHALL carry an Ed25519 signature and an ML-DSA-65 signature (context `heyfleet/1`) over the same signed bytes. A receiver SHALL accept a message only when both verify against the sender identity named inside the signed bytes. A card is checked against the keys it carries, and SHALL carry 16 zero bytes as receiver with no outer receiver attribute. A hello or accept is checked against the newest valid card of that sender, whose recomputed code must equal the signed sender code. A notice, rotate or read is checked against the keys pinned for that friend. For every kind except a card (hello, accept, rotate, notice and read), the receiver identity id inside the signed bytes SHALL equal both the outer receiver attribute and the receiving identity.

#### Scenario: One signature fails

- **WHEN** a message's ML-DSA-65 signature verifies but its Ed25519 signature does not (and the other way round)
- **THEN** the receiver SHALL refuse it and log the refusal

#### Scenario: Sent to someone else

- **WHEN** a correctly signed message (other than a card) names another receiver identity than the one that opened it
- **THEN** the receiver SHALL refuse it

#### Scenario: Card carries a zero receiver and no outer receiver attribute

- **WHEN** an identity publishes a card to the directory topic
- **THEN** the card SHALL have 16 zero bytes in its receiver field and no outer receiver attribute, and a receiver SHALL accept it when both signatures verify against the keys it carries
