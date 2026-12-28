## MODIFIED Requirements

### Requirement: A card says what its side takes

Each published card SHALL say, beside its signed bytes, whether its side takes long texts, whether it takes jobs (which means that its chats are told what a job is, that it takes a notice whose byte `wake` is 2, and that it takes an `end`), and its side's Heyfleet version (when known, at most 24 ASCII characters of a semantic version, never the fallback `0.0.0`). A version that does not know these attributes SHALL take the card as any other. For capabilities (`long` and `jobs`), a side SHALL use what the newest stored card with the friend's current code says; when it says nothing, or no card is stored, the friend SHALL count as a version that takes 500 characters and no jobs, and an unknown word SHALL count for nothing. For a friend's Heyfleet version, a side SHALL use the newest verified observation of that friend (its newest stored card with the friend's current code, or the latest verified message received from that friend, compared by that peer's signed creation time); an invalid or missing version attribute counts as not known, and a newer card or verified message without a version clears a stale version to not known. Heyfleet SHALL NOT guess a version number from `takes` or from read reports. After an update or a step back to an older version, the next card or message SHALL correct it, and an updated mailroom SHALL publish its card at its start when its capabilities or Heyfleet version changed. When an older program of this side stored a friend's newer card without its capabilities or its version, an updated mailroom SHALL read the directory again, once, so that neither is lost. Removing a friend SHALL clear the version recorded on that friend's row. None of these attributes SHALL grant any permission: they decide only what is sent to that friend and what Heyfleet shows.

#### Scenario: An older version gets the new card

- **WHEN** version 0.6.0 or 0.5.2 reads a card that carries `takes` and `heyfleet`
- **THEN** it SHALL store the card, and messages SHALL flow as before

#### Scenario: The friend was updated

- **WHEN** a friend updates Heyfleet and opens the app, and this side's mailroom has read the new card
- **THEN** `send` SHALL take a text over 500 characters and a job for that friend, and SHALL know the friend's new Heyfleet version

#### Scenario: The older version here read the friend's card first

- **WHEN** version 0.6.0 or 0.5.2 on this side stored the new card of an updated friend without its version (or without its capability words), then this side is updated too, and its mailroom runs
- **THEN** the mailroom SHALL read the directory again once, and this side SHALL learn the friend's version (and capabilities) without waiting for the friend's next card

#### Scenario: Connected but never opened

- **WHEN** two apps were made friends by `friends` `connect`, one of them has not run its mailroom yet, and the other sends it 501 characters
- **THEN** `send` SHALL answer "not sent" and say to open the app there

#### Scenario: Newer verified message updates or clears a friend's version

- **WHEN** a friend sends a verified `notice`, `read` or `end` with a newer signed creation time than its stored card, carrying a valid `heyfleet` version (or omitting it after stepping back to an older version)
- **THEN** this side SHALL update the friend's known Heyfleet version to that value (or clear it to not known when omitted), and SHALL ignore any malformed version attribute
