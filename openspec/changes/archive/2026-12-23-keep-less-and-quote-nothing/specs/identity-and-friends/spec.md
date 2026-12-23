## ADDED Requirements

### Requirement: A friend request that ran out is deleted

In every harness, each round of the mailroom SHALL delete the kept hellos of identities that the owner has not added once their expiry has come, with no new hello and no action of the owner. The expiry is the one stored with the hello, no later than seven days after receipt, and the clock of this computer decides. A kept hello that has not run out SHALL stay as it is, whatever creation time the sender wrote into it.

#### Scenario: Nobody answered a request

- **WHEN** a hello from an identity that the owner did not add was kept, its expiry has come, and no other hello arrives
- **THEN** the next round of the mailroom SHALL delete it from the store

#### Scenario: A request that is still good

- **WHEN** a round of the mailroom runs one moment before the expiry of a kept hello
- **THEN** the hello SHALL stay, and adding that identity's code SHALL still make the two friends

#### Scenario: The clock of the sender is wrong

- **WHEN** a kept hello was created by a sender whose clock is days behind or ahead, and its stored expiry has not come
- **THEN** a round of the mailroom SHALL leave it as it is
