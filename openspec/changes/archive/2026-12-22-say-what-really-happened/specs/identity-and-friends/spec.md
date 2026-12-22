## MODIFIED Requirements

### Requirement: Remove a friend

The owner SHALL be able to remove a friend on one side. From then on, that side SHALL refuse notices to and from it. Removal is local and SHALL NOT notify the other side. An old hello or acceptance arriving later, or an add that the owner asked for before the removal and that was still waiting for a card, SHALL NOT restore the friendship. Only a new add by the owner SHALL. When an in-flight `friends` `add` call is cancelled by a removal while waiting for the mailroom, it SHALL answer with status `cancelled` and one plain sentence saying that the peer was removed rather than answering `queued`.

#### Scenario: Late acceptance after removal

- **WHEN** the owner removes B on A, and an acceptance from B sent before the removal arrives afterwards
- **THEN** B SHALL stay removed on A

#### Scenario: Waiting add after removal

- **WHEN** an add of B's older code still waits for its card on A, the owner removes B on A, and that card arrives afterwards
- **THEN** the add ends as cancelled, and B SHALL stay removed on A

#### Scenario: In-flight add cancelled while waiting

- **WHEN** A has B's card stored, `friends` `add` is called for B's code and waits for the mailroom, and B is removed on A before the mailroom processes the add (or the mailroom finds the add void after removal)
- **THEN** the `friends` `add` call SHALL return status `cancelled` with a plain sentence stating that B was removed, rather than `queued`

#### Scenario: Removal is not told to the other side

- **WHEN** the owner removes B on A without removing A on B, and B sends a notice to A
- **THEN** B SHALL still list A as `friend` and `send` SHALL report "published" when Google accepts it, while A SHALL refuse and drop the notice on arrival

### Requirement: Connect every identity on one machine

`agent-msg connect` SHALL make every two identities set up in one home folder friends on both sides, each side holding the other's current friend code, keys and address, read from the other's own files, with no letter, no card and no Google call, also while a mailroom runs or an app is closed. It SHALL NOT bring back a friend that the owner removed. It SHALL NOT write to a pair that is already current. It SHALL skip and name a pair where a side has another friend at the same address, or whose identities use different projects or topics. It SHALL leave out and name an identity whose setup or rotation has not finished, including an identity whose saved Google Cloud project ID in `config.json` fails setup's standard project ID rule (stating that reason without quoting config values). A pair whose keys, address, project, topics or setup change during the run SHALL be done again or named as not done, and SHALL NOT be reported as connected or already friends; the next run SHALL finish it. It SHALL NOT create a store that is missing. Its output, errors included, SHALL hold no account name and no key. At the next round of that identity's mailroom after `agent-msg connect`, only unexpired, nonduplicate waiting notices with valid signatures against the friend's currently pinned keys and valid text SHALL become unread mail, while expired, duplicate or invalid ones (including notices signed with pre-rotation keys after a key change) SHALL be dropped and logged; no card need exist. A successful `agent-msg setup` SHALL offer `agent-msg connect` when at least one pair could be connected: in a terminal as a question where Enter means yes and an input that ends means no, and without a terminal as one line that names the command.

#### Scenario: Five apps in one step

- **WHEN** five harnesses are set up on one machine and the owner runs `agent-msg connect`
- **THEN** all ten pairs are friends on both sides, no letter is queued, and a notice goes each way between any two

#### Scenario: A removed friend stays removed

- **WHEN** the owner removed B on A's side and runs `agent-msg connect`
- **THEN** the pair is skipped and named, and A does not become B's friend again until the owner adds B's code

#### Scenario: Newer keys on the same machine

- **WHEN** A and B are friends, B's keys changed, and the owner runs `agent-msg connect`
- **THEN** A holds B's new code and keys, with the old keys in `previous_keys`, and no `confirm` is needed

#### Scenario: Rotation at the same time

- **WHEN** B rotates its keys while `agent-msg connect` runs
- **THEN** both sides hold the current keys at the end, or the pair is named as not done and the next run repairs it

#### Scenario: Setup at the same time

- **WHEN** setup moves B's address or changes its project while `agent-msg connect` runs
- **THEN** A holds B's new address, or the pair is named as not done; two identities in different projects are never reported as connected

#### Scenario: Setup's question without an answer

- **WHEN** setup asks whether to connect and the input ends
- **THEN** nothing is connected, the command is named, and setup's exit code stays 0

#### Scenario: Waiting notices after connect

- **WHEN** notices from B waited on A before `agent-msg connect` recorded their friendship
- **THEN** `connect` SHALL record the friendship without promoting the notices itself, and at the next round of A's mailroom only unexpired, nonduplicate notices with valid signatures against B's currently pinned keys and valid text SHALL become unread mail (even if no card is stored), while expired, duplicate or invalid ones SHALL be dropped and logged

#### Scenario: Skipped pairs and left-out identities

- **WHEN** a pair has different Google projects or topics, or another friend already holds the peer's address, or an identity's setup or rotation is unfinished (including a saved project ID that fails setup's standard project ID check)
- **THEN** `agent-msg connect` SHALL skip and name that pair or leave out and name that identity with the reason, SHALL NOT create a missing store, and SHALL print no account name or key

### Requirement: Custom Pub/Sub topic names

Setup SHALL accept `--messages-topic <name>` and `--directory-topic <name>` to override the default `messages` and `directory` topic names. It SHALL save custom topic names in `config.json` and keep them on repeat runs unless overridden. Each topic name SHALL be 3 to 255 characters from `[A-Za-z0-9._~+%-]`, starting with a letter and not starting with `goog`, and the two topics SHALL differ. Before publishing, a mailroom, tool server, or `agent-msg rotate` SHALL re-read the configured topic name and SHALL NOT send to an old topic after a change.

#### Scenario: Custom topic names saved and kept

- **WHEN** the owner runs setup with `--messages-topic custom-msg` and `--directory-topic custom-dir`, and runs setup again without those flags
- **THEN** setup SHALL save both custom names in `config.json`, create subscriptions on those topics, and keep both names on the repeat run

#### Scenario: Invalid or identical topic names refused

- **WHEN** the owner passes a topic name that breaks the Pub/Sub name rule, starts with `goog`, or names the same topic for both messages and directory
- **THEN** setup SHALL refuse the run and write nothing

#### Scenario: Changed topic never sends to the old topic

- **WHEN** setup changes `messagesTopic` or `directoryTopic` in `config.json` while a mailroom, tool server, or `agent-msg rotate` is running
- **THEN** the running process SHALL NOT publish a notice or card to the old topic, and SHALL publish or defer the send to the new topic

### Requirement: Friend states shown to the owner

`friends` action `list` SHALL print each peer's address (a friend's pinned address even if no card is stored, an added peer's card address, a `waiting-for-card` pending add's address from a stored card with that exact code, or `(no card yet)` when none is available), state, friend code, account when known (including from that exact matching card for a `waiting-for-card` entry, never from a card for another code of the same identity), and any `pending rotation <code>` (with account when known) on a `friend` entry. The visible states SHALL be `friend` (ready to message), `added (waiting for their confirmed answer)` (waiting for the peer to add our code while their app runs, or add again if stuck), `waiting-for-card` (a pending add not yet processed by the mailroom, which stays `waiting-for-card` even after the card has arrived until processed), and `pending rotation <code>` on a `friend` entry (owner confirms with `friends` action `confirm`). `friends` `list` prints those states and fields without action prose; `design.md` and the skill explain what each state means and what to do.

#### Scenario: Friend list shows each state

- **WHEN** an identity has a confirmed friend (with or without a current card), a peer added whose answer has not arrived, a pending add not yet processed by the mailroom (either without a card yet, with a card for another code of the same identity, or with a card for that exact code already stored), and a friend with a pending key rotation
- **THEN** `friends` `list` SHALL print each entry's address or `(no card yet)`, friend code, account when known (using the card with that exact code for `waiting-for-card` and never a card with another code), and its state as `friend`, `added (waiting for their confirmed answer)`, `waiting-for-card`, or `pending rotation <code>`
