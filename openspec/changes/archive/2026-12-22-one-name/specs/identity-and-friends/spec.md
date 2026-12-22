## ADDED Requirements

### Requirement: One name, heyfleet

The product SHALL have one name, `heyfleet`, with no alias, no fallback and no data migration. Its package SHALL be `@skillguild/heyfleet`, its command `heyfleet`, its data folder `~/.heyfleet`, and its plugins, marketplaces, skills, hooks and desktop servers `heyfleet` (Orca bot tools registered as `heyfleet-orca`). Nothing SHALL read or write `~/.agent-msg`. Wire messages, ML-DSA-65 contexts and seal AD SHALL use `heyfleet/1`; any other label SHALL be refused permanently and quietly.

#### Scenario: Data stays under ~/.heyfleet only

- **WHEN** `heyfleet` CLI commands, tool servers, mailrooms or hooks run with a home folder that contains `~/.agent-msg` and no `~/.heyfleet`
- **THEN** they SHALL NOT read or write `~/.agent-msg`, SHALL treat the harness as not set up, and SHALL use only `~/.heyfleet` once set up

#### Scenario: Unknown or old wire label is refused permanently and quietly

- **WHEN** a card on the directory topic or a message on the inbox subscription carries a wire label other than `heyfleet/1` (such as an older label left in the 31-day directory retention)
- **THEN** the mailroom SHALL refuse it permanently and quietly, record one refusal line in the audit log for each delivery, acknowledge each delivery so it never becomes an endless retry, leave `cards` and `friends` unchanged, and emit no error line to standard error

#### Scenario: Old name cannot return outside archived records

- **WHEN** the test suite checks tracked files and file paths outside `openspec/changes/`, `spikes/` and `node_modules/`
- **THEN** any occurrence of the old name in a file path or file content SHALL fail the check with the file and line, except for the explicit `~/.agent-msg` prohibition inside this `One name, heyfleet` requirement
