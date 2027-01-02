## ADDED Requirements

### Requirement: An Orca chat whose agent Orca draws no page for asks in words

In Orca, a chat whose agent Orca names as another than Claude Code (`claude`) or Codex (`codex`), such as Antigravity, SHALL count as an app that does not draw the choice. In it, for a job that waits, `inbox` SHALL tell the agent to ask the user in words, and `show_choice` SHALL show no choice, SHALL say so and SHALL tell the agent to ask in words; neither SHALL point to a choice below the call. Other Orca chats, and one whose agent Orca does not clearly name, SHALL keep the choice.

#### Scenario: An Orca chat that runs Antigravity

- **WHEN** a job waits for the user in a chat of an Orca bot whose agent Orca names as Antigravity, the agent reads it with `inbox`, and then calls `show_choice` with its id
- **THEN** `inbox` SHALL tell the agent to ask the user in words whether to start, with at most one line that jobs from this friend can be set to start at once in the panel; `show_choice` SHALL show no choice and SHALL tell the agent to ask in words; neither SHALL point to a choice below the call; and the user's yes in words, recorded with `inbox` and `start`, SHALL start the job as in every app

#### Scenario: An Orca chat of another agent that Orca names

- **WHEN** a job waits for the user in a chat of an Orca bot whose agent Orca names as neither Claude Code nor Codex, such as `gemini`
- **THEN** `inbox` and `show_choice` SHALL answer as in a chat that runs Antigravity

#### Scenario: An Orca chat that runs Claude Code or Codex

- **WHEN** a job waits for the user in a chat of an Orca bot whose agent Orca names as Claude Code or Codex
- **THEN** `inbox` SHALL tell the agent to call `show_choice`, and `show_choice` SHALL show the choice below the call

#### Scenario: Orca does not clearly name the agent

- **WHEN** a job waits for the user in a chat of an Orca bot, and Orca's list names no agent for that chat, names it twice, or cannot be read
- **THEN** `inbox` SHALL tell the agent to call `show_choice`, and `show_choice` SHALL show the choice below the call
