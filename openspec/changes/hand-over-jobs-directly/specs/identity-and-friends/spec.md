## ADDED Requirements

### Requirement: A card says what its side takes

Each published card SHALL say, beside its signed bytes, whether its side takes long texts and whether it takes an `end`. A version that does not know this SHALL take the card as any other. A side SHALL use what the newest stored card with the friend's current code says; when it says nothing, or no card is stored, the friend SHALL count as a version that takes 500 characters and no `end`. An unknown word SHALL count for nothing. After an update or a step back to an older version, the next card SHALL correct it, and an updated mailroom SHALL publish its card at its start. This SHALL grant nothing: it decides only what is sent to that friend and what `send` says.

#### Scenario: An older version gets the new card

- **WHEN** version 0.5.0 reads a card that says what its side takes
- **THEN** it SHALL store the card, and messages SHALL flow as before

#### Scenario: The friend was updated

- **WHEN** a friend updates heyfleet and opens the app, and this side's mailroom has read the new card
- **THEN** `send` SHALL take a text over 500 characters for that friend

#### Scenario: Connected but never opened

- **WHEN** two apps were made friends by `heyfleet connect`, one of them has not run its mailroom yet, and the other sends it 501 characters
- **THEN** `send` SHALL answer "not sent" and say to open the app there

### Requirement: Permission in advance is the user's

A user SHALL be able to allow a friend in advance, so that its jobs start without a question. Nothing SHALL be allowed by default, whoever the friend is. A permission SHALL name a sender, as one name or all names of one friend's app, and a receiver, as one name or all names of one app of this computer. It SHALL be kept in the store of the receiving app only and SHALL never be sent to anyone. It belongs to the friend's identity and not to the address. It SHALL stay when the friend's new keys are confirmed, and SHALL end when the friend is removed; a new add SHALL NOT bring it back.

`heyfleet allow` SHALL list all permissions of this computer, each with its date and the command that takes it back; give one; and take one back with `--remove`. Taking back SHALL need no question, and when a wider permission still covers the sender, the answer SHALL name it. Giving SHALL be refused when no friend, or more than one, holds the address.

Before a permission is given, the command SHALL say in plain words: which sender and which receiver it covers; that texts from this sender will start work without a question; that this also holds when the sender was misled by something it read; that heyfleet does not check what a text asks for; that what the app itself asks for stays as it is; and how to list and take back. When it covers one name of the sender, it SHALL say that any chat of the sending app can use that name. It SHALL then ask, and only the typed word `yes` SHALL count.

Only the user SHALL give a permission. No tool SHALL do it. The command SHALL refuse to give one, and SHALL change nothing, when its input or its output is no terminal or when it finds that an agent's session runs it; it SHALL then say to open a terminal of one's own. It SHALL have no option that skips the question. Each giving and taking back SHALL be recorded with its time, and `heyfleet doctor` SHALL list what is allowed. The README SHALL say that this is a guard and no lock against an agent that may run any command as the user.

#### Scenario: Give and list

- **WHEN** the user runs `heyfleet allow sam/macbook/codex/kb --to claude-code/web` in a terminal, reads the warning and types `yes`
- **THEN** `heyfleet allow` SHALL list that permission with its date, and jobs from `kb` of that app to `web` SHALL count as allowed, and those to another name SHALL NOT

#### Scenario: Enter, or the input ends

- **WHEN** the user presses Enter at the question, types anything but `yes`, or the input ends
- **THEN** nothing SHALL be allowed

#### Scenario: An agent runs it

- **WHEN** an agent runs the command in its shell, with no terminal or with the mark of its session in the environment
- **THEN** the command SHALL refuse, SHALL store nothing, and SHALL say that the user gives a permission in a terminal of their own

#### Scenario: Take back

- **WHEN** the user takes a permission back
- **THEN** the next job that is read from that sender SHALL need the user's yes, and the friendship SHALL stay

#### Scenario: Friend removed and added again

- **WHEN** the user removes an allowed friend and adds it again
- **THEN** no permission SHALL be there

#### Scenario: Another identity at the same address

- **WHEN** an allowed friend is removed, and another identity with the same address becomes a friend
- **THEN** its jobs SHALL need the user's yes

### Requirement: Connect offers the permission

After `heyfleet connect` has made its pairs, also when `heyfleet setup` started it, it SHALL ask once, in a terminal and under the same rules as `heyfleet allow`, whether the connected apps of this computer may start work for each other without a question, when a permission between two of them is missing. It SHALL name the apps and give the same warning. Yes SHALL allow both directions for all names of these apps. Any other answer SHALL allow nothing and leave the pairs connected. Without a terminal, or in an agent's session, it SHALL ask nothing and SHALL print one line that names `heyfleet allow` for the user. The answer to a friend added with the tool SHALL name `heyfleet allow` too.

#### Scenario: Yes for five apps

- **WHEN** five apps are connected, and the user types `yes`
- **THEN** a job between any two of them SHALL count as allowed in advance

#### Scenario: No

- **WHEN** the user presses Enter at that question
- **THEN** the apps SHALL be friends, and nothing SHALL be allowed

#### Scenario: An agent sets heyfleet up

- **WHEN** an agent runs `heyfleet setup` or `heyfleet connect` in its shell
- **THEN** no permission SHALL be asked for or given, and one line SHALL name the command for the user

#### Scenario: Pairs from before the update

- **WHEN** the apps were connected by an older version, and the user runs `heyfleet connect` after the update
- **THEN** it SHALL ask the question, although no pair is new
