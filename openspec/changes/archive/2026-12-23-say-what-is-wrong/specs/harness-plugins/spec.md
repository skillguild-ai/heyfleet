## ADDED Requirements

### Requirement: Each problem of setup and doctor names a step

Each problem that `setup` or `doctor` reports SHALL say what the user can do about it. For a damaged `identity.json` it SHALL be: put it back from a backup, or else delete the app's folder and run setup, with what is lost (the app's friends, chat names and unread notices, and its friend code) and that both sides add each other again. For a `store.db` that SQLite calls damaged, or an own card in it that still has the form of a card but whose content was changed, it SHALL be: quit the agent apps and try again, and only if the problem stays, delete the store and run setup, with the warning that friends, chat names and unread notices of this app are lost. An own card in the store that no longer has the form of a card SHALL count as no card: `doctor` SHALL say to run setup, and setup SHALL publish a new one in its place. When the user has no right to read `identity.json`, or no right to read and write `store.db`, one of its side files that is there, or the app's folder, the step SHALL be to repair that right, and it SHALL name that file. `doctor` SHALL report such a right of the store also when it could read the store itself. For any other error of the store, such as one that is busy or a full disk, the step SHALL be to quit the agent apps and try again, and to look at the free space of the disk. Only for a damaged file SHALL a problem tell the user to delete something. For a subscription that cannot be read, the step SHALL fit Google's answer: Pub/Sub switched on and the role for a refusal, a new login for a login that does not count, the project and its topics for one that Google does not find, and the internet connection for the rest. When the robot account may not publish the card, the role SHALL be named as missing for the robot account.

#### Scenario: Damaged identity

- **WHEN** `identity.json` is damaged and the user runs `doctor` or `setup`
- **THEN** the problem SHALL name the backup, the folder to delete, the setup command, and what is lost

#### Scenario: Damaged store

- **WHEN** `store.db` is no database, or the own card in it has the form of a card but a wrong signature, a text that is not valid UTF-8 or a lifetime out of bounds, and the user runs `doctor` or `setup`
- **THEN** the problem SHALL say to quit the agent apps and try again, and then to delete the store and run setup, and following it SHALL give a set-up that `doctor` finds healthy, with the same friend code

#### Scenario: Own card that is no card any more

- **WHEN** the own card in `store.db` no longer has the form of a card
- **THEN** `doctor` SHALL say to run setup and SHALL NOT say to delete anything, and setup SHALL repair it by itself, with the same friend code, friends, chat names and unread notices

#### Scenario: No right to read the file

- **WHEN** `identity.json` or `store.db` is whole, but the user has no right to read it, or `store.db` may only be read, or `store.db-wal` or `store.db-shm` may not be read or written
- **THEN** the problem SHALL say so and name that file, and SHALL NOT say to delete anything

#### Scenario: Store that is busy

- **WHEN** another program keeps `store.db` locked for longer than setup waits
- **THEN** the problem SHALL say to quit the agent apps and try again, and SHALL NOT say to delete anything

#### Scenario: Google refuses the subscription

- **WHEN** Google answers `doctor` or `setup` with 403 when it asks for a subscription
- **THEN** the problem SHALL name the command that switches Pub/Sub on in that project and the role Pub/Sub Editor

### Requirement: An answer fits the chat that asked

`whoami`, `send` and `inbox` SHALL NOT send a chat to a step that cannot work for it. A worker of an Orca bot is temporary: its answers SHALL say so and name `from` and `reply_to`, and SHALL NOT tell it to set a name or say that the calling chat is not known. In Orca, the description of `whoami` SHALL say that the name is the chat's own Orca bot, that a chat other than the Home Chat needs a chat name other than `home`, and that a worker sets none; it SHALL NOT offer `home` as the default. In Codex, the advice for a call without a hook ticket SHALL name both causes: a chat that was started in a terminal, where only a new chat in the Codex app helps, and hooks that are not trusted; no line of a `whoami` answer to such a call SHALL offer to set a name.

#### Scenario: Worker of an Orca bot asks

- **WHEN** a worker of an Orca bot calls `whoami` with or without a name, `send` without `reply_to`, or `inbox`
- **THEN** each answer SHALL say that a worker is temporary, and none SHALL name `whoami` as a step or say that the harness did not say which chat calls

#### Scenario: Codex chat started in a terminal and resumed in the app

- **WHEN** such a chat calls `whoami` with a name, or `inbox`
- **THEN** the answer SHALL say that a chat started in a terminal can take no name, and to start a new chat in the Codex app
