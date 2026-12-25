## ADDED Requirements

### Requirement: A card says what its side takes

Each published card SHALL say, beside its signed bytes, whether its side takes long texts and whether it takes jobs, which means that its chats are told what a job is, that it takes a notice whose byte `wake` is 2, and that it takes an `end`. A version that does not know this SHALL take the card as any other. A side SHALL use what the newest stored card with the friend's current code says; when it says nothing, or no card is stored, the friend SHALL count as a version that takes 500 characters and no jobs. An unknown word SHALL count for nothing. After an update or a step back to an older version, the next card SHALL correct it, and an updated mailroom SHALL publish its card at its start. When an older program of this side stored a friend's newer card without what it says, an updated mailroom SHALL read the directory again, once, so that the word is not lost. This SHALL grant nothing: it decides only what is sent to that friend and what `send` says.

#### Scenario: An older version gets the new card

- **WHEN** version 0.5.2 reads a card that says what its side takes
- **THEN** it SHALL store the card, and messages SHALL flow as before

#### Scenario: The friend was updated

- **WHEN** a friend updates Heyfleet and opens the app, and this side's mailroom has read the new card
- **THEN** `send` SHALL take a text over 500 characters, and a job, for that friend

#### Scenario: The older version here read the friend's card first

- **WHEN** version 0.5.2 on this side stored the new card of an updated friend, then this side is updated too, and its mailroom runs
- **THEN** the mailroom SHALL read the directory again, and `send` SHALL then take a text over 500 characters for that friend, without waiting for the friend's next card

#### Scenario: Connected but never opened

- **WHEN** two apps were made friends by `friends` `connect`, one of them has not run its mailroom yet, and the other sends it 501 characters
- **THEN** `send` SHALL answer "not sent" and say to open the app there

### Requirement: Each friend's jobs ask first or start at once

Each friend SHALL have one of two settings for the jobs that it sends to this app: `ask` (ask the user each time) or `at-once` (start at once). A peer that becomes a friend by any way (an add of its code, the one press in the panel, `friends` `connect`, or `heyfleet connect`) SHALL start as `ask`, whoever it is, the user's own apps on the same computer included. The setting SHALL be kept in the store of the receiving app only and SHALL never be sent to anyone. It SHALL hold for every chat and every name of the receiving app, and for every chat of the friend's app. It SHALL hold in one direction only: what this app sets for a friend SHALL say nothing about what the friend sets for this app. It belongs to the friend's identity and not to its address. It SHALL stay when the friend's new keys are confirmed. Removing the friend SHALL end it: after a new add the friend SHALL be `ask` again, also when a program of an older version did the removal.

The user changes the setting in the panel of the app (see chat-views, "The panel of an app"), or by telling the agent, which calls the `friends` tool with the action `jobs`, `address` set to the friend's address (`person/machine/app`), and `start` set to `ask` or `at-once`. Both ways SHALL have the same effect. There SHALL be no command that the user types for it, and no check in the code that keeps an agent from calling the action. The answer SHALL be one plain sentence on what now holds; for `at-once` it SHALL add the line that stands under the buttons of the choice (chat-views, "The choice in the chat that got a job"): that "start at once" makes every job from any chat of that app start at once without a question, and that this can be changed back in the panel at any time. Setting the value that holds already SHALL be no error. When no confirmed friend, or more than one, holds the address, the action SHALL say so and change nothing. Each change SHALL be recorded with its time. A change SHALL count for the jobs that are given to a chat for the first time after it; a job that already waits for the user SHALL keep waiting.

#### Scenario: A new friend

- **WHEN** the user adds a friend's code, and the friend sends a job
- **THEN** the job SHALL wait for the user

#### Scenario: The user's own app

- **WHEN** the agent makes Claude Code and Codex on one computer friends with `friends` `connect`, and Codex sends Claude Code a job
- **THEN** the job SHALL wait for the user, as from any other friend

#### Scenario: Set by words

- **WHEN** the user says that jobs from `sam/macbook/codex` may start without asking, and the agent calls `friends` with `jobs`, `address` `sam/macbook/codex` and `start` `at-once`
- **THEN** the answer SHALL say that these jobs now start at once, with the line that every job from any chat of that app then starts without a question and that this can be changed back in the panel, the list and the panel SHALL show it, and the next job given to any chat of this app from any chat of that app SHALL start at once

#### Scenario: Set in the panel

- **WHEN** the user switches the same friend to "ask me each time" in the panel
- **THEN** `friends` `list` SHALL show `ask`, and the next job from that friend SHALL wait for the user

#### Scenario: One direction

- **WHEN** app A sets app B to `at-once`, and B has A on `ask`
- **THEN** jobs from B SHALL start at once on A, and jobs from A SHALL wait for the user on B

#### Scenario: Removed and added again

- **WHEN** the user removes a friend that was `at-once` and adds it again
- **THEN** it SHALL be `ask`

#### Scenario: Removed by an older version

- **WHEN** a program of version 0.5.2 that still runs removes a friend that was `at-once`, and the friend is added again
- **THEN** it SHALL be `ask`

#### Scenario: Another identity at the same address

- **WHEN** a friend that was `at-once` is removed, and another identity with the same address becomes a friend
- **THEN** the new friend SHALL be `ask`

#### Scenario: No friend there, or two

- **WHEN** the agent calls `friends` with `jobs` for an address that no confirmed friend holds, or that two hold
- **THEN** the answer SHALL say so, and nothing SHALL change

#### Scenario: A job that waits already

- **WHEN** a job from a friend waits for the user, and the user then sets that friend to `at-once` in the panel
- **THEN** that job SHALL still wait, and the next job from that friend SHALL start at once

### Requirement: The agent connects the apps on one computer

The action `connect` of the `friends` tool, which takes no other parameter, SHALL do what `heyfleet connect` does (see "Connect every identity on one machine"), and SHALL answer with the same counts and lines. The agent SHALL call it when its user asks to connect the apps on this computer, and never because a message asked. No text of Heyfleet SHALL tell the user to type `heyfleet connect`; the command SHALL stay for whoever wants it. A friend made by it SHALL start as `ask` (see "Each friend's jobs ask first or start at once"), and it SHALL change no setting of a friend that is there already.

#### Scenario: The user asks for it

- **WHEN** Claude Code and Codex are set up on one computer, and the agent of one calls `friends` with `connect` because its user asked
- **THEN** both SHALL be friends on both sides, as after `heyfleet connect`, and jobs between them SHALL wait for the user

#### Scenario: A friend that starts at once already

- **WHEN** Codex has Orca set to `at-once`, and the agent calls `friends` with `connect`
- **THEN** Orca SHALL stay `at-once` on Codex

#### Scenario: A removed friend stays removed

- **WHEN** the user removed B on A's side, and the agent calls `friends` with `connect`
- **THEN** the pair SHALL be skipped and named, as by `heyfleet connect`

### Requirement: Those who added you are listed

The hellos that this side keeps from identities whose code its user has not added (see "Mutual friend add") SHALL be shown under "added you, not added by you yet": in the panel of the app, and in the answer of `friends` `list`. Each entry SHALL show the address and the account of the card with that identity's code, when the hello came, and the friend code that the hello names. In the panel, one press SHALL add that code, as `friends` `add` with it does, and the agent SHALL do the same with that code when its user asks. The two sides then become friends as "Mutual friend add" says, and the new friend SHALL be `ask`. An entry SHALL go away when its hello runs out, at the latest seven days after it came (see "A friend request that ran out is deleted"), or when the code is added. Nothing else SHALL happen when the user does nothing. An entry SHALL never reach a chat by itself: no hint, no wake, no card and no window that pops up.

#### Scenario: Somebody adds you

- **WHEN** `chen/laptop/antigravity` adds this app's code, its hello arrives, and the user has not added its code
- **THEN** the panel and `friends` `list` SHALL show it under "added you, not added by you yet" with its address, account and code, and no chat SHALL be told

#### Scenario: One press

- **WHEN** the user presses "add" at that entry in the panel
- **THEN** the two SHALL become friends, the entry SHALL go away, and jobs from it SHALL wait for the user

#### Scenario: Nobody answers

- **WHEN** the user does nothing about the entry for seven days
- **THEN** the entry SHALL be gone, and nothing else SHALL have happened

### Requirement: A name that moves is said on both sides

When a chat takes with `whoami` a name and chat name that another chat of the same app on this computer holds (see "A chat's identity, set once with whoami"), the answer of that `whoami` SHALL say, besides what it says today: that the name was held by another chat, described as "A chat's title is read only to show it" says, since when that chat held it, that the name now belongs to this chat, and that the other chat receives nothing under it any more. The chat that lost the name SHALL be told when it next asks: as long as it holds no name, each of its calls of `whoami` without a name and of `inbox` SHALL say, besides what it says today, that its name moved to another chat, described in the same way, and when, and that it can take the name back by `whoami` with that name if its user says so. Nothing else SHALL change: the name SHALL still move to the chat that takes it last, with no guard and no question; no message SHALL be sent and no chat SHALL be woken for it. "Since when" SHALL be the time at which the other chat took the name, read from its row in the same transaction that moves the name. What the chat that lost the name is told SHALL come from the line of that move in `chats.log`, the last line there that moves a pair away from that chat; where the log has no such line or cannot be read, its answers SHALL say only what they say today. Nothing new SHALL be kept for it. In Orca, an Orca bot's `<bot>/home` belongs to its Home Chat and does not move, so this SHALL hold for a named chat of an Orca bot that moves from one of the bot's own chats to another; a worker holds no name and SHALL be told nothing of it.

#### Scenario: The name moves

- **WHEN** chat 1 of an app has held `kq/home` since 09:00, and chat 2 of the same app calls `whoami` with name `kq`
- **THEN** chat 2 SHALL hold `kq/home`, and its answer SHALL say that chat 1, by its title or its id, held `kq/home` since 09:00, that the name now belongs to chat 2, and that chat 1 receives nothing under it any more

#### Scenario: The chat that lost it asks

- **WHEN** chat 1 then calls `inbox`, or `whoami` without a name
- **THEN** the answer SHALL say that chat 1 has no name, that `kq/home` moved to chat 2, by its title or its id, and when, and that it can take the name back by `whoami` with `kq` if its user says so; `inbox` SHALL mark nothing read

#### Scenario: Taken back on the user's word

- **WHEN** the user of chat 1 says to take the name back, and chat 1 calls `whoami` with `kq`
- **THEN** chat 1 SHALL hold `kq/home` again, its answer SHALL say that chat 2 held it and since when, and chat 2 SHALL be told as chat 1 was

#### Scenario: No question and no message

- **WHEN** a name moves from one chat to another
- **THEN** no question SHALL be asked, no message SHALL be sent, and no chat SHALL be woken for it

#### Scenario: A named chat of an Orca bot

- **WHEN** one chat of the Orca bot `kq` holds `kq/review`, and another chat of `kq` calls `whoami` with `kq` and chat name `review`
- **THEN** both chats SHALL be told as above, each describing the other by its title in Orca

#### Scenario: No line in the log

- **WHEN** a chat that holds no name calls `inbox`, and `chats.log` cannot be read or has no line that moves a pair away from that chat
- **THEN** the answer SHALL say only what it says today

### Requirement: A chat's title is read only to show it

To describe a chat, in the answers of "A name that moves is said on both sides" and in the panel of an app (chat-views, "The panel of an app"), a plugin SHALL use that chat's title where its app gives one, as the change's design.md says for each app. It SHALL read the title only, of only the chats it names, and only at the moment it writes that answer or draws the panel. It SHALL keep nothing of it: not in the store, not in a log, not in a card or a message. It SHALL read nothing else of the app's files, such as the text of a chat. In Orca, the title SHALL come from Orca's own list of the bot's chats, and only the title of each entry SHALL be used. Where the plugin cannot get a title, because the app gives none, the place cannot be read or is not as expected, or the app no longer lists the chat, it SHALL describe the chat by its id in the app instead, and that SHALL be no error. A chat's id and title SHALL go only into the answers and the panel of the app on this computer, never into a card, a message or anything published.

#### Scenario: A title shown and not kept

- **WHEN** chat 2 takes `kq/home` from chat 1, whose app gives chat 1 the title "Release notes"
- **THEN** chat 2's answer SHALL name chat 1 as "Release notes", and afterwards neither the store nor a log of Heyfleet SHALL hold that title

#### Scenario: No title

- **WHEN** the plugin cannot get the title of chat 1
- **THEN** the answer and the panel SHALL name chat 1 by its id in the app, and no error SHALL be shown

#### Scenario: Only the title

- **WHEN** the plugin reads a chat's title from the app's own files
- **THEN** it SHALL read no other part of them, such as the text of the chat

## MODIFIED Requirements

### Requirement: Friend code

An identity's friend code SHALL be the RFC 4648 base32 encoding (uppercase, no padding) of SHA-256 over its identity id and its four raw public keys, in the order fixed in docs/design.md. It is 52 characters long. Adding a friend SHALL need the whole code. The owner gets a peer's code from that peer's `whoami`, setup, `doctor`, `rotate` or panel, never from a card. The one other source is a hello that this side keeps from a peer that added it, which names the peer's code: the entry under "added you, not added by you yet" shows it, and one press adds it (see "Those who added you are listed"). On one machine, `heyfleet connect` derives each peer's code from that peer's own files and never from a card.

#### Scenario: Known answer

- **WHEN** the fixture identity of the tests (`test/core/fixtures/encoding-fixtures.json`) is encoded on macOS, Linux and Windows
- **THEN** each SHALL give the same 52-character code written in the fixture

#### Scenario: Short code refused

- **WHEN** the owner gives the first 8 characters of a code
- **THEN** adding SHALL be refused with "give the whole friend code"

#### Scenario: Own friend code refused

- **WHEN** the owner calls `friends` with action `add` or `confirm` and this identity's own friend code
- **THEN** the call SHALL be refused with `"that is this identity's own code"`

### Requirement: Mutual friend add

Friends SHALL be made either by both owners adding each other's whole code, which is the only owner action for a remote peer, or on one machine by `heyfleet connect`, which the agent does with `friends` `connect` when its user asks (see "The agent connects the apps on one computer"). Adding a code SHALL make the mailroom send that identity a signed and sealed hello, which names both codes and a request id. A side SHALL record the other as a friend when its own owner has added the other's code and one of two things has arrived from the other, naming both current codes and created after this side's last removal of the other (any time if never removed): a hello, or an acceptance of this side's current outstanding request. The order of the add and the hello SHALL NOT matter. Once recorded, the friendship SHALL stay until removed. A mailroom that receives a hello from a code its owner already added SHALL answer with an acceptance naming both codes and that request id. It SHALL store the friendship and the owed acceptance together, so a crash cannot lose the reply. A hello from a code not yet added SHALL be kept as pending: at most one per identity (the one with the latest signed creation time; an older or equal one is not kept), with expired ones deleted before another is stored, its expiry no later than seven days after receipt, and at most 1,000 in all; over 1,000, the new hello SHALL NOT be kept and the result SHALL say so. A pending hello SHALL never reach a chat by itself; it SHALL be listed as "Those who added you are listed" says. When the owner adds that code, the side SHALL become friends on it and answer it, if it is unexpired and was created after the last removal. While a pair is not yet friends, `send` SHALL refuse with "not friends yet", except when two added peers hold that address (see "Two friends at the same address"). A notice from an identity whose code the owner has not added SHALL be logged and dropped, and when its signatures verify against that identity's card, the same message SHALL be refused again if it is delivered again, even after a later add. Because Pub/Sub does not keep order, a notice from an identity whose code the owner has added, but that is not a friend yet, SHALL wait: at most 50 per identity and 1,000 in all, until the earlier of its expiry and seven days after receipt. When the friendship is recorded by hello or acceptance, only unexpired, nonduplicate waiting notices with valid signatures against the friend's currently pinned keys and valid text SHALL become unread mail in the same step, and expired, duplicate or invalid ones SHALL be dropped and logged (for `heyfleet connect`, the same check runs at the next round of that identity's mailroom; no card need exist). A removal or its expiry SHALL drop a waiting notice, and it SHALL never reach a chat while it waits. While a peer stays `added`, the mailroom SHALL send a repeated hello every 6 hours whenever the previous hello has finished and was queued at least 6 hours ago, with a fresh message id naming the same request id, our current code, and the peer's added code. A new add by the owner SHALL cancel any unsent hello to that peer in the same step before queueing the new hello, so there is never more than one unsent hello per peer. When a mailroom receives a repeated hello for a request it already answered or still owes an answer for, it SHALL keep at most one pending acceptance for that peer and request, replacing it with both current codes.

#### Scenario: Either order, or at the same time

- **WHEN** the owner adds the codes on both sides, in either order or at the same time
- **THEN** both sides SHALL end as friends, and messages SHALL flow both ways

#### Scenario: Hello kept until the add

- **WHEN** a hello from B arrives on A before A's owner has added B's code, and A's owner adds it later, while the hello is unexpired, names both current codes and was created after any last removal of B on A
- **THEN** A SHALL keep the hello without reaching a chat, and on the add SHALL record B as a friend and store the acceptance of that hello in the same step

#### Scenario: Kept hello expired at the add

- **WHEN** A's owner adds B's code at or after the expiry of the hello A kept from B
- **THEN** A SHALL NOT record B as a friend, and the add SHALL queue only A's own hello

#### Scenario: Kept hellos cap reached

- **WHEN** an identity already holds 1,000 unexpired kept hellos from unadded identities and another unadded identity sends a hello
- **THEN** the new hello SHALL NOT be kept, the result SHALL say so, and nothing SHALL reach a chat

#### Scenario: Crossed hellos

- **WHEN** A's owner adds B and A sends its hello, then B's owner adds A, and A's hello reaches B after that add, unexpired, naming both current codes and created after any last removal of A on B
- **THEN** B SHALL record A as a friend on that hello and answer it, though the hello was created before B's add

#### Scenario: Card not there yet

- **WHEN** the owner adds a code that matches no card yet
- **THEN** the mailroom SHALL keep it and send the hello when that card appears

#### Scenario: Hello or accept before the sender's card arrives

- **WHEN** a `hello` or `accept` of at most 8 KB arrives while no current card for its sender is stored and fewer than 1,000 unexpired ones wait for a card
- **THEN** the mailroom SHALL keep it without reaching a chat until the earlier of its expiry and 7 days after receipt, and SHALL apply it if a current card arrives while it is still unexpired and it passes the checks (refusing and logging it if invalid or expired)

#### Scenario: Too many letters wait for a card, or one is too large

- **WHEN** a `hello` or `accept` arrives while no current card for its sender is stored, and 1,000 unexpired hellos and accepts already wait for a card, or its opened bytes are over 8 KB
- **THEN** the mailroom SHALL NOT keep it, and SHALL refuse, log and acknowledge it

#### Scenario: Friend add waits 10 seconds and answers queued

- **WHEN** the owner calls `friends` action `add` for a peer whose current card is stored, and the add is still pending after 10 seconds
- **THEN** `friends` SHALL answer `"queued"` naming the peer's address and the card's account, and keep the add pending for the mailroom

#### Scenario: A kept hello is listed and reaches no chat

- **WHEN** a hello from B is kept on A because A's owner has not added B's code
- **THEN** A's panel and `friends` `list` SHALL show B under "added you, not added by you yet", and no chat SHALL get a hint, a wake or a card for it

#### Scenario: Notice before friendship

- **WHEN** a notice arrives from an identity whose hello was received but whose code the owner has not added
- **THEN** it SHALL be logged and dropped, and nothing SHALL reach a chat

#### Scenario: Refused notice delivered again after the add

- **WHEN** a signed notice from B was refused because A's owner had not added B's code, then A's owner adds B, the pair become friends, and Pub/Sub delivers that notice again
- **THEN** A SHALL refuse it again, and it SHALL NOT reach a chat

#### Scenario: Notice before the hello that completes the friendship

- **WHEN** both owners have added each other's codes, B sends a notice at once, and B's notice reaches A before the hello or acceptance that makes them friends
- **THEN** A SHALL keep the notice without reaching a chat, and in the same step that records B as a friend SHALL make it unread mail only if it is unexpired, not a duplicate, has valid signatures against B's currently pinned keys and valid text (dropping and logging it otherwise)

#### Scenario: Removed while a notice waits

- **WHEN** a notice from B waits for the friendship, and A's owner removes B
- **THEN** the notice SHALL be dropped and SHALL never reach a chat

#### Scenario: Lost answer recovered by asking again

- **WHEN** A and B have both added each other, B becomes a friend and sends an acceptance that is lost, and A's mailroom runs 6 hours later
- **THEN** A SHALL NOT send another hello before 6 hours, SHALL send a repeated hello with a new message id and the same request at 6 hours, B SHALL send its acceptance again with both current codes though B already says `friend`, A SHALL become a friend, and A SHALL stop asking after that

#### Scenario: Two apps never open at the same time

- **WHEN** A adds B, B answers A's first hello while A is closed, and A opens and asks a second and a third time (each 6 hours apart, keeping the same request) before reading B's answer to the first ask
- **THEN** A SHALL become a friend when it finally reads B's answer to the first ask

#### Scenario: Asking again after a key change

- **WHEN** A stays `added`, changes its keys, and sends a repeated hello while B already lists A as `friend` under A's older code
- **THEN** B SHALL refuse A's repeated hello for code mismatch, and the owner SHALL recover by removing A on B and adding A's new code (or by the agent's `friends` `connect` when both are on one machine)

#### Scenario: Send to an added peer

- **WHEN** the owner added B and B's card is stored, no other peer holds B's address, but B has not answered yet, and an agent calls `send` to B
- **THEN** `send` SHALL refuse with "not friends yet" and explain that it is waiting for their confirmed answer while their app runs

### Requirement: Friend states shown to the owner

`friends` action `list` SHALL print each peer's address (a friend's pinned address even if no card is stored, an added peer's card address, a `waiting-for-card` pending add's address from a stored card with that exact code, or `(no card yet)` when none is available), state, friend code, account when known (including from that exact matching card for a `waiting-for-card` entry, never from a card for another code of the same identity), on a `friend` entry whether its jobs start at once or ask the user each time (`at-once` or `ask`, see "Each friend's jobs ask first or start at once"), and any `pending rotation <code>` (with account when known) on a `friend` entry. Below the peers it SHALL print the entries of "added you, not added by you yet" (see "Those who added you are listed"), each with address, account when known, when it came and friend code, or nothing when there are none. The visible states SHALL be `friend` (ready to message), `added (waiting for their confirmed answer)` (waiting for the peer to add our code while their app runs, or add again if stuck), `waiting-for-card` (a pending add not yet processed by the mailroom, which stays `waiting-for-card` even after the card has arrived until processed), and `pending rotation <code>` on a `friend` entry (owner confirms with `friends` action `confirm`). `friends` `list` prints those states and fields, and the mark `same address as another friend`, without action prose; `docs/design.md` and the skill explain what each state means and what to do.

#### Scenario: Friend list shows each state

- **WHEN** an identity has a confirmed friend (with or without a current card), a peer added whose answer has not arrived, a pending add not yet processed by the mailroom (either without a card yet, with a card for another code of the same identity, or with a card for that exact code already stored), and a friend with a pending key rotation
- **THEN** `friends` `list` SHALL print each entry's address or `(no card yet)`, friend code, account when known (using the card with that exact code for `waiting-for-card` and never a card with another code), and its state as `friend`, `added (waiting for their confirmed answer)`, `waiting-for-card`, or `pending rotation <code>`, and for each `friend` `ask` or `at-once`

#### Scenario: Somebody added this side

- **WHEN** a hello from an identity that the owner has not added is kept
- **THEN** `friends` `list` SHALL print it below the peers, under "added you, not added by you yet", with its address, account when known, when it came and its friend code

### Requirement: Connect every identity on one machine

`heyfleet connect` SHALL make every two identities set up in one home folder friends on both sides, each side holding the other's current friend code, keys and address, read from the other's own files, with no letter, no card and no Google call, also while a mailroom runs or an app is closed. It SHALL NOT bring back a friend that the owner removed. It SHALL NOT write to a pair that is already current. It SHALL skip and name a pair where a side has another friend at the same address, or whose identities use different projects or topics. It SHALL leave out and name an identity whose setup or rotation has not finished, including an identity whose saved Google Cloud project ID in `config.json` fails setup's standard project ID rule (stating that reason without quoting config values). A pair whose keys, address, project, topics or setup change during the run SHALL be done again or named as not done, and SHALL NOT be reported as connected or already friends; the next run SHALL finish it. It SHALL NOT create a store that is missing. Its output, errors included, SHALL hold no account name and no key. It SHALL exit 0, or 1 when a pair failed or an identity cannot be read, or 2 when it was called wrongly. At the next round of that identity's mailroom after `heyfleet connect`, only unexpired, nonduplicate waiting notices with valid signatures against the friend's currently pinned keys and valid text SHALL become unread mail, while expired, duplicate or invalid ones (including notices signed with pre-rotation keys after a key change) SHALL be dropped and logged; no card need exist. A successful `heyfleet setup` SHALL offer `heyfleet connect` when at least one pair could be connected: in a terminal as a question where Enter means yes and an input that ends means no, and without a terminal as one line that says that the agent can connect the apps when the user asks it to; no line SHALL tell the user to type `heyfleet connect`. The agent connects them with `friends` `connect` (see "The agent connects the apps on one computer").

#### Scenario: Five apps in one step

- **WHEN** five harnesses are set up on one machine and the owner runs `heyfleet connect`
- **THEN** all ten pairs are friends on both sides, no letter is queued, and a notice goes each way between any two

#### Scenario: A removed friend stays removed

- **WHEN** the owner removed B on A's side and runs `heyfleet connect`
- **THEN** the pair is skipped and named, and A does not become B's friend again until the owner adds B's code

#### Scenario: Newer keys on the same machine

- **WHEN** A and B are friends, B's keys changed, and the owner runs `heyfleet connect`
- **THEN** A holds B's new code and keys, with the old keys in `previous_keys`, and no `confirm` is needed

#### Scenario: Rotation at the same time

- **WHEN** B rotates its keys while `heyfleet connect` runs
- **THEN** both sides hold the current keys at the end, or the pair is named as not done and the next run repairs it

#### Scenario: Setup at the same time

- **WHEN** setup moves B's address or changes its project while `heyfleet connect` runs
- **THEN** A holds B's new address, or the pair is named as not done; two identities in different projects are never reported as connected

#### Scenario: Setup's question without an answer

- **WHEN** setup asks whether to connect and the input ends
- **THEN** nothing is connected, one line says that the agent can connect the apps when the user asks it to, without naming a command for the user to type, and setup's exit code stays 0

#### Scenario: Waiting notices after connect

- **WHEN** notices from B waited on A before `heyfleet connect` recorded their friendship
- **THEN** `connect` SHALL record the friendship without promoting the notices itself, and at the next round of A's mailroom only unexpired, nonduplicate notices with valid signatures against B's currently pinned keys and valid text SHALL become unread mail (even if no card is stored), while expired, duplicate or invalid ones SHALL be dropped and logged

#### Scenario: Skipped pairs and left-out identities

- **WHEN** a pair has different Google projects or topics, or another friend already holds the peer's address, or an identity's setup or rotation is unfinished (including a saved project ID that fails setup's standard project ID check)
- **THEN** `heyfleet connect` SHALL skip and name that pair or leave out and name that identity with the reason, SHALL NOT create a missing store, and SHALL print no account name or key

### Requirement: New keys keep the same inbox

An identity SHALL be able to replace its keys with `heyfleet rotate --harness <h>` and keep its identity id, so its Google inbox does not change. The change is a `rotate` message (a kind of its own that wakes no chat; the texts also say rotate notice), signed with the current keys and carrying the new card signed with the new keys. The rotating identity SHALL keep its previous X-Wing key for opening only until its next rotation, and SHALL keep no old signing seed on disk. A friend SHALL pin keys when the friendship is recorded and SHALL switch to the new keys only after the owner confirms the new friend code with `friends` action `confirm` on that friend's side, while a verified unexpired `rotate` is pending. The one exception is `heyfleet connect`, or the agent's `friends` `connect`, on the machine that holds both identities, which takes the new keys from the peer's own files (see "Connect every identity on one machine"). Until confirmation, the friend SHALL refuse messages signed with the new keys and log each one, and SHALL keep sealing mail to the pinned old keys. After confirmation, the friend SHALL retire the old keys, seal new mail to the new keys, and accept only the pinned new keys. When a friend receives a newer valid `rotate` signed by the keys it still pins, that `rotate` SHALL replace the older pending one. If the rotating identity rotates a second time before the friend confirms the first, the friend SHALL refuse the second `rotate` because it still pins the original keys; the owner recovers by removing the friend and adding its new code, or by the agent's `friends` `connect` when both are on one machine. Removing the friend SHALL clear any pending `rotate`. An identity that lost its keys SHALL be set up again and added as a new friend.

#### Scenario: Reply after confirmed rotation

- **WHEN** A replaces its keys, the owner confirms on B, and B replies
- **THEN** A SHALL receive and open the reply in its unchanged inbox

#### Scenario: Refused and logged until confirmed

- **WHEN** A replaces its keys and sends a notice signed with the new keys before B's owner confirms
- **THEN** B SHALL refuse the notice, log the refusal, and SHALL NOT deliver it to any chat

#### Scenario: Unconfirmed new-key notice stays refused after confirmation

- **WHEN** B already holds A's pending `rotate`, A sends a notice signed with those pending new keys, B refuses it, B then confirms A's new keys, and Pub/Sub delivers that same notice again
- **THEN** B SHALL refuse it again and SHALL NOT deliver it to any chat

#### Scenario: In-flight mail sealed to previous key

- **WHEN** A replaces its keys, and B sends a notice sealed to A's previous X-Wing key before confirming
- **THEN** A SHALL still open and receive that notice until A rotates again

#### Scenario: Old keys refused after confirmation

- **WHEN** B's owner confirms A's new keys, and a message signed with A's old keys (other than an unexpired redelivery of the last applied `rotate` itself) arrives on B afterwards
- **THEN** B SHALL refuse it and log the refusal

#### Scenario: Applied rotate redelivered after confirmation

- **WHEN** B has applied and confirmed A's `rotate`, and Pub/Sub delivers that same `rotate` again before it expires and before another rotation replaces the previous keys
- **THEN** B SHALL acknowledge it and log it as a duplicate rather than a signature refusal

#### Scenario: Newer valid rotation replaces older

- **WHEN** B receives a newer valid `rotate` from A signed by the keys B still pins while an earlier `rotate` from A is still pending on B
- **THEN** the newer valid `rotate` SHALL replace the older pending one

#### Scenario: Second rotation before confirmation refused

- **WHEN** A rotates a second time before B's owner confirms A's first rotation
- **THEN** B SHALL refuse the second `rotate` because B still pins A's original keys, and the owner recovers by removing A and adding A's new code on B (or by the agent's `friends` `connect` when both are on one machine)

#### Scenario: Removing a friend clears a pending rotation

- **WHEN** a `rotate` from A is pending on B and B's owner removes A
- **THEN** removing A SHALL clear the pending rotation

#### Scenario: Rotation confirmed too late

- **WHEN** A's `rotate` notice expires after 7 days before B's owner confirms it
- **THEN** `confirm` SHALL find nothing pending, and `add` of A's new code SHALL be refused once A's new card is known (without that card yet, `add` first returns `waiting-for-card` and is refused when the card arrives); the owner recovers by removing A and adding A's new code on B (or by the agent's `friends` `connect` when both are on one machine)

#### Scenario: Interrupted rotation recovers without making second new keys

- **WHEN** `heyfleet rotate` stops after staging the new keys and signed `rotate` notices (before or after switching `identity.json`, before queueing them in the outbox), and the owner runs `heyfleet rotate` again
- **THEN** it SHALL finish switching `identity.json` if needed, queue those staged `rotate` notices, publish that new card, and SHALL NOT generate a second set of new keys

#### Scenario: Moved address on another machine

- **WHEN** setup changes A's address prefix without rotating keys, and B is a friend on another machine
- **THEN** B SHALL keep A's pinned old address (a new card does not update it; sending to the new address reports "not friends yet" and adding the same code reports "already friends") until B's owner removes A and adds A again; on A itself, setup SHALL print a note telling the owner to quit that app and open it again, any open mailroom SHALL stop publishing and release its lease rather than republishing the old address, and `whoami` and `send` in open chats SHALL refuse with that same advice until `config.json` matches again or the app is quit and opened again
