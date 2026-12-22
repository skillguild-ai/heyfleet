## ADDED Requirements

### Requirement: Open apps stop when setup changes the address

When `config.json` changes `person` or `machine` — including a field missing where it stood before or added where it was missing — just as for `project`, `account`, or `robot`, an open mailroom SHALL stop publishing, release its lease, and report a plain-words error telling the user to quit the app and open it again (naming Claude, Codex, Orca, Antigravity, or GitHub Copilot where known), logged once per change to stderr in Claude Code, Codex and Copilot. In an open chat of any harness, `whoami` and `send` SHALL refuse with that same advice instead of returning or using the old address. Case or surrounding-space differences and repeat setups with the same names SHALL NOT stop a running app. When `setup` replaces `config.json` with another address on an existing setup, it SHALL print a one-line note telling the owner to quit that app and open it again.

#### Scenario: Running mailroom does not republish old address

- **WHEN** a mailroom is running for `owner/mac-a/<harness>`, `config.json` is changed to machine `mac-b` (or person `alice`, or a field is removed or added where it stood or was missing before), and a card refresh becomes due or the next loop tick runs
- **THEN** the running mailroom SHALL publish no card with `owner/mac-a/<harness>`, SHALL stop Pub/Sub activity and release its lease, and SHALL report a plain-words error telling the user to quit the app (by name where known) and open it again; in `core/tool-server.js` (Claude Code, Codex, Copilot) without a caller `onError`, `AGENT_MSG_CONFIG_CHANGED` SHALL be written once per change to stderr rather than on every standby round

#### Scenario: Open chat whoami and send refuse after address or project change

- **WHEN** a chat's tool server is open in any supported harness (Claude Code, Codex, Copilot, Antigravity, or Orca) and `config.json` changes `person`, `machine`, `project`, `account`, or `robot`
- **THEN** `whoami` SHALL be refused without returning the old address and without changing chat identity, and `send` SHALL be refused as "not sent" without queueing a notice or embedding the old address, both naming the cause and telling the user to quit the app (Claude, Codex, Orca, Antigravity, or GitHub Copilot) and open it again

#### Scenario: Setup prints restart note only when this run replaced the address

- **WHEN** `agent-msg setup` replaces `config.json` with a different `person` or `machine` on an identity that was already set up
- **THEN** setup SHALL include a one-line note telling the owner to quit that app (Claude, Codex, Orca, Antigravity, or GitHub Copilot) and open it again (without printing any account name or secret), and SHALL NOT include that note on a fresh setup, on a Phase 1 failure, when `person` and `machine` stay the same, or when a concurrent setup already wrote that address before this run wrote `config.json`

#### Scenario: Harmless config variations do not stop a running app

- **WHEN** a running app reloads `config.json` where `person` or `machine` has different letter case or surrounding spaces, or after `setup` runs again with the same `person` and `machine`
- **THEN** the running mailroom and open chats SHALL continue working normally without stopping or refusing

## MODIFIED Requirements

### Requirement: New keys keep the same inbox

An identity SHALL be able to replace its keys with `agent-msg rotate --harness <h>` and keep its identity id, so its Google inbox does not change. The change is a `rotate` notice signed with the current keys and carrying the new card signed with the new keys. The rotating identity SHALL keep its previous X-Wing key for opening only until its next rotation, and SHALL keep no old signing seed on disk. A friend SHALL pin keys when the friendship is recorded and SHALL switch to the new keys only after the owner confirms the new friend code with `friends` action `confirm` on that friend's side, while a verified unexpired `rotate` is pending. The one exception is `agent-msg connect` on the machine that holds both identities, which takes the new keys from the peer's own files (see "Connect every identity on one machine"). Until confirmation, the friend SHALL refuse messages signed with the new keys and log each one, and SHALL keep sealing mail to the pinned old keys. After confirmation, the friend SHALL retire the old keys, seal new mail to the new keys, and accept only the pinned new keys. When a friend receives a newer valid `rotate` signed by the keys it still pins, that `rotate` SHALL replace the older pending one. If the rotating identity rotates a second time before the friend confirms the first, the friend SHALL refuse the second `rotate` because it still pins the original keys; the owner recovers by removing the friend and adding its new code, or by running `agent-msg connect` when both are on one machine. Removing the friend SHALL clear any pending `rotate`. An identity that lost its keys SHALL be set up again and added as a new friend.

#### Scenario: Reply after confirmed rotation

- **WHEN** A replaces its keys, the owner confirms on B, and B replies
- **THEN** A SHALL receive and open the reply in its unchanged inbox

#### Scenario: Refused and logged until confirmed

- **WHEN** A replaces its keys and sends a notice signed with the new keys before B's owner confirms
- **THEN** B SHALL refuse the notice, log the refusal, and SHALL NOT deliver it to any chat

#### Scenario: In-flight mail sealed to previous key

- **WHEN** A replaces its keys, and B sends a notice sealed to A's previous X-Wing key before confirming
- **THEN** A SHALL still open and receive that notice until A rotates again

#### Scenario: Old keys refused after confirmation

- **WHEN** B's owner confirms A's new keys, and a message signed with A's old keys arrives on B afterwards
- **THEN** B SHALL refuse it and log the refusal

#### Scenario: Newer valid rotation replaces older

- **WHEN** B receives a newer valid `rotate` from A signed by the keys B still pins while an earlier `rotate` from A is still pending on B
- **THEN** the newer valid `rotate` SHALL replace the older pending one

#### Scenario: Second rotation before confirmation refused

- **WHEN** A rotates a second time before B's owner confirms A's first rotation
- **THEN** B SHALL refuse the second `rotate` because B still pins A's original keys, and the owner recovers by removing A and adding A's new code on B (or running `agent-msg connect` when both are on one machine)

#### Scenario: Removing a friend clears a pending rotation

- **WHEN** a `rotate` from A is pending on B and B's owner removes A
- **THEN** removing A SHALL clear the pending rotation

#### Scenario: Rotation confirmed too late

- **WHEN** A's `rotate` notice expires after 7 days before B's owner confirms it
- **THEN** `confirm` SHALL find nothing pending, and `add` of A's new code SHALL be refused once A's new card is known (without that card yet, `add` first returns `waiting-for-card` and is refused when the card arrives); the owner recovers by removing A and adding A's new code on B (or running `agent-msg connect` when both are on one machine)

#### Scenario: Moved address on another machine

- **WHEN** setup changes A's address prefix without rotating keys, and B is a friend on another machine
- **THEN** B SHALL keep A's pinned old address (a new card does not update it; sending to the new address reports "not friends yet" and adding the same code reports "already friends") until B's owner removes A and adds A again; on A itself, setup SHALL print a note telling the owner to quit that app and open it again, any open mailroom SHALL stop publishing and release its lease rather than republishing the old address, and `whoami` and `send` in open chats SHALL refuse with that same advice until the app is quit and opened again
