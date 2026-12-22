## ADDED Requirements

### Requirement: A Google login that ran out is shown

When the active mailroom gets no Google token from `gcloud` for its inbox pull five times in a row, with no request that had a token in between, the login SHALL count as failed until a mailroom of that identity has a token for a request to Google again. Fewer failed tries SHALL show nothing. While the login counts as failed, every answer of `send` and `inbox` in every harness SHALL also say, in one short sentence, that notices do not travel because the Google login of `gcloud` ran out or cannot be read, and that the user should run `gcloud auth login`. This SHALL hold also when another process than the one that answers runs the mailroom, and after that process has ended. In an answer of `inbox` the sentence SHALL stand before the notices, apart from them. `whoami` SHALL stay as it is. The mailroom's log SHALL get one line when the failure starts and one when it ends, and none for each try that got no token; a mailroom process that starts while the login counts as failed SHALL log it once for itself, at its first failed try. In Orca the plugin's status bar item SHALL show the failure while it lasts, and the plugin SHALL ask Orca for no new access for it. No such text SHALL name the account or carry what `gcloud` printed.

#### Scenario: Login ran out overnight

- **WHEN** the Google login of `gcloud` runs out while a mailroom runs, and stays so for hours
- **THEN** the log SHALL get one line for it, the answers of `send` and `inbox` SHALL say it and name `gcloud auth login`, and in Orca the status bar item SHALL show it

#### Scenario: Login works again

- **WHEN** the user has run `gcloud auth login` while the login counts as failed
- **THEN** at the mailroom's next try, at most about one minute later, the sentence SHALL be gone from the answers, the Orca status bar item SHALL be as before, and the log SHALL get one line

#### Scenario: One gcloud call fails

- **WHEN** one to four tries in a row to get a token fail and the next one works
- **THEN** no answer, no status bar item and no log line SHALL say anything about the login

#### Scenario: Another process runs the mailroom

- **WHEN** the mailroom of a harness that saw the login fail runs in another process than the tool server of the user's chat, or has been stopped
- **THEN** `send` and `inbox` in that chat SHALL still say it

#### Scenario: Google cannot be reached with a working login

- **WHEN** `gcloud` gives a token but the request to Google fails
- **THEN** the login SHALL NOT count as failed
