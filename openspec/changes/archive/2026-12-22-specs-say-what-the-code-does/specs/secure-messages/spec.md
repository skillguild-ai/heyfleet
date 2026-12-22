## MODIFIED Requirements

### Requirement: The sending Google account is logged, and checked where Google can

Each message SHALL carry the sender's Google account as a signed label. For every kind except a card, a sender that publishes as a robot (service) account SHALL also attach a Google ID token whose audience is `msg:` followed by the lowercase hex SHA-256 of the signed bytes. Cards SHALL carry no Google ID token. The receiver SHALL run the token checks in the order fixed in design.md, stopping at the first decisive result (key lookup precedes signature, issuer and audience; audience precedes expiry; expiry precedes not-yet-valid and email checks), and SHALL record exactly one of:

- "label only": no token;
- "late, not checked": key lookup finds no matching Google key, or checks reach expiry after signature, issuer and audience pass and the token has expired;
- "token did not match": the first failed validation check (malformed token or header, bad RS256 signature, wrong issuer `https://accounts.google.com`, wrong audience, invalid time fields, not yet valid, `email_verified` not true, or `email` not equal to the signed label);
- "verified by Google": all checks pass in order.

No outcome SHALL by itself refuse a notice from a friend. Both ends SHALL log every message sent or received (time, id, kind, from, to, account, outcome and result), never a body and never a token. A changed account SHALL only be logged.

#### Scenario: Robot account within the hour

- **WHEN** a notice sent as a robot account arrives within the token's hour and Google's signature, issuer `https://accounts.google.com`, audience, time window, verified email and match against the signed label all check out
- **THEN** the receiver's log SHALL show that account as "verified by Google"

#### Scenario: Token from another message

- **WHEN** a token made for one message is attached to another (even if the token is also expired, because audience is checked before expiry) or another validation check fails first
- **THEN** the log SHALL show "token did not match" and the notice SHALL still be delivered

#### Scenario: Next-day delivery

- **WHEN** a robot-account notice is opened the next day and either Google's key is no longer published or signature, issuer and audience pass and the token has expired
- **THEN** the log SHALL show "late, not checked"

#### Scenario: Account changes

- **WHEN** a friend that used account X sends with account Y
- **THEN** the notice SHALL be delivered and the log SHALL show "account changed from X to Y"

#### Scenario: Reminder at friend add

- **WHEN** the owner adds a friend
- **THEN** the reply SHALL show the account named on that friend's card

#### Scenario: Cards carry no Google ID token

- **WHEN** an identity publishes a card using a robot account
- **THEN** the card SHALL carry the account as a signed label with no Google ID token, and receivers SHALL log it as "label only"

#### Scenario: Google's public keys cannot be read

- **WHEN** a robot-account notice arrives and Google's public key list cannot be fetched or is not a usable list
- **THEN** the mailroom SHALL treat it as a temporary failure, leaving it unstored, unrefused and unacknowledged, so that Google can deliver it again
