## ADDED Requirements

### Requirement: Every message shows the Heyfleet version of the other side

Every published non-card message (`notice`, `read`, `end`, `hello`, `accept`, `rotate`) SHALL carry the publishing process's Heyfleet version (captured once when that process starts and passed through later lease acquisitions) as the unsigned Pub/Sub attribute `heyfleet` whenever it matches the single release-and-test grammar (`X.Y.Z` or `X.Y.Z-(test|alpha|beta|rc).N`, no leading zeros, up to 4 digits per number, `N >= 1`, separate length check of at most 24 ASCII characters, never `0.0.0`). A missing or invalid attribute on an incoming message SHALL never refuse the message and SHALL count as explicitly observed with no valid version (`no valid version received`), without diagnosing an older install. The attribute is strictly an unverified display label and SHALL NOT govern permissions, start decisions, length limits, job downgrades, or `end` handling.

On the receiving side, every message from another agent (`message`, `for information`, `job`, and `end of job`) SHALL record the sender's `heyfleet` attribute from that arriving message (including through `waiting-notice` promotion; a legacy `waiting-notice` row stored without version metadata keeps `not recorded`) and SHALL show it in its first line right after `from <address>`, in `inbox` across all five apps and in Orca mail: `Heyfleet <version> (unverified)` when valid, `Heyfleet: no valid version received` when the arriving message had no valid attribute, or `Heyfleet version not recorded` for a message stored before this update. Reports of Heyfleet itself have no other side and carry no version. Every `inbox` answer (and Orca mail) SHALL stay under 10,240 bytes in UTF-8 in the worst case — including with a full 24-character version plus `(unverified)` and 4-digit waiting/open-job counts — without lowering the 7,500-byte text limit or removing required warnings.

On the sending side, every `send` answer with an identified confirmed receiver SHALL include a `receiver version:` line: `published` (plain notice, `fyi`, `job`, `retry`), `outcome unknown`, confirmed-friend `not-sent` (including a >500-character refusal — which queues nothing — and publisher refusals), a native `end` sent to the job's friend, and a fallback `fyi` notice sent by `send` with `ends` (using the actual `reply_to` friend, which may differ from the job's sender). Answers without an identified confirmed receiver (such as bad arguments, `not friends yet`, unknown `retry` id, refused `ends` returning `not ended: ...`, or `ends` where no confirmed receiver can be sent to) SHALL omit that line. For a new send, or for a `retry` of an unmarked notice to a currently confirmed friend, `send` SHALL show the friend's live version state — `Heyfleet <version> (unverified, as far as Heyfleet knows)`, `no valid version received` when the latest recorded card or verified message carried no valid version (never resurrecting an older send-time version), or `no observation recorded` when no version-aware card or verified message has been recorded yet. When a queued notice carries a removal mark (its receiver was removed after queuing, even if that identity is later added and confirmed again) or its receiver is not a confirmed friend at answer time, `send` (on both an initial answer and any `retry`) SHALL use that notice's historical record with its source label, leaving delivery unchanged.

Both sides SHALL keep and show the other side's version in `log` (summary line and detail view), and removing a friend or updating Heyfleet SHALL NOT erase it. Received entries (`messages` of kind `notice`, including jobs updated by native `end`s) SHALL show `Heyfleet <version> (unverified)`, `no valid version received`, or `not recorded`. Sent entries (`outbox` of kind `notice` — never created for a refused >500-character send or a native `end`, and recorded against the actual `reply_to` destination for a fallback `fyi` `end` notice) SHALL keep the original first-queued send-time snapshot (`at send`, unchanged by a later `retry`) and separate `read` and `end` report versions (`from read report`, `from job end`, updated for `end` only when `noteEnd` ended an open job), with deterministic precedence independent of arrival order: `end` report (even if it carried no valid version) wins over `read` report (even if it carried no valid version), which wins over `at send`, which wins over `not recorded`, and every displayed sent version SHALL state its source (`from job end`, `from read report`, `at send`, or `not recorded`).

#### Scenario: Receiver sees unverified sender version in inbox and Orca mail

- **WHEN** an identity running version `0.7.0` sends a notice, a notice for information, a job, and the end of a job to a friend
- **THEN** each of them SHALL show `Heyfleet 0.7.0 (unverified)` right after `from <address>` in the first line of `inbox` (in all five apps) and of Orca mail

#### Scenario: Message without a valid version attribute

- **WHEN** an identity sends a notice or job with no `heyfleet` attribute (for example from version `0.6.0` or from a publisher whose manifest could not be read)
- **THEN** the message SHALL be accepted normally, `inbox` and Orca mail SHALL show `Heyfleet: no valid version received` in the first line, and `log` SHALL show `sender: no valid version received` (summary) and `sender version: no valid version received` (detail)

#### Scenario: Sender sees receiver version across identified-receiver send answers

- **WHEN** a sender sends to a confirmed friend whose latest observation is `0.7.0` and gets `published`, `outcome unknown`, or confirmed-friend `not-sent` (including a 501-character refusal or a publisher refusal), or ends a job with a native `end` to that friend, or ends a job with a fallback `fyi` notice to a confirmed `reply_to` friend
- **THEN** each such `send` answer SHALL include `receiver version: Heyfleet 0.7.0 (unverified, as far as Heyfleet knows)` for its actual receiver; answers without an identified confirmed receiver (such as `not friends yet`, bad arguments, or refused `ends`) SHALL omit that line; a 501-character refusal SHALL queue nothing and create no `log` entry; a native `end` SHALL update the existing received-job record (preserving its `sender_version`) without creating a sent-notice `log` entry; a fallback `fyi` notice SHALL create a sent-notice `log` entry for the actual `reply_to` destination; and if a notice's receiver was removed after queuing (marking that notice as removed), both the initial `send` answer and any `retry` SHALL report that notice's historical version with its source label

#### Scenario: Uninterrupted friendship retry shows live version while log keeps original send-time snapshot

- **WHEN** a sender queues a notice while the receiver's latest observation is `0.6.1`, the friendship continues uninterrupted while the receiver's live observation becomes `0.7.0`, and the sender calls `send` with `retry` while no `read` or `end` report has arrived yet
- **THEN** the `retry` answer SHALL show the live `Heyfleet 0.7.0 (unverified, as far as Heyfleet knows)`, while `log` for that sent notice SHALL keep and show `receiver Heyfleet 0.6.1 (unverified, at send)` (detail: `receiver version: Heyfleet 0.6.1 (unverified, at send)`) until a `read` or `end` report arrives

#### Scenario: Pre-removal notice keeps historical version even after friend is removed and confirmed again

- **WHEN** a sender queues a notice while the receiver's latest observation is `0.7.0`, the friend is removed (marking that notice as removed), the same identity is later added and confirmed again with a new live observation `0.7.1`, and the sender retries the pre-removal notice (or receives a post-removal initial answer for it) and also sends a new notice to the reconfirmed friend
- **THEN** delivery of the pre-removal notice SHALL stay refused as before, its answer SHALL report the notice's historical `receiver version: Heyfleet 0.7.0 (unverified, at send)` (never the new friendship's live `0.7.1`), `log` SHALL keep `0.7.0 (unverified, at send)` on the pre-removal notice, and the new send to the reconfirmed friend SHALL report the live `receiver version: Heyfleet 0.7.1 (unverified, as far as Heyfleet knows)`

#### Scenario: Rollback before retry honors newer unknown without resurrecting send-time version

- **WHEN** a sender queues a notice while the receiver's card advertises `0.7.0`, the receiver rolls back to `0.6.0` and sends a newer verified message (or card) with no `heyfleet` attribute, and the sender calls `send` with `retry`
- **THEN** the `retry` answer SHALL report `receiver version: no valid version received` and SHALL NOT resurface `0.7.0`

#### Scenario: Read and end precedence in either arrival order, with and without versions

- **WHEN** a sent job receives a `read` carrying `0.7.0` and an `end` carrying `0.7.1` (or an `end` carrying no valid version), whether `read` arrives before `end` or `end` arrives before `read`
- **THEN** `log` for that sent job SHALL show the `end` report's value labeled `from job end` (`Heyfleet 0.7.1 (unverified, from job end)` or `no valid version received (from job end)`) in both orders; if only a `read` report arrived, `log` SHALL show the `read` report's value labeled `from read report`

#### Scenario: No observation recorded vs no valid version received

- **WHEN** a sender sends to a friend that has no recorded card or verified message at all, versus a friend whose latest recorded card or verified message carried no valid `heyfleet` attribute (omitted by an older version, omitted due to an unreadable manifest, or malformed)
- **THEN** the first SHALL show `no observation recorded` (`no observation recorded (at send)` in `log`) and the second SHALL show `no valid version received` (`no valid version received (at send)` in `log`)

#### Scenario: Malformed or word-like version attribute is ignored safely

- **WHEN** a message arrives with a `heyfleet` attribute such as `01.2.3`, `1.2.3-verified`, `1.2.3+build.1`, `9999.9999.9999-alpha.9999` (25 characters), a line break, or a bracket
- **THEN** the message SHALL still be accepted, its sender version SHALL be stored as no valid version received, and no part of the rejected attribute SHALL appear in `inbox`, Orca mail, choice or `log`

#### Scenario: Worst-case inbox and Orca mail answers stay under 10,240 bytes

- **WHEN** a waiting job of 7,500 bytes made of 441 quoted lines arrives with the longest addresses, a 320-character account, a failed Google login, 9,999 waiting messages, 9,999 open jobs, and a full 24-character sender version (`9999.9999.9999-alpha.999`) plus `(unverified)`
- **THEN** both the `inbox` answer (with words fallback and with `show_choice`) and the Orca mail rendering SHALL stay under 10,240 bytes in UTF-8 while keeping `"jobs from this friend"` and the panel option in the words fallback (with the choice page carrying the panel explanation when `show_choice` is used), the user decision prompt tied to a yes in words for manual `inbox start`, the job id, the warning against contrary claims, and the instruction to wait
