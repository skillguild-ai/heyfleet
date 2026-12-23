## ADDED Requirements

### Requirement: The Orca status bar item says what is going on

The Orca plugin's item in Orca's status bar SHALL show one of these, the first that is true:

1. Not set up: Orca has no finished setup of Heyfleet. Icon `wrench`, text `Set up Heyfleet`, tone accent; the tooltip SHALL name the two commands `npm install -g @skillguild/heyfleet` and `heyfleet setup --harness orca`.
2. The Google login counts as failed (see "A Google login that ran out is shown"). Icon `warning`, text `Google login`, tone warning; the tooltip SHALL name `gcloud auth login`.
3. A notice for an Orca bot came in less than one minute ago. Icon `flag`, text `From` and the usual name of the sender's app (Claude Code, Codex, Antigravity, GitHub Copilot or Orca), tone accent. With several, the newest SHALL count, and its minute.
4. All is well. Icon `flag`, text `Heyfleet`, tone neutral; the tooltip SHALL say that Heyfleet is on and how many notices came in since midnight, local time.

The tooltip SHALL be one sentence. The item SHALL follow a change by itself within a few seconds; the end of the setup may take about a minute. It SHALL show no text of a notice and nothing else that a sender chose: when the app of a sender is none of the five or not known, the text SHALL be `From another app`. An update of the item that Orca refuses SHALL change nothing for the mailroom. The plugin SHALL ask Orca for no new access for the item.

#### Scenario: Just installed

- **WHEN** the plugin is switched on in an Orca that Heyfleet was never set up for
- **THEN** the item SHALL show `Set up Heyfleet`, and its tooltip the two commands

#### Scenario: Setup is done

- **WHEN** the user runs `heyfleet setup --harness orca` while the item shows `Set up Heyfleet`
- **THEN** the item SHALL show `Heyfleet` about a minute later at most, with no restart of the plugin

#### Scenario: A notice from Codex

- **WHEN** a notice from Codex for an Orca bot has just come in
- **THEN** the item SHALL show `From Codex` for one minute, and then `Heyfleet` again, with one more notice in the tooltip

#### Scenario: Two notices within a minute

- **WHEN** a notice from Claude Code comes in 40 seconds after one from Codex
- **THEN** the item SHALL show `From Claude Code` until one minute after the second one came in

#### Scenario: The login runs out right after a notice

- **WHEN** the Google login counts as failed while the item shows `From Codex`
- **THEN** the item SHALL show `Google login` until the login works again

#### Scenario: Orca cannot change the item

- **WHEN** each update of the item fails, as on a server without a window
- **THEN** notices SHALL reach their bots as before
