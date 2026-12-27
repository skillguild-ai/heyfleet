## MODIFIED Requirements

### Requirement: One mailroom per identity

Each identity SHALL have at most one active mailroom at a time. The mailroom is a program, not an AI, and in the apps only it talks to Google; besides it, `setup`, `rotate` and `doctor` do, when the owner runs them. It pulls the identity's inbox and directory, checks each message, stores it, acknowledges it, hands it to the right chat, and publishes what the chats send and what the owner changes. In each harness it runs where docs/design.md says. A process that has lost the mailroom role SHALL stop pulling, committing and acknowledging. When the mailroom stops or loses its lease while an inbox or directory pull is waiting on Google, for an access token, or between retry attempts, it SHALL end that pull at once without reporting an error; any other error SHALL still be reported. A stop SHALL let a publish under way (a notice or a card) finish within the time the harness gives the process to stop. Where the mailroom runs in open chats' processes, another program of that identity (another open chat's process, for Copilot also the one in the Orca plugin) SHALL take over within one minute when the active one stops, and about one minute after it crashed. In Codex the mailroom runs in the plugin's background process, and the tool servers of open chats SHALL take over the same way when that process stops or crashed.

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

