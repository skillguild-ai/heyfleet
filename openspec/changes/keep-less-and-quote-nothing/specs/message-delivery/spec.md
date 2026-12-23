## ADDED Requirements

### Requirement: Damaged settings are named and never quoted

When `config.json` cannot be read, is no valid JSON, holds no setup or holds topics that cannot be used, what a program of Heyfleet says about it in a log, in the terminal or in the answer of a tool SHALL hold no piece of that file. (`doctor` still reports the address and the account of a file that it can read: that is what it is for.) A tool server or mailroom that cannot start because of it SHALL write one line that names `config.json` and `heyfleet doctor` with that harness, and no path of a folder. `setup`, `doctor` and `rotate` SHALL name the file and say to repair or delete it.

#### Scenario: A tool server starts with a damaged file

- **WHEN** the quote before the Google account in `config.json` is missing, and an app starts the tool server of its plugin
- **THEN** standard error SHALL get one line with `config.json` and `heyfleet doctor` for that harness, and nothing of the account, the project or any other value of the file

#### Scenario: A mailroom starts with a damaged file

- **WHEN** the mailroom of the Orca plugin, the one for Copilot in it, or the one of the Antigravity plugin starts with a damaged `config.json`
- **THEN** its log SHALL get such a line, and nothing of the file

#### Scenario: Commands in the terminal

- **WHEN** the user runs `setup`, `doctor`, `rotate` or `connect` with a damaged `config.json`
- **THEN** the terminal SHALL show nothing of the file
