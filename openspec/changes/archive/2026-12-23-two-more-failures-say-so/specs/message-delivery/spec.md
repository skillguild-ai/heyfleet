## MODIFIED Requirements

### Requirement: A mailroom that fails says so once

In Claude Code, Codex and GitHub Copilot, the tool server that runs the mailroom SHALL write one line to its standard error for each new problem that the mailroom reports, and SHALL NOT write it again for each new try. A problem that has not come back for 10 minutes SHALL count as over, so that the next one is new. The line SHALL say what failed and name `heyfleet doctor` for that harness. It SHALL carry no token, no key, no account, no path of a folder and no text of a message: an error that can quote such a thing SHALL be named by its kind only. A `config.json` that cannot be read, is no valid JSON or holds topics that cannot be used SHALL get such a line too, once until it can be read again. The line for changed settings and the lines for a Google login that ran out stay as their own requirements say.

The mailroom of the Orca plugin, the one for Copilot in the Orca plugin and the one of the Antigravity plugin SHALL write such lines to their logs by the same rules, each with its own beginning. There, the line for changed settings SHALL say to quit the app and open it again, except in the mailroom for Copilot, which ends without a line and is started again with the new settings. There, a damaged `config.json` counts as over by the same 10 minutes. The Antigravity plugin SHALL also write such a line when it finds a set-up after its start and cannot start the mailroom with it.

In Codex, Orca, Antigravity and both mailrooms of GitHub Copilot, a round of waking chats that fails SHALL get a line by the same rules, and the line SHALL say that waking chats failed. The lines about a single wake that failed stay as they are.

In every app, a message of a pull that fails for a temporary reason SHALL be reported once for each new problem and not for each delivery, by the same 10 minutes and with the same words: with no token, key, account, path of a folder or text of a message. A message that is only left for the next pull because the time for its batch ran out is no problem and SHALL get no line. The report SHALL change nothing in what is stored or acknowledged, also when the report itself fails.

#### Scenario: Google refuses the pulls

- **WHEN** Google answers each pull of a running mailroom of any app with 403
- **THEN** its standard error or log SHALL get one line for each subscription that is refused, with the refusal and `heyfleet doctor`, however often the mailroom tries again

#### Scenario: The same problem on another day

- **WHEN** a problem was written, did not come back for more than 10 minutes, and then comes again
- **THEN** it SHALL be written again, once

#### Scenario: An error that quotes a notice

- **WHEN** the mailroom reports an error whose text holds a part of a notice
- **THEN** the line SHALL name the kind of the error and SHALL NOT hold that text

#### Scenario: Damaged config.json

- **WHEN** `config.json` is damaged while the mailroom runs, stays so for several tries, is repaired, and is damaged again
- **THEN** standard error SHALL get one line for each of the two times, and the mailroom SHALL run again after the repair

#### Scenario: Waking fails in every round

- **WHEN** each round of waking chats in Codex, Copilot, Orca or Antigravity fails for the same reason, such as a `store.db` that cannot be written
- **THEN** standard error or the log SHALL get one line that says that waking chats failed, with the reason and `heyfleet doctor`, however many rounds fail

#### Scenario: Google's public keys cannot be reached

- **WHEN** the mailroom of any app cannot fetch Google's public keys for hours, and Google delivers the same notices again and again
- **THEN** its log or standard error SHALL get one line that names the public keys (Google's certs), the notices SHALL stay unacknowledged, and once the keys can be fetched the notices SHALL be stored and acknowledged

#### Scenario: A batch that takes too long

- **WHEN** the time for a batch runs out before all of its messages are handled, and nothing failed
- **THEN** the rest SHALL be left for Google to deliver again, and no line SHALL be written

#### Scenario: Damaged identity while the mailroom runs

- **WHEN** `identity.json` is damaged while the mailroom of any app runs
- **THEN** its standard error or log SHALL get one line that names the file without its folder, and `heyfleet doctor`

#### Scenario: Changed settings in Orca or Antigravity

- **WHEN** setup changes the address while the mailroom of Orca or Antigravity runs
- **THEN** its log SHALL get one line that names what changed and says to quit that app and open it again, however often the mailroom looks
