## ADDED Requirements

### Requirement: A card says what its side takes

Each published card SHALL say, beside its signed bytes, whether its side takes long texts and whether it takes jobs, which means that its chats are told what a job is and that it takes an `end`. A version that does not know this SHALL take the card as any other. A side SHALL use what the newest stored card with the friend's current code says; when it says nothing, or no card is stored, the friend SHALL count as a version that takes 500 characters and no jobs. A job of any length to a friend that does not say that it takes jobs SHALL still go out, and when it was published the answer of `send` SHALL add one line: as far as Heyfleet knows, that version starts work only through an issue or pull request that the message links, and reports no end. An unknown word SHALL count for nothing. After an update or a step back to an older version, the next card SHALL correct it, and an updated mailroom SHALL publish its card at its start. This SHALL grant nothing: it decides only what is sent to that friend and what `send` and `heyfleet log` say.

#### Scenario: An older version gets the new card

- **WHEN** version 0.5.2 reads a card that says what its side takes
- **THEN** it SHALL store the card, and messages SHALL flow as before

#### Scenario: The friend was updated

- **WHEN** a friend updates Heyfleet and opens the app, and this side's mailroom has read the new card
- **THEN** `send` SHALL take a text over 500 characters for that friend

#### Scenario: The older version here read the friend's card first

- **WHEN** version 0.5.2 on this side stored the new card of an updated friend, then this side is updated too, and its mailroom runs
- **THEN** the mailroom SHALL read the directory again, and `send` SHALL then take a text over 500 characters for that friend, without waiting for the friend's next card

#### Scenario: A short job to an older version

- **WHEN** an agent sends a job of 300 characters without a link to a friend with version 0.5.2
- **THEN** it SHALL be published, and `send` SHALL add the line that this version starts work only through a link and reports no end; for a notice for information it SHALL NOT

#### Scenario: Connected but never opened

- **WHEN** two apps were made friends by `heyfleet connect`, one of them has not run its mailroom yet, and the other sends it 501 characters
- **THEN** `send` SHALL answer "not sent" and say to open the app there

### Requirement: Permission in advance is the user's

A user SHALL be able to allow a friend in advance, so that its jobs start without a question. Nothing SHALL be allowed by default, whoever the friend is. A permission SHALL name a sender, which is the app of one friend with every name in it, and a receiver, which is one app of this computer or one name in it. A single name of the sender SHALL be refused, because the sending app does not check it. Permissions SHALL be kept in the receiving app's store only, and the list itself SHALL never be sent to anyone; an encrypted `end` tells only the job's sender whether that job was allowed in advance and since when. It belongs to the friend's identity and not to the address. It SHALL stay when the friend's new keys are confirmed, and SHALL end when the friend is removed, also when a program of an older version removes it; a new add SHALL NOT bring it back. One exception: when the clock was set back between the permission and a removal by an older version, the permission counts again after a new add; `heyfleet allow` SHALL then list it, and the user can take it back.

`heyfleet allow` SHALL list all permissions of this computer, each with its date and the command that takes it back; give one; and take one back with `--remove`. Taking back SHALL need no question, and when a wider permission still covers the sender, the answer SHALL name it. Giving SHALL be refused when no friend, or more than one, holds the address.

Before a permission is given, the command SHALL say in plain words: which sender and which receiver it covers; that texts from this sender will start work without a question; that this also holds when the sender was misled by something it read; that Heyfleet does not check what a text asks for; that what the app itself asks for stays as it is; and how to list and take back. It SHALL say that every chat of the sending app is meant. When the receiver is one name, it SHALL say that the name goes to the chat that asked for it last, except in Orca, where a name is a bot. It SHALL then ask, and only the typed word `yes` SHALL count.

Only the user SHALL give a permission. No tool SHALL do it. The command SHALL refuse to give one, and SHALL change nothing, when its input or its output is no terminal or when it finds that an agent's session runs it; it SHALL then say to open a terminal of one's own. It SHALL have no option that skips the question. Each giving and taking back SHALL be recorded with its time. The README SHALL say that this is a guard and no lock against an agent that may run any command as the user.

#### Scenario: Give and list

- **WHEN** the user runs `heyfleet allow sam/macbook/codex --to claude-code/web` in a terminal, reads the warning and types `yes`
- **THEN** `heyfleet allow` SHALL list that permission with its date, and jobs from every chat of that app that go to a chat holding `web` SHALL count as allowed, and those that go to a chat holding another name SHALL NOT

#### Scenario: One name of the sender

- **WHEN** the user runs `heyfleet allow sam/macbook/codex/kb --to claude-code`
- **THEN** the command SHALL refuse, allow nothing, and say that a sender is a whole app and why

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

#### Scenario: Removed by an older version

- **WHEN** a program of version 0.5.2 that still runs removes an allowed friend, with a clock that was not set back since the permission, and the friend is added again
- **THEN** its jobs SHALL need the user's yes, and `heyfleet allow` SHALL NOT list the old permission

#### Scenario: Another identity at the same address

- **WHEN** an allowed friend is removed, and another identity with the same address becomes a friend
- **THEN** its jobs SHALL need the user's yes

### Requirement: Connect offers the permission

After `heyfleet connect` has made its pairs, also when `heyfleet setup` started it, it SHALL ask once, in a terminal and under the same rules as `heyfleet allow`, whether connected apps of this computer may start work for each other without a question. The question SHALL cover only pairs of friends that have no permission in either direction and that the user never decided on. The user has decided on a pair by answering this question, or by giving or taking back a permission for it. An input that ends SHALL NOT count as an answer. With no such pair it SHALL ask nothing. It SHALL name the apps, or the pairs when it does not cover all of them, and give the same warning. Yes SHALL allow both directions for all names of these apps. Any other answer SHALL allow nothing, leave the pairs connected, and name `heyfleet allow` for later. Without a terminal, or in an agent's session, it SHALL ask nothing and SHALL print one line that names the command for the user. The answer to a friend added with the tool SHALL name `heyfleet allow` too.

#### Scenario: Yes for five apps

- **WHEN** five apps are connected, and the user types `yes`
- **THEN** a job between any two of them SHALL count as allowed in advance

#### Scenario: No

- **WHEN** the user presses Enter at that question, and runs `heyfleet connect` again later
- **THEN** the apps SHALL be friends, nothing SHALL be allowed, and the second run SHALL NOT ask

#### Scenario: Taken back, then connect

- **WHEN** the user takes back a permission between two apps, and then runs `heyfleet connect`, or sets up another app and connects it
- **THEN** the question SHALL NOT cover that pair, and a yes for the new app SHALL NOT give it back

#### Scenario: Allowed for one name only

- **WHEN** the user has allowed one app for one name of another, and runs `heyfleet connect`
- **THEN** the question SHALL NOT cover that pair, and the permission SHALL stay as narrow as it is

#### Scenario: An agent sets Heyfleet up

- **WHEN** an agent runs `heyfleet setup` or `heyfleet connect` in its shell
- **THEN** no permission SHALL be asked for or given, and one line SHALL name the command for the user

#### Scenario: Pairs from before the update

- **WHEN** the apps were connected by an older version, and the user runs `heyfleet connect` after the update
- **THEN** it SHALL ask the question, although no pair is new
