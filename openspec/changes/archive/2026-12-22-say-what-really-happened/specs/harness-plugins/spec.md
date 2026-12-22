## MODIFIED Requirements

### Requirement: Setup and doctor

A setup command (`agent-msg setup`) SHALL do the owner's one-time setup per machine and harness: check Node 26, gcloud and prerequisites, make the keys, create the two subscriptions on existing topics without creating topics, record the fallback, publish the card, and print the friend code. Setup SHALL write nothing until every check passes. A `doctor` command (`agent-msg doctor`) SHALL report in plain words what is missing or wrong, failing and exiting 1 when a subscription is missing (for example expired) or has the wrong filter, while an inactive mailroom alone SHALL pass. For Codex, `doctor` SHALL report `trusted (2 hooks)` when both hooks are enabled and trusted, SHALL fail when a readable non-empty hook selection misses either hook or has a disabled or untrusted hook, and SHALL report `not known` without failing when the hook selection is empty, unreadable, timed out, or the bundled Codex app binary is unavailable. A `rotate` command (`agent-msg rotate --harness <h>`) SHALL check the saved Google Cloud project ID with setup's standard project ID rule before making new keys, replace an identity's keys while keeping its identity id and inbox, queue a `rotate` notice for each current friend, and publish the new card; it is owner-only like setup, with no agent tool. After keys are rotated and rotate notices are queued, `rotate` SHALL report what really happened across three outcomes decided by whether the new card is confirmed published and whether any rotate notice is still pending: if it is not confirmed that the new card is published (for example if publishing failed, timed out, lost the lease before commit, or `config.json` changed or was damaged), it SHALL fail (exit 1), report `card: 'pending'`, state that keys rotated and notices are queued and that it is not confirmed that the new card is published (with the reason), say what comes next (let the mailroom publish it or run setup), and never tell the owner to run `rotate` again; if the new card is published (by `rotate` or the running mailroom) and one or more rotate notices are still pending, it SHALL succeed (exit 0) with `card: 'published'` (or `'mailroom'`), exact queued/published/pending counts, and one note stating how many rotate notices are not sent yet, the reason when there is one, not to run `rotate` again, and what comes next (the mailroom sends them later, or after restarting the app on a config change or repairing `config.json` / running setup when damaged); if the card is published and no rotate notice is pending, it SHALL succeed (exit 0) with no note even if an error occurred after the last notice went out.

#### Scenario: Doctor on a healthy machine

- **WHEN** the owner runs `doctor` after setup on a healthy machine (whether the mailroom is currently running or not)
- **THEN** it SHALL report the identity, the friend code, the two subscriptions, the fallback, the mailroom status (`running` or `not running`) and "ok", and exit 0

#### Scenario: Doctor flags missing or wrong subscription

- **WHEN** a subscription has expired or is missing, or has the wrong filter or topic, and the owner runs `doctor`
- **THEN** `doctor` SHALL report the subscription problem in plain words and exit 1

#### Scenario: Codex hooks not trusted

- **WHEN** the owner runs `agent-msg doctor --harness codex` and the bundled Codex app returns a readable non-empty agent-msg hook selection missing either hook or containing a disabled or untrusted hook
- **THEN** `doctor` SHALL fail the `hooks` check, tell the owner to switch on and trust both hooks in Settings > Hooks in the Codex app, and exit 1

#### Scenario: Codex hooks not known

- **WHEN** the owner runs `agent-msg doctor --harness codex` and the hook query returns zero matching hooks, times out, cannot be read, or the bundled Codex binary is unavailable
- **THEN** `doctor` SHALL report `not known` for `hooks` and SHALL NOT fail the check on that account

#### Scenario: Rotate refuses an invalid project ID before making new keys

- **WHEN** `config.json` holds a project ID that fails setup's standard project ID check and the owner runs `agent-msg rotate --harness <h>`
- **THEN** `rotate` SHALL fail in Phase 1 (exit 1), write nothing, keep the existing keys unchanged, and report the invalid project ID

#### Scenario: Rotate reports what happened by card confirmation and pending notices

- **WHEN** `agent-msg rotate --harness <h>` finishes Phase 3 after rotating keys and queueing rotate notices
- **THEN** if the card publish is not confirmed (error, timeout, lease lost before commit, or changed/damaged config), `rotate` SHALL exit 1 with `card: 'pending'` and state that it is not confirmed that the new card is published (with the reason) without saying to rotate again; if the card is published (`'published'` or `'mailroom'`) and one or more rotate notices remain pending (from a deferred publish such as HTTP 503/offline, a topic change, a drain error, or a running mailroom), `rotate` SHALL exit 0 with exact queued/published/pending counts and one note naming the pending count, the reason when there is one, not to rotate again, and any prerequisite (restarting the app on a config change or repairing `config.json` / running setup when damaged) before the mailroom sends them; and if the card is published and zero rotate notices are pending, `rotate` SHALL exit 0 with no note even if an error occurred after the last notice went out
