## ADDED Requirements

### Requirement: A mailroom that fails says so once

In Claude Code, Codex and GitHub Copilot, the tool server that runs the mailroom SHALL write one line to its standard error for each new problem that the mailroom reports, and SHALL NOT write it again for each new try. A problem that has not come back for 10 minutes SHALL count as over, so that the next one is new. The line SHALL say what failed and name `heyfleet doctor` for that harness. It SHALL carry no token, no key, no account, no path of a folder and no text of a message: an error that can quote such a thing SHALL be named by its kind only. A `config.json` that cannot be read, is no valid JSON or holds topics that cannot be used SHALL get such a line too, once until it can be read again. The line for changed settings and the lines for a Google login that ran out stay as their own requirements say.

#### Scenario: Google refuses the pulls

- **WHEN** Google answers each pull of a running mailroom in Claude Code, Codex or Copilot with 403
- **THEN** standard error SHALL get one line for each subscription that is refused, with the refusal and `heyfleet doctor`, however often the mailroom tries again

#### Scenario: The same problem on another day

- **WHEN** a problem was written, did not come back for more than 10 minutes, and then comes again
- **THEN** it SHALL be written again, once

#### Scenario: An error that quotes a notice

- **WHEN** the mailroom reports an error whose text holds a part of a notice
- **THEN** the line SHALL name the kind of the error and SHALL NOT hold that text

#### Scenario: Damaged config.json

- **WHEN** `config.json` is damaged while the mailroom runs, stays so for several tries, is repaired, and is damaged again
- **THEN** standard error SHALL get one line for each of the two times, and the mailroom SHALL run again after the repair
