## REMOVED Requirements

### Requirement: The fallback is chosen at setup

**Reason**: It also described the older key and option, which are gone. The requirement below says the rest unchanged.
**Migration**: None. No `config.json` in use holds the older key.

## ADDED Requirements

### Requirement: Setup asks once for the fallback

Setup SHALL ask once per machine and harness which name receives notices that match no one, offering `main`, and record it in `config.json` as `fallback`. `--fallback <name>` SHALL give it without asking. A later run SHALL keep the recorded one without asking, unless `--fallback` names another. When `config.json` holds no valid `fallback`, every reader SHALL use `main`.

#### Scenario: First setup in a terminal

- **WHEN** setup runs in a terminal for a harness with no fallback recorded and none given
- **THEN** it SHALL ask once which name receives notices that match no one, offering `main`, and record the answer as `fallback`

#### Scenario: No terminal to ask in

- **WHEN** setup runs with no terminal to ask in and no `--fallback`, and no fallback is recorded
- **THEN** it SHALL record `main` and say so, naming `--fallback` to change it

#### Scenario: Set up again

- **WHEN** a harness's `config.json` holds the fallback `triage`, a chat holds `triage/home`, and setup runs again with no `--fallback`
- **THEN** setup SHALL NOT ask, and a notice for a name nobody set up SHALL go to the chat holding `triage/home`
