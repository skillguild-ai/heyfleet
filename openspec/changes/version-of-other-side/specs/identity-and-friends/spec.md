## MODIFIED Requirements

### Requirement: A card says what its side takes

Each published card SHALL say, beside its signed bytes, whether its side takes long texts, whether it takes jobs (which means that its chats are told what a job is, that it takes a notice whose byte `wake` is 2, and that it takes an `end`), and its side's Heyfleet version in the attribute `heyfleet` (captured once when the publishing process starts and matching one grammar across cards, messages and manifests: `X.Y.Z` or `X.Y.Z-(test|alpha|beta|rc).N` with no leading zeros, up to 4 digits per number, `N >= 1`, at most 24 ASCII characters, and never `0.0.0`; for example `0.7.0` or `0.7.0-test.1`, rejecting `01.2.3`, `1.2.3-a..b`, `1.2.3-verified` and `1.2.3+build.1`). A version that does not know these attributes SHALL take the card as any other. For capabilities (`long` and `jobs`), a side SHALL use what the newest stored card with the friend's current code says; when it says nothing, or no card is stored, the friend SHALL count as a version that takes 500 characters and no jobs, and an unknown word SHALL count for nothing.

For a friend's current Heyfleet version, a side SHALL distinguish three states: a valid unverified version claim, an explicit observation with no valid version (`no version sent`), and no observation yet (`not heard yet`). It SHALL pick the newest verified observation of that friend (its newest stored card matching the friend's current code and recorded by this version, or the latest newly committed verified non-duplicate message from that friend — including one promoted from `pending` once verified and matching friendship — compared by that peer's signed creation time); a newer card or verified message without a valid `heyfleet` attribute SHALL override an older known version with `no version sent`. Duplicates SHALL NOT update a friend's version. Pending rows (`waiting-hello`, `waiting-accept`, `kept-hello`, `waiting-notice`) SHALL carry the bounded version outside `pending.data` so version 0.6.0's plaintext layout stays unchanged, and SHALL apply it only after verification succeeds and the friendship matches. Removing a friend SHALL clear the version stored on that friend's row, and reads SHALL ignore any friend-row version observation at or before `removed_at` so a removal by an older local version cannot leave stale data behind. Heyfleet SHALL NOT guess a version number from `takes` or from read reports. After an update or a step back to an older version, the next card or verified message SHALL correct it, and an updated mailroom SHALL publish its card at its start when its capabilities or Heyfleet version changed. When an older program of this side stored a friend's newer card without its capabilities or its version, an updated mailroom SHALL read the directory again, once, so that neither is lost.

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

- **WHEN** two apps were made friends by `friends` `connect`, one of them has not run its mailroom yet, and the other sends it 501 characters
- **THEN** `send` SHALL answer "not sent", say to open the app there, and report the receiver version as `not heard yet`

#### Scenario: Newer verified message updates or clears a friend's version

- **WHEN** a friend sends a verified `notice`, `read` or `end` with a newer signed creation time than its stored card, carrying a valid `heyfleet` version (or omitting it after stepping back to an older version)
- **THEN** this side SHALL update the friend's current Heyfleet version to that unverified value (or to `no version sent` when omitted), and SHALL ignore any malformed version attribute without refusing the message

#### Scenario: Pending hello or accept preserves version without changing 0.6.0 plaintext

- **WHEN** a `hello` or `accept` carrying `heyfleet` arrives before its sender's card (or a `hello` arrives before the owner adds that peer), and later its card arrives and the owner adds that peer
- **THEN** the pending row SHALL keep `pending.data` in 0.6.0's exact format, SHALL NOT update `friends` before verification and friendship succeed, and SHALL apply the carried version once the friendship is recorded

#### Scenario: Remove, re-add and duplicate redelivery

- **WHEN** a friend with recorded version `0.7.0` is removed (by this version or by an older 0.6.0 local program that does not clear the new columns), then re-added, and an old stored notice is redelivered as a duplicate
- **THEN** the stale pre-removal friend version SHALL NOT survive the removal, and the duplicate redelivery SHALL NOT update the friend's version

#### Scenario: Display-only invariant

- **WHEN** a friend's card lacks `long` or `jobs` in `takes` while carrying `heyfleet: 999.999.999` (or has `long,jobs` with no `heyfleet` or a replaced `heyfleet`)
- **THEN** the 500-character limit, job downgrade, `end` handling and trust/start decisions SHALL follow `takes` and the friend's job setting alone, unchanged by `heyfleet`
