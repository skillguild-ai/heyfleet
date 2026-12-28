## MODIFIED Requirements

### Requirement: Only the receiver can read a message

Every hello, accept, rotate, notice, read and end SHALL be sealed for its one receiver with X-Wing (X25519 + ML-KEM-768). Each message SHALL get a fresh encapsulation, and its 32-byte shared secret SHALL serve as a single-use AES-256-GCM key, with the associated data of docs/design.md. The X-Wing code differs from the draft in one point: when the X25519 part of a ciphertext is a low-order point, opening fails, where the draft would compute a secret. Google and every other identity SHALL see only sealed bytes plus the Pub/Sub attributes: wire format version (`v`), kind (`k`), receiver identity id (`to`), and — when the sender knows its own Heyfleet version — the sender's Heyfleet version (`heyfleet`, at most 24 ASCII characters of a semantic version, unsigned and not part of the associated data so older receivers ignore it). Google also knows which account sent the message, and when. A card SHALL NOT be sealed: it is signed on the directory topic, and Google can read its address prefix, public keys, account label, what its side takes, and its Heyfleet version (see identity-and-friends, "A card says what its side takes").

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
- **THEN** the card SHALL carry both signatures over unsealed bytes, so Google can read its address prefix, public keys, account label, what its side takes and its Heyfleet version

#### Scenario: Older receiver ignores the Heyfleet version attribute

- **WHEN** a message is sealed with the `heyfleet` attribute alongside `v`, `k` and `to`, and opened by a receiver that computes associated data from only `v`, `k` and `to` (version 0.6.0 and earlier)
- **THEN** opening SHALL succeed and the message SHALL be accepted as before
