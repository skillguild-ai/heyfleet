## ADDED Requirements

### Requirement: Every message shows the Heyfleet version of the other side

Every published non-card message (`notice`, `read`, `end`, `hello`, `accept`, `rotate`) SHALL carry the publishing side's Heyfleet version as the Pub/Sub attribute `heyfleet` when that version is a valid semantic version of at most 24 ASCII characters (and not the `0.0.0` fallback). A missing or invalid attribute on an incoming message SHALL never refuse the message and SHALL count as version not known.

On the receiving side, every message from another agent (`message`, `for information`, `job`, and `end of job`) SHALL record the sender's Heyfleet version from that arriving message (including through `waiting-notice` promotion) and SHALL show it in its first line right after `from <address>`, in `inbox` across all five apps and in Orca mail: `Heyfleet <version>` when known, or `Heyfleet version not known` when the sender ran an older version or the message was stored before this update. Reports of Heyfleet itself have no other side and carry no version. Every `inbox` answer SHALL stay under 10,240 bytes in UTF-8 in the worst case, including with a 24-character version string, without lowering the 7,500-byte text limit.

On the sending side, every `published` answer of `send` (plain notice, `for information`, `job`, and `retry` of one) and every `ended` answer of `send` with `ends` sent to a friend SHALL include a line giving the receiver's Heyfleet version as far as Heyfleet knows it: `receiver version: Heyfleet <version> (as far as Heyfleet knows)` when known, or `receiver version: not known (older version or no card yet)` when not known.

Both sides SHALL keep and show the other side's Heyfleet version in `log` (summary line and detail view), and removing a friend or updating Heyfleet SHALL NOT erase it: on received messages, the version that sent that message (`sender Heyfleet <version>` / `sender version not known` in the summary line; `sender version: Heyfleet <version>` / `sender version: not known` in detail); on sent messages, the version that reported reading or ending that message if one carried a version, else the receiver's version recorded at send time (`receiver Heyfleet <version>` / `receiver version not known` in the summary line; `receiver version: Heyfleet <version>` / `receiver version: not known` in detail).

#### Scenario: Receiver sees sender's version in inbox and Orca mail

- **WHEN** an identity running version `0.7.0` sends a notice, a notice for information, a job, and the end of a job to a friend
- **THEN** each of them SHALL show `Heyfleet 0.7.0` right after `from <address>` in the first line of `inbox` (in all five apps) and of Orca mail

#### Scenario: Message from an older version

- **WHEN** an identity running version `0.6.0` (sending no `heyfleet` attribute) sends a notice or job to a friend running this version
- **THEN** the message SHALL be accepted normally, `inbox` and Orca mail SHALL show `Heyfleet version not known` in the first line, and `log` SHALL show `sender version not known` (summary) and `sender version: not known` (detail)

#### Scenario: Sender sees receiver's version in send and log

- **WHEN** a sender whose friend's latest card or verified message carries `0.7.0` sends a notice or job
- **THEN** `send`'s published answer SHALL include `receiver version: Heyfleet 0.7.0 (as far as Heyfleet knows)`, and `log` SHALL keep and show `receiver Heyfleet 0.7.0` in the summary line and `receiver version: Heyfleet 0.7.0` in detail even if the friend is later updated or removed

#### Scenario: Receiver's version is not known at send, then learned from read

- **WHEN** a sender sends a notice to a friend whose version is not yet known (for example right after `friends connect` or to an older version)
- **THEN** `send`'s published answer SHALL include `receiver version: not known (older version or no card yet)` and `log` SHALL show `receiver version not known` / `receiver version: not known`; if a verified `read` or `end` for that notice later arrives carrying `0.7.0`, `log` for that sent notice SHALL show `0.7.0`

#### Scenario: Malformed version attribute is ignored safely

- **WHEN** a message arrives with a `heyfleet` attribute containing a line break, bracket, space or more than 24 characters
- **THEN** the message SHALL still be accepted, its sender version SHALL be stored as not known, and no part of the malformed attribute SHALL appear in `inbox`, Orca mail, choice or `log`

#### Scenario: Worst-case inbox answer stays under 10,240 bytes

- **WHEN** a waiting job of 7,500 bytes made of 441 quoted lines arrives with the longest addresses, a 320-character account, a failed Google login, 100 waiting messages, 100 open jobs, and a 24-character sender version
- **THEN** the `inbox` answer SHALL stay under 10,240 bytes in UTF-8
