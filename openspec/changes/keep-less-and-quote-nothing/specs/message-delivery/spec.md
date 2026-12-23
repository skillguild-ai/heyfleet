## ADDED Requirements

### Requirement: Damaged settings are named and never quoted

When `config.json` cannot be read, is no valid JSON, holds no setup or holds topics that cannot be used, what a program of Heyfleet says about it in a log, in the terminal or in the answer of a tool SHALL hold no piece of that file. (A file that can be read is not damaged: `doctor` and `whoami` still show its address and its account, because that is what they are for, and `setup` and `rotate` name a person or computer name in it that is not valid, so that the user sees which word to repair.) A tool server or mailroom that cannot start because of it SHALL write one line that names `config.json` and `heyfleet doctor` with that harness, and no path of a folder. An `identity.json` that is damaged, or gone while a program runs, SHALL be named in the same way, without the path of its folder, in that line and in the answer of a tool that needs it. `setup`, `doctor` and `rotate` SHALL name the file and say to repair or delete it.

#### Scenario: A tool server starts with a damaged file

- **WHEN** the quote before the Google account in `config.json` is missing, and an app starts the tool server of its plugin
- **THEN** standard error SHALL get one line with `config.json` and `heyfleet doctor` for that harness, and nothing of the account, the project or any other value of the file

#### Scenario: A mailroom starts with a damaged file

- **WHEN** the mailroom of the Orca plugin, the one for Copilot in it, or the one of the Antigravity plugin starts with a damaged `config.json`
- **THEN** its log SHALL get such a line, and nothing of the file

#### Scenario: A damaged identity

- **WHEN** `identity.json` is damaged and a tool server or mailroom starts, or the file is damaged or gone and a chat calls `whoami` of a tool server that already runs
- **THEN** the line, or the answer, SHALL name `identity.json` and `heyfleet doctor` for that harness, and hold no path

#### Scenario: Commands in the terminal

- **WHEN** the user runs `setup`, `doctor`, `rotate` or `connect` with a damaged `config.json`
- **THEN** the terminal SHALL show nothing of the file
