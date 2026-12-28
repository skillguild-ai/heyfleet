## MODIFIED Requirements

### Requirement: The choice in the chat that got a job

When a job waits for the user (message-delivery, "A job starts at once only when its sender is set to start at once"), the chat that got it SHALL show the user the choice of that job in its own record, below the agent's call of `show_choice` with the job's id: who sent it (the app, the computer, the address and the sender's Heyfleet version — `Heyfleet <version> (unverified)` when valid, `Heyfleet: no valid version received` when the arriving job had no valid attribute, or `Heyfleet version not recorded` when stored before this update; for display only, never governing trust or start behavior), the text of the job, and three buttons: "Start", "Do not" and "From now on always start". Under the buttons it SHALL say in one line that "From now on always start" makes every job from any chat of that app start at once without a question, and that this can be changed back in the panel at any time. The choice SHALL stay in the chat's record. It SHALL NOT be a window or a card that pops up, and it SHALL NOT stand in the panel. A notice or a question that is no job SHALL get no choice, and a job from a friend that is `at-once` SHALL get none either.

A press SHALL do the same as the user's word:

- "Start" SHALL record the start of the job as allowed by a press of the user, with its time. Then Heyfleet SHALL give that chat one unread report that the user started the job and to read it again with `inbox` and its id, and that report SHALL wake the chat as a notice does.
- "Do not" SHALL end the job as refused, with the fixed result that the user said no, as `send` with `ends` would; the `end` SHALL go to the sender, and the record SHALL say that no start is recorded.
- "From now on always start" SHALL set the sender to `at-once` (identity-and-friends, "Each friend's jobs ask first or start at once") and start the job as "Start" does.

The user MAY answer in words in the chat instead, and that SHALL count the same: the agent records it as message-delivery says, and the choice then shows what was decided.

#### Scenario: A job from a friend that is not trusted yet

- **WHEN** `sam/desk/codex` running Heyfleet `0.7.0`, which is `ask` here, sends a job to a chat in an app that draws the choice, and the agent calls `show_choice` with its id
- **THEN** the chat's record SHALL show who sent it including `Heyfleet 0.7.0 (unverified)` (or `Heyfleet: no valid version received` when the arriving job carried no valid version), the text, the three buttons and the line under them, and no window SHALL pop up

#### Scenario: Start

- **WHEN** the user presses "Start"
- **THEN** the record of the job SHALL say that a press of the user allowed the start and when, and the chat SHALL be woken with the report that the user started it

#### Scenario: Do not

- **WHEN** the user presses "Do not"
- **THEN** the job SHALL end as refused, the sending chat SHALL be woken with that end, and both records SHALL say refused and that no start is recorded

#### Scenario: From now on always start

- **WHEN** the user presses "From now on always start"
- **THEN** the sender SHALL be `at-once` in `friends` `list` and in the panel, the job SHALL be started as by "Start", and the next job from any chat of that app SHALL start at once, regardless of whether the job carried a missing, replaced or high `heyfleet` version attribute

#### Scenario: In words

- **WHEN** the choice is shown, and the user writes "yes, start it" in the chat, and the agent records the start with `inbox` and `start`
- **THEN** the job SHALL be started as by a press, the record SHALL say that the start was allowed by the user's word, and the choice SHALL show that it was started

#### Scenario: A question

- **WHEN** a friend that is `ask` sends a question that is no job
- **THEN** no choice SHALL be shown, and the agent SHALL answer as usual
