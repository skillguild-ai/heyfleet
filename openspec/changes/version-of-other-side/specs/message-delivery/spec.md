## ADDED Requirements

### Requirement: Every message shows the Heyfleet version of the other side

Every published non-card message (`notice`, `read`, `end`, `hello`, `accept`, `rotate`) SHALL carry the publishing process's Heyfleet version (captured once when that process starts) as the unsigned Pub/Sub attribute `heyfleet` whenever it matches the single release-and-test grammar (`X.Y.Z` or `X.Y.Z-(test|alpha|beta|rc).N`, no leading zeros, up to 4 digits per number, `N >= 1`, at most 24 ASCII characters, never `0.0.0`). A missing or invalid attribute on an incoming message SHALL never refuse the message and SHALL count as explicitly observed with no version (`no version sent`). The attribute is strictly an unverified display label and SHALL NOT govern permissions, start decisions, length limits, job downgrades, or `end` handling.

On the receiving side, every message from another agent (`message`, `for information`, `job`, and `end of job`) SHALL record the sender's `heyfleet` attribute from that arriving message (including through `waiting-notice` promotion) and SHALL show it in its first line right after `from <address>`, in `inbox` across all five apps and in Orca mail: `Heyfleet <version> (unverified)` when valid, `Heyfleet version not sent` when the arriving message had no valid attribute, or `Heyfleet version not recorded` for a message stored before this update. Reports of Heyfleet itself have no other side and carry no version. Every `inbox` answer (and Orca mail) SHALL stay under 10,240 bytes in UTF-8 in the worst case — including with a 24-character version plus `(unverified)` and 4-digit waiting/open-job counts — without lowering the 7,500-byte text limit or removing required warnings.

On the sending side, every `send` answer with an identified confirmed receiver (`published`, `outcome unknown`, `not-sent` for a confirmed friend including a 500-character refusal and publisher refusals, and `send` with `ends` sent to a friend) SHALL include a `receiver version:` line; answers without an identified confirmed receiver SHALL stay unchanged. For a currently confirmed friend, `send` (including `retry`) SHALL show the friend's current version state — `Heyfleet <version> (unverified, as far as Heyfleet knows)`, `no version sent (older version)` when a newer card or verified message carried no valid version (never resurrecting an older send-time version), or `not heard yet` when no version-aware card or message has arrived. For a `retry` whose receiver was removed after sending, `send` SHALL show the message's historical record with its source label.

Both sides SHALL keep and show the other side's version in `log` (summary line and detail view), and removing a friend or updating Heyfleet SHALL NOT erase it. Received entries SHALL show `Heyfleet <version> (unverified)`, `not sent`, or `not recorded`. Sent entries SHALL keep the send-time snapshot (`at send`) and separate `read` and `end` report versions (`from read report`, `from job end`), with deterministic precedence independent of arrival order: `end` report (even if it carried no version) wins over `read` report (even if it carried no version), which wins over `at send`, which wins over `not recorded`, and every displayed sent version SHALL state its source (`from job end`, `from read report`, `at send`, or `not recorded`).

#### Scenario: Receiver sees unverified sender version in inbox and Orca mail

- **WHEN** an identity running version `0.7.0` sends a notice, a notice for information, a job, and the end of a job to a friend
- **THEN** each of them SHALL show `Heyfleet 0.7.0 (unverified)` right after `from <address>` in the first line of `inbox` (in all five apps) and of Orca mail

#### Scenario: Message from an older version

- **WHEN** an identity running version `0.6.0` (sending no `heyfleet` attribute) sends a notice or job to a friend running this version
- **THEN** the message SHALL be accepted normally, `inbox` and Orca mail SHALL show `Heyfleet version not sent` in the first line, and `log` SHALL show `sender version not sent` (summary) and `sender version: not sent` (detail)

#### Scenario: Sender sees receiver version across identified-receiver send answers and log

- **WHEN** a sender whose friend's latest card or verified message carries `0.7.0` gets a `published`, `outcome unknown`, or confirmed-friend `not-sent` answer from `send` (or an `ended` answer from `send` with `ends`)
- **THEN** each such answer SHALL include `receiver version: Heyfleet 0.7.0 (unverified, as far as Heyfleet knows)`, answers without an identified confirmed receiver (such as `not friends yet` or bad arguments) SHALL omit that line, and `log` SHALL keep and show `receiver Heyfleet 0.7.0 (unverified, at send)` (detail: `receiver version: Heyfleet 0.7.0 (unverified, at send)`) while no later applicable `read` or `end` report arrives, including after friend removal

#### Scenario: Rollback before retry honors newer unknown without resurrecting send-time version

- **WHEN** a sender queues a notice while the receiver's card advertises `0.7.0`, the receiver rolls back to `0.6.0` and sends a newer verified message (or card) with no `heyfleet` attribute, and the sender calls `send` with `retry`
- **THEN** the `retry` answer SHALL report `receiver version: no version sent (older version)` and SHALL NOT resurface `0.7.0`

#### Scenario: Read and end precedence in either arrival order, with and without versions

- **WHEN** a sent job receives a `read` carrying `0.7.0` and an `end` carrying `0.7.1` (or an `end` carrying no version), whether `read` arrives before `end` or `end` arrives before `read`
- **THEN** `log` for that sent job SHALL show the `end` report's value labeled `from job end` (`Heyfleet 0.7.1 (unverified, from job end)` or `no version sent (from job end)`) in both orders; if only a `read` report arrived, `log` SHALL show the `read` report's value labeled `from read report`

#### Scenario: Not heard yet vs no version sent

- **WHEN** a sender sends to a friend connected locally that has never sent a version-aware card or message, versus a friend whose latest card or verified message omitted `heyfleet`
- **THEN** the first SHALL show `not heard yet` (`not heard yet (at send)` in `log`) and the second SHALL show `no version sent (older version)` (`no version sent (at send)` in `log`)

#### Scenario: Malformed or word-like version attribute is ignored safely

- **WHEN** a message arrives with a `heyfleet` attribute such as `01.2.3`, `1.2.3-verified`, `1.2.3+build.1`, a line break, a bracket, or more than 24 characters
- **THEN** the message SHALL still be accepted, its sender version SHALL be stored as not sent, and no part of the rejected attribute SHALL appear in `inbox`, Orca mail, choice or `log`

#### Scenario: Worst-case inbox and Orca mail answers stay under 10,240 bytes

- **WHEN** a waiting job of 7,500 bytes made of 441 quoted lines arrives with the longest addresses, a 320-character account, a failed Google login, 9,999 waiting messages, 9,999 open jobs, and a 24-character sender version plus `(unverified)`
- **THEN** both the `inbox` answer (with words fallback and with `show_choice`) and the Orca mail rendering SHALL stay under 10,240 bytes in UTF-8 while keeping the panel option, user decision prompt, job id, warning against contrary claims, and instruction to wait
