## ADDED Requirements

### Requirement: A deleted Orca bot gives up its names

A named Orca chat SHALL hold its name only while its bot is in Orca's list of bot homes. When the running Orca mailroom has found a bot in none of the last 21 good lists (it reads a new list 30 s after the last good one, so at least 10 minutes), it SHALL remove the rows of that bot's named chats from the `orca` identity's store, and a notice for such a name SHALL then follow the usual routing to the fallback. A list that fails, or an answer without a list, SHALL count for nothing and change no row. A bot home that Orca lists SHALL count as listed also when its `bot.json` cannot be read at that moment. All 21 lists SHALL have been asked for after the chat took its name, so a younger name SHALL stay. A closed named chat of a bot that still exists SHALL keep its name and its notices.

#### Scenario: Notice for a chat of a deleted bot

- **WHEN** the Orca bot `gone`, whose chat holds `gone/review`, is deleted, 21 good lists in a row do not have it, and a notice with wake on for `gone/review` waits or arrives
- **THEN** the row of `gone/review` SHALL be removed, and the notice SHALL go to the fallback's Home Chat

#### Scenario: Bot missing for a moment

- **WHEN** a bot is missing from fewer than 21 good lists in a row and is then listed again, or the lists fail in between
- **THEN** its named chats SHALL keep their names, and the count SHALL start again once it is listed

#### Scenario: One short list after a new bot's chat took its name

- **WHEN** the Orca mailroom has read more than 21 good lists without the bot `new`, that bot is made, its chat takes `new/review`, and the next list leaves the bot out
- **THEN** the row of `new/review` SHALL stay

#### Scenario: Closed chat of a bot that exists

- **WHEN** the Orca chat that holds `kb/review` is closed and the bot `kb` is still listed
- **THEN** a notice for `kb/review` SHALL stay with that chat, not go to the fallback

### Requirement: A stopping Orca mailroom ends its delivery

When the Orca mailroom stops, it SHALL start no new delivery, SHALL end the one that is under way by closing its terminal, and SHALL wait for that round to end before it gives up the lease and closes its store. A result that is there already SHALL count as usual. Without one, the outcome SHALL be uncertain: the claim and the attempt stay, one line is logged, and the notice stays unread for the bot's inbox action. The mailroom SHALL wait at most 2 s for Orca to answer about that terminal, and nothing of the round SHALL be written after the lease is given up.

#### Scenario: Orca mailroom stops during a send

- **WHEN** the Orca mailroom stops while a notice for `kb` is being sent as Orca mail and no result is there
- **THEN** the send's terminal SHALL be closed, one line SHALL be logged, the claim SHALL stay, the notice SHALL stay unread, no other notice SHALL be sent, and only then SHALL the lease be free

#### Scenario: Orca dies during a send

- **WHEN** Orca or the plugin's worker dies while a notice is being sent, so that nothing reads from or writes to the mailroom any more
- **THEN** the mailroom SHALL end by itself with the lease free, the file with the notice's text removed, the claim kept and the notice unread
