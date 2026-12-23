## MODIFIED Requirements

### Requirement: Plain, short text only

Only notice bodies carry text. The account label of every letter and card SHALL be 1 to 320 characters long, with only ASCII letters, digits and the signs that docs/design.md lists: no space, no line break and no bracket. Sender and receiver SHALL refuse any other label, and setup SHALL refuse to set up an identity with one before it writes anything. The sender SHALL clean the body before signing. Cleaning removes control characters other than newline, plus zero-width characters, direction controls, byte-order marks, variation selectors and tag characters. A body longer than 500 Unicode code points after cleaning SHALL be refused. The chat name and the reply-to are addresses, held to the address rule, and do not count toward the 500. The receiver SHALL verify the signed bytes first, then run the same cleaning. When the result differs from the signed body or is longer than 500 code points, the receiver SHALL refuse the notice and log it.

#### Scenario: 500 and 501

- **WHEN** an agent sends exactly 500 code points, and then 501
- **THEN** the first SHALL be published and the second refused with "too long: put it in an issue and send the link"

#### Scenario: Hidden characters

- **WHEN** an agent sends a body with zero-width characters or Unicode tag characters
- **THEN** the published body SHALL have them removed

#### Scenario: A label with a line of its own

- **WHEN** a friend's correctly signed notice arrives whose account label holds a line break and the first line of a report
- **THEN** the receiver SHALL refuse it, log the refusal without the label, and show nothing of it in `inbox`

#### Scenario: A card with text in its label

- **WHEN** a correctly signed card arrives whose account label holds a space or a line break
- **THEN** it SHALL be refused and not stored, and `friends` SHALL show nothing of it

#### Scenario: Setup with an account that cannot be a label

- **WHEN** setup runs with a robot, or with no robot and an account, that breaks the rule of the label
- **THEN** it SHALL write and publish nothing, and say which account it is and what to give instead

#### Scenario: A pending rotation from an older version

- **WHEN** an older version stored a pending rotation whose card has a label that breaks the rule
- **THEN** `friends` SHALL NOT list it, and a confirm SHALL answer as if there were none

#### Scenario: Labels in use

- **WHEN** the account is a user's email address or a robot account
- **THEN** the label SHALL pass
