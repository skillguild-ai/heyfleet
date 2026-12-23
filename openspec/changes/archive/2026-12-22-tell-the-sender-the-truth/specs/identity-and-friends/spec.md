## MODIFIED Requirements

### Requirement: Remove a friend

The owner SHALL be able to remove a friend on one side. From then on, that side SHALL refuse notices to and from it. Removal is local and SHALL NOT notify the other side. An old hello or acceptance arriving later, or an add that the owner requested before the removal and that was still waiting for a card, SHALL NOT restore the friendship. Only a new add by the owner SHALL. After a new add, a notice created at or before the removal (by the times the two sides signed and recorded) SHALL be refused as stale on arrival and if it waited before friendship was recorded (while the peer is still removed, notices are refused as not friends); notices already stored before the removal SHALL stay hidden. A notice that this side wrote to the friend before the removal and that has not gone out SHALL never go out, also after a new add, neither from the outbox nor on a `retry`. For these notices of this side, before and after SHALL be the order in which its own store recorded them, whatever its clock says. When an in-flight `friends` `add` call is cancelled by a removal while waiting for the mailroom, it SHALL answer with status `cancelled` and one plain sentence saying that the peer was removed rather than answering `queued`.

#### Scenario: Late acceptance after removal

- **WHEN** the owner removes B on A, and an acceptance from B sent before the removal arrives afterwards
- **THEN** B SHALL stay removed on A

#### Scenario: Waiting add after removal

- **WHEN** an add of B's older code still waits for its card on A, the owner removes B on A, and that card arrives afterwards
- **THEN** the add ends as cancelled, and B SHALL stay removed on A

#### Scenario: In-flight add cancelled while waiting

- **WHEN** A has B's card stored, `friends` `add` is called for B's code and waits for the mailroom, and B is removed on A before the mailroom processes the add (or the mailroom finds the add void after removal)
- **THEN** the `friends` `add` call SHALL return status `cancelled` with a plain sentence stating that B was removed, rather than `queued`

#### Scenario: Removal is not told to the other side

- **WHEN** the owner removes B on A without removing A on B, and B sends a notice to A
- **THEN** B SHALL still list A as `friend` and `send` SHALL report "published" when Google accepts it, while A SHALL refuse and drop the notice on arrival

#### Scenario: Pre-removal notice after re-add

- **WHEN** B creates a notice to A, A's owner removes B and later adds B again, and a notice created at or before the removal, by the times that the two sides signed and recorded, arrives on A (or waited while friendship was not yet recorded)
- **THEN** A SHALL refuse and drop it as stale rather than storing it, and it SHALL never reach a chat

#### Scenario: Removing an already-removed friend again

- **WHEN** the owner calls `friends` action `remove` a second time for a removed peer whose `friends` record retains its code
- **THEN** `friends` SHALL answer `"removed"` again rather than `"not a friend"`

#### Scenario: Our own waiting notice after a new add

- **WHEN** a notice to B waits in A's outbox, the owner removes B on A and adds B again, and then a mailroom runs
- **THEN** A SHALL NOT publish that notice, and a `retry` of it SHALL answer "not sent" and say that B was removed after it was written

#### Scenario: The clock is set back

- **WHEN** the owner removes B on A and adds B again, A's clock is set back to before the removal, and A sends a new notice to B
- **THEN** the new notice SHALL go out, and a notice written before the removal SHALL NOT, whatever times they carry
