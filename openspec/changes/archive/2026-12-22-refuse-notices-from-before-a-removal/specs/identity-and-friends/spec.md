## MODIFIED Requirements

### Requirement: Remove a friend

The owner SHALL be able to remove a friend on one side. From then on, that side SHALL refuse notices to and from it. Removal is local and SHALL NOT notify the other side. An old hello or acceptance arriving later, or an add that the owner asked for before the removal and that was still waiting for a card, SHALL NOT restore the friendship. Only a new add by the owner SHALL. After a new add, a notice created at or before the removal (by the times the two sides signed and recorded) SHALL be refused as stale on arrival and if it waited before friendship was recorded (while the peer is still removed, notices are refused as not friends); notices already stored before the removal SHALL stay hidden.

#### Scenario: Late acceptance after removal

- **WHEN** the owner removes B on A, and an acceptance from B sent before the removal arrives afterwards
- **THEN** B SHALL stay removed on A

#### Scenario: Waiting add after removal

- **WHEN** an add of B's older code still waits for its card on A, the owner removes B on A, and that card arrives afterwards
- **THEN** the add ends as cancelled, and B SHALL stay removed on A

#### Scenario: Removal is not told to the other side

- **WHEN** the owner removes B on A without removing A on B, and B sends a notice to A
- **THEN** B SHALL still list A as `friend` and `send` SHALL report "published" when Google accepts it, while A SHALL refuse and drop the notice on arrival

#### Scenario: Pre-removal notice after re-add

- **WHEN** B creates a notice to A, A's owner removes B and later adds B again, and a notice created at or before the removal, by the times that the two sides signed and recorded, arrives on A (or waited while friendship was not yet recorded)
- **THEN** A SHALL refuse and drop it as stale rather than storing it, and it SHALL never reach a chat
