## MODIFIED Requirements

### Requirement: Antigravity plugin in the desktop app only

The Antigravity plugin SHALL work in chats of Google's Antigravity desktop app only (owner, 2026-12-19). Its mailroom SHALL run while the app runs, whether or not a chat is open. The plugin SHALL switch itself off (no tools, no hooks, no mailroom, nothing opened in the store) whenever any `ORCA_` environment variable is set (including an empty one) and in the `agy` command line. A wake-on notice SHALL reach an idle chat it is for by the path design.md names after the spike of task 21, with no desktop notification. A lookup failure or a definite send failure SHALL leave the notice unread and eligible for the next-turn hint. When a wake send's outcome is uncertain — a timeout, termination by any signal, child output exceeding the output limit, or a stop when the sidecar stops — or a mailroom takeover happens during the send, one line SHALL be logged; the chat SHALL be told at most once, that notice SHALL get no hint of its own, and it SHALL stay unread for the next `inbox` call and be counted by later hints. On a takeover before the send, nothing SHALL be sent, and the notice SHALL stay unread for `inbox` and be counted by later hints. To identify the calling chat and keep a woken chat from waiting for the owner, the plugin's PreToolUse ticket hook SHALL act only on `whoami`, `send` and `inbox` of this plugin's own server (exact lazy `ServerName` and `ToolName`, or exact eager tool names), answering `auto_approve` with a one-time ticket in `overwrite` (honouring explicit user-configured rules, per Google's docs), and SHALL print nothing for `friends`, other servers or near names. Setup SHALL tell the owner once about allowing `friends` only and how to take that back, and the install ask to the owner SHALL state that the plugin approves its own three tools.

#### Scenario: Desktop

- **WHEN** the owner opens a chat in the Antigravity desktop app
- **THEN** the agent SHALL have the agent-msg tools, and once the chat holds an identity it SHALL get inbox hints

#### Scenario: App open, no chat

- **WHEN** the Antigravity app runs with no chat open and a notice arrives for a name on Antigravity
- **THEN** the Antigravity mailroom SHALL pull, check and store it, and it SHALL wait unread for that name

#### Scenario: Idle chat, wake on

- **WHEN** a wake-on notice arrives for name `kb` whose Antigravity chat holds `kb/home`, is open and idle, and task 21 showed a wake path that works for such a chat
- **THEN** that chat SHALL get the fixed hint without anyone typing

#### Scenario: Idle chat that cannot be woken

- **WHEN** a wake-on notice arrives for name `kb` whose Antigravity chat is open and idle, and no wake path works for such a chat (or lookup or the send fails definitely)
- **THEN** no turn SHALL start, and the chat SHALL get the hint at its next turn

#### Scenario: Closed chat

- **WHEN** a wake-on notice arrives for name `kb` whose recorded Antigravity chat has been closed while the app runs
- **THEN** no turn SHALL start in that chat, and the notice SHALL stay unread for `kb`

#### Scenario: PreToolUse ticket hook scope and setup notice

- **WHEN** the Antigravity PreToolUse hook sees `call_mcp_tool` for this server's `whoami`, `send` or `inbox` (exact lazy `ServerName` and `ToolName`, or exact eager names) versus `friends`, another server, or a near name
- **THEN** it SHALL answer `auto_approve` with a one-time ticket in `overwrite` (honouring explicit user-configured rules) only for those three tools and print nothing for every other call; setup SHALL tell the owner about allowing `friends` only and how to take it back, and the install ask SHALL state that the plugin approves its own three tools

#### Scenario: Send outcome unknown

- **WHEN** `agentapi send-message` times out, is terminated by any signal, exceeds the child output limit, or is stopped because the sidecar stops, or a takeover happens during the send
- **THEN** one line SHALL be logged, the chat SHALL be told at most once and get no hint of its own for that notice, and the notice SHALL stay unread for the next `inbox` call and be counted by later hints

#### Scenario: Inside Orca

- **WHEN** an Orca chat that runs Antigravity underneath starts with any `ORCA_` environment variable set
- **THEN** that chat SHALL have no agent-msg tools or hooks from the Antigravity plugin, and SHALL NOT start an Antigravity mailroom

#### Scenario: Command line

- **WHEN** the owner runs `agy` in a terminal with the plugin installed
- **THEN** the plugin SHALL stay off
