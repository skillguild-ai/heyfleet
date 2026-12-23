## ADDED Requirements

### Requirement: An address that another identity has is said

`heyfleet doctor` and `heyfleet setup` SHALL say it when the directory cards in the identity's own store hold a current card of another identity with the same address (`person/machine/harness`). Neither SHALL pull the directory for it, so setup on a new machine, whose store is empty, says nothing, and a later run says what the store knows. The text SHALL name the address and the day of the other card, say that a notice for one of the two can reach the other, and give the exact setup command that gives this computer another name. An expired card, a card of the own identity (also after `rotate`) and a card of another harness SHALL NOT count.

The address is in use by another computer when the other card was made after this identity last sought the directory back (normally in its first setup) and less than 2 days ago. Then `doctor` SHALL report a problem and exit 1. In every other case, also when the store has no record of that moment, the card can be the old one of this same computer, from before `~/.heyfleet` was deleted. Then the text SHALL say so, say that there is nothing to do in that case, and give the day on which that card expires, and `doctor` SHALL NOT fail for it.

Setup SHALL look once its other checks have passed, and SHALL say it before it writes or publishes anything. When the address is in use and this identity's own card in the store does not have it already, setup SHALL refuse, write and publish nothing, and say from when on the name is free if the other computer does not use it any more. The command in a refusal SHALL repeat the options that the refused run was given, because that run saved none of them. Otherwise setup SHALL go on.

`doctor` SHALL change nothing for this check.

#### Scenario: Doctor when another computer uses the address

- **WHEN** the store holds a card of another identity with this address, made after this identity's first setup and less than 2 days ago, and the owner runs `doctor`
- **THEN** `doctor` SHALL name the address and the day of that card, give `heyfleet setup --harness <h> --machine <new-name>`, and exit 1

#### Scenario: Old card of the same computer

- **WHEN** `~/.heyfleet` was deleted, the app was set up again with the same names, the mailroom has read the old card from the directory, and the owner runs `doctor`
- **THEN** `doctor` SHALL say that this can be the old card of this computer, that nothing is to be done then, and when it expires, and SHALL end with `ok` and exit 0 when nothing else is wrong

#### Scenario: Setup takes an address in use

- **WHEN** an identity runs setup with another `--machine`, and the store holds a card of another identity with the new address, made after this identity's first setup and less than 2 days ago
- **THEN** setup SHALL exit 1, SHALL have written no file and published no card, and SHALL say from when on the name is free

#### Scenario: Setup takes an address that may be its own old one

- **WHEN** an identity runs setup with another `--machine`, and the store holds a current card of another identity with the new address that is older than this identity's first setup
- **THEN** setup SHALL say it before it writes or publishes anything, and SHALL go on and publish the card

#### Scenario: Setup again with the address it already has

- **WHEN** an identity whose own card already has an address runs setup again with that address, and another computer uses the same address
- **THEN** setup SHALL say it and SHALL succeed

#### Scenario: Refused setup and a store that a killed mailroom left

- **WHEN** setup refuses an address in use, and `store.db-wal` holds content that is not yet in `store.db`
- **THEN** `store.db` and `store.db-wal` SHALL be unchanged

#### Scenario: Store without a record of the first setup

- **WHEN** the store has no `state` table and holds a current card of another identity with this address
- **THEN** `doctor` and setup SHALL say it as the unclear case

#### Scenario: Own card cannot be read

- **WHEN** the row of the own card in the store is damaged, and the identity runs setup to newly take an address in use
- **THEN** setup SHALL refuse as with a readable own card

#### Scenario: No clash

- **WHEN** the store holds only an expired card of another identity with this address, the own card, and cards of the other apps of this machine
- **THEN** `doctor` and setup SHALL say nothing about the address
