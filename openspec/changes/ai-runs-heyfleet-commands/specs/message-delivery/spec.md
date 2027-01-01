## MODIFIED Requirements

### Requirement: One mailroom per identity

Each identity SHALL have at most one active mailroom at a time. The mailroom is a program, not an AI, and in the apps only it talks to Google; besides it, `setup`, `rotate` and `doctor` do when run by the user or an agent. It pulls the identity's inbox and directory, checks each message, stores it, acknowledges it, hands it to the right chat, and publishes what chats send and what changes. In each harness it runs where docs/design.md says. A process that lost the mailroom role SHALL stop pulling, committing and acknowledging. When the mailroom stops or loses its lease while pulls wait on Google, for a token, or between retries, it SHALL end them at once without reporting an error; other errors SHALL still be reported. A stop SHALL let a publish under way (notice or card) finish within the harness stop time. Where the mailroom runs in open chats' processes, another process of that identity (another open chat, or for Copilot the Orca plugin) SHALL take over within one minute on stop, and about one minute after a crash. In Codex the mailroom runs in the plugin's background process, and open chats' tool servers SHALL take over the same way if it stops or crashes.

#### Scenario: Two chats open

- **WHEN** two Claude Code chats of the same identity are open
- **THEN** only one SHALL pull from Google at a time

#### Scenario: Mailroom chat closed

- **WHEN** the chat whose process runs the mailroom is closed while another chat of that identity stays open
- **THEN** the other chat's process, or for Copilot the one in the Orca plugin, SHALL become the mailroom within one minute

#### Scenario: Codex mailroom process stops

- **WHEN** the Codex plugin's background process holds the mailroom and stops, while a chat with the plugin stays loaded in the app
- **THEN** that chat's tool server SHALL become the mailroom within one minute

#### Scenario: Paused mailroom wakes up late

- **WHEN** the active mailroom is paused, another process takes over, and the first one then resumes
- **THEN** the first SHALL NOT commit, acknowledge or pull anything more

#### Scenario: Config unreadable or identity settings changed

- **WHEN** `config.json` cannot be read or parsed, or changes `project`, `account`, `robot`, `person` or `machine` while a mailroom holds the lease
- **THEN** the mailroom SHALL stop pulling and publishing, release its lease, and stay in standby until `config.json` matches again or the process restarts; Copilot's mailroom in the Orca plugin ends when the settings changed, and is started again with the new ones

#### Scenario: Stop or lease loss while pulls are waiting

- **WHEN** the active mailroom stops or loses its lease while inbox and directory pulls are waiting on Google or for an access token
- **THEN** both pulls SHALL end at once without reporting an error, any other error SHALL still be reported, a message stored before SHALL stay stored, one not stored yet SHALL be left unacknowledged so that Google can deliver it again, and a stop SHALL let a notice or card publish under way finish within the time the harness gives the process to stop

### Requirement: A mailroom that fails says so once

In Claude Code, Codex and GitHub Copilot, the tool server running the mailroom SHALL write one stderr line per new mailroom problem (not per retry). A problem absent for 10 minutes SHALL count as over, making its next return new. The line SHALL state what failed, name the app, and tell the user to ask their agent to check Heyfleet's status (no command to type). It SHALL carry no token, key, account, folder path or message text: errors that could quote such data SHALL be named by kind only. Unreadable, invalid, or bad-topic `config.json` SHALL get one line until readable again. Lines for changed settings and failed Google login follow their own requirements.

Orca's mailroom, Copilot's mailroom in Orca, and Antigravity's mailroom SHALL log by the same rules, each with its own prefix; Orca has a second for a failed start. Changed settings SHALL say to quit and reopen the app (except Copilot's mailroom in Orca, which ends silently and restarts with new settings). Damaged `config.json` counts as over by the same 10 minutes. An Orca mailroom exiting with the same line each start SHALL log once, not every start. Antigravity SHALL also log if it finds setup after start and cannot start the mailroom.

In Codex, Orca, Antigravity and both Copilot mailrooms, a failing wake round SHALL log by the same rules, stating waking chats failed; single-wake lines stay as they are.

In every app, a message failing temporarily during a pull SHALL log once per new problem (same 10 minutes, same redaction). Messages left for the next pull due to batch timeout are not problems and SHALL get no line. Reporting SHALL NOT alter storing or acknowledging, even if reporting fails.

#### Scenario: Google refuses the pulls

- **WHEN** Google answers each pull of a running mailroom of any app with 403
- **THEN** its standard error or log SHALL get one line for each subscription that is refused, with the refusal and telling the user to ask their agent to check Heyfleet's status (naming no command), however often the mailroom tries again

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
- **THEN** standard error or the log SHALL get one line that says that waking chats failed, with the reason and telling the user to ask their agent to check Heyfleet's status (naming no command), however many rounds fail

#### Scenario: Google's public keys cannot be reached

- **WHEN** the mailroom of any app cannot fetch Google's public keys for hours, and Google delivers the same notices again and again
- **THEN** its log or standard error SHALL get one line that names the public keys (Google's certs), the notices SHALL stay unacknowledged, and once the keys can be fetched the notices SHALL be stored and acknowledged

#### Scenario: A batch that takes too long

- **WHEN** the time for a batch runs out before all of its messages are handled, and nothing failed
- **THEN** the rest SHALL be left for Google to deliver again, and no line SHALL be written

#### Scenario: Damaged identity while the mailroom runs

- **WHEN** `identity.json` is damaged while the mailroom of any app runs
- **THEN** its standard error or log SHALL get one line that names the file without its folder and tells the user to ask their agent to check Heyfleet's status (naming no command)

#### Scenario: Changed settings in Orca or Antigravity

- **WHEN** setup changes the address while the mailroom of Orca or Antigravity runs
- **THEN** its log SHALL get one line that names what changed and says to quit that app and open it again, however often the mailroom looks

#### Scenario: The Orca mailroom ends at each start

- **WHEN** `config.json` or `identity.json` of Orca is damaged, and the plugin starts the mailroom again every few seconds
- **THEN** Orca's log SHALL get one line that names the file and tells the user to ask an Orca bot or agent to check Heyfleet's status (naming no command)

### Requirement: Damaged settings are named and never quoted

When `config.json` cannot be read, is no valid JSON, holds no setup (no object, or missing project, account, person or machine) or holds unusable topics, Heyfleet logs, CLI output, panels, and tool answers SHALL quote no piece of it. (Readable files are not damaged: `doctor` and `whoami` still show address and account; `setup` and `rotate` name an invalid person or machine word.) A tool server or mailroom unable to start because of it SHALL write one line naming `config.json` and telling the user to ask their agent to check Heyfleet's status for that app (no path, no command); open-chat tools (`whoami`, `send`) SHALL tell the user to ask their agent to check Heyfleet's status and restart the app. An `identity.json` that is damaged, or gone while a program runs, SHALL be named the same way (no path, no command) in logs, panels, and tool answers, keeping `"not set up"` on first install. `setup`, `doctor` and `rotate` SHALL name the file and plain recovery step (have the user repair or delete `config.json` and set up again; set up again for a missing value; or harness-plugins' damaged `identity.json` step, never deleting that file alone), without ordering a command.

#### Scenario: A tool server starts with a damaged file

- **WHEN** the quote before the Google account in `config.json` is missing, and an app starts the tool server of its plugin
- **THEN** standard error SHALL get one line with `config.json` telling the user to ask their agent to check Heyfleet's status for that app (naming no command), and nothing of the account, the project or any other value of the file

#### Scenario: A mailroom starts with a damaged file

- **WHEN** the mailroom of the Orca plugin, the one for Copilot in it, or the one of the Antigravity plugin starts with a damaged `config.json`
- **THEN** its log SHALL get such a line, and nothing of the file

#### Scenario: A damaged identity

- **WHEN** `identity.json` is damaged and a tool server or mailroom starts, or the file is damaged or gone and a chat calls `whoami` of a tool server that already runs
- **THEN** the line, or the answer, SHALL name `identity.json`, tell the user to ask their agent to check Heyfleet's status for that app (naming no command), and hold no path

#### Scenario: Commands in the terminal

- **WHEN** `setup`, `doctor`, `rotate` or `connect` runs with a damaged `config.json`
- **THEN** the output SHALL show nothing of the file

#### Scenario: Settings without the values of a setup

- **WHEN** `config.json` is `{}`, or lacks the project, the account, the person or the machine, and a tool server or mailroom starts
- **THEN** it SHALL write one line naming `config.json` and telling the user to ask their agent to check Heyfleet's status for that app (naming no command), and `doctor` SHALL report the missing value as a problem

#### Scenario: Open chat tools see damaged config.json

- **WHEN** `config.json` becomes damaged or unreadable while a chat's tool server is running, and the chat calls `whoami` or `send`
- **THEN** the answer SHALL name `config.json`, tell the user to ask their agent to check Heyfleet's status and restart the app (naming no command to type), and quote nothing of the file
