## MODIFIED Requirements

### Requirement: The same tools everywhere

In Claude Code, Codex, Antigravity and GitHub Copilot the plugin SHALL give four tools. `whoami` SHALL return the own address and friend code, and when given a name (`name` or its older alias `bot`, with an optional `chat` name) SHALL set the chat's identity. `send` SHALL take `to`, `body`, `fyi`, `lifetime` (1 to 604800 seconds), `reply_to`, `retry`, and `from` for a chat with no identity. `fyi` (true or false, default false) SHALL say that the notice is for information and that the sender expects nothing back. A call that still gives `wake`, as older skills do, SHALL get no error, and its value SHALL count for nothing. `inbox` SHALL read the calling chat's unread notices. `friends` SHALL support `list`, `add` with a whole friend code the owner gives, `remove`, and `confirm` for a friend's new keys. Orca bots SHALL get the same actions in the way docs/design.md says. The results SHALL be the same in every harness, except that in Codex `whoami` with a name and `inbox` SHALL append Codex's hook-trust sentence when the plugin's hooks did not run in that chat.

#### Scenario: Claude Code to Codex

- **WHEN** a Claude Code agent sends "tests pass, see the pull request" to `owner/mac-mini/codex/kq`
- **THEN** the Codex chat holding `kq/home` SHALL read that exact text with `inbox`

#### Scenario: Codex adds hook-trust advice when hooks did not run

- **WHEN** a Codex chat calls `whoami` with a name or `inbox` without a hook ticket
- **THEN** the result SHALL report no identity and SHALL append Codex's sentence telling the user to switch on and trust the hooks in Settings > Hooks in the Codex app

#### Scenario: Tool server started before setup

- **WHEN** an enabled harness tool server starts before `heyfleet setup` has been run for that harness
- **THEN** it SHALL list all four tools without creating files or starting a mailroom, and every schema-valid tool call SHALL answer `"not set up"` in one sentence that names the setup command of that harness and, for a computer without the `heyfleet` command, how to install it, even after setup runs, until the tool server starts again

#### Scenario: A call from an older skill

- **WHEN** a chat calls `send` with `wake` true or false and without `fyi`
- **THEN** the notice SHALL go out as one that expects something, wake its receiver, and show no line that it is for information
