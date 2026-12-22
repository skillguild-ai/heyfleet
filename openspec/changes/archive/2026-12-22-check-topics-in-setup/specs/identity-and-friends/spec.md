## MODIFIED Requirements

### Requirement: One identity per person, machine and harness, made by the owner

The owner SHALL create an identity with one setup command (`agent-msg setup`, from the `@skillguild/agent-msg` npm package or a repo checkout) per machine and harness. Both Pub/Sub topics (default `messages` and `directory`, or the configured `--messages-topic` and `--directory-topic` names) SHALL already exist before setup runs, and setup SHALL NOT create topics. Setup SHALL check everything before it writes anything, including that the Google Cloud project ID is a standard project ID (6 to 30 lowercase letters, digits or hyphens, starting with a letter and not ending with a hyphen) and that both configured Pub/Sub topics exist. When one or both topics are missing, setup SHALL stop, write nothing, name every missing topic, and print the command that creates each (`gcloud pubsub topics create <name> --project <project>`, and `--message-retention-duration=31d` for the directory topic). When Google answers 403 (permission denied on `pubsub.topics.get`) for a topic, setup SHALL NOT stop for that alone; it SHALL go on and say in one line what could not be checked, without printing the owner's account name in that line or in missing-topic messages. Any other failure while checking a topic SHALL stop setup before writing anything. Setup SHALL be safe to run again: a repeat run, or a run after a half-finished one, keeps the same identity and keys, including when the topics cannot be read (403). An identity has a stable identity id of 128 random bits and four key pairs: X25519, ML-KEM-768, Ed25519 and ML-DSA-65. All chats in that harness on that machine share it. A name is addressed as `person/machine/harness/name`, optionally followed by `/chat`, and each part matches `[a-z0-9-]{1,32}`. Names are fixed: they are not renamed (owner, 2026-12-19, of bot names).

#### Scenario: Setup twice

- **WHEN** the owner runs setup for Claude Code on a machine, and runs it again with unchanged settings while the identity's own card is matching, unexpired and less than 24 hours old
- **THEN** the second run SHALL report "already set up" with the same friend code and change nothing; if the identity's own card is missing, expired, mismatched, or 24 hours old or older, the second run SHALL publish the card again and report that change rather than "already set up"

#### Scenario: Setup interrupted

- **WHEN** setup stops after making the keys but before creating the Google subscriptions
- **THEN** the next run SHALL keep those keys and finish the rest

#### Scenario: Signed out

- **WHEN** setup runs while gcloud is not signed in
- **THEN** it SHALL say "run: gcloud auth login" and SHALL have written nothing

#### Scenario: Two harnesses on one machine

- **WHEN** the owner sets up Claude Code and then Codex on the same Mac
- **THEN** they SHALL have different identity ids, keys and friend codes

#### Scenario: Topics must exist beforehand

- **WHEN** the owner prepares a Google Cloud project for setup
- **THEN** both the messages topic and the directory topic SHALL already exist, because setup SHALL NOT create topics

#### Scenario: Missing topic stops setup before writing

- **WHEN** setup runs and one or both configured topics (default or overridden by `--messages-topic` / `--directory-topic`) do not exist in the project
- **THEN** setup SHALL check both topics, stop before writing any file or folder or creating any subscription, name every missing topic, print `gcloud pubsub topics create <name> --project <project>` for a missing messages topic and `gcloud pubsub topics create <name> --message-retention-duration=31d --project <project>` for a missing directory topic, and print no owner account name in those messages

#### Scenario: Unreadable topic does not stop setup

- **WHEN** setup runs on a fresh or already set up machine and Google answers 403 (`pubsub.topics.get` denied) for one or both configured topics
- **THEN** setup SHALL NOT stop for that alone, SHALL go on as before, and SHALL say in one line what could not be checked without adding the owner's account name

#### Scenario: Invalid project ID refused

- **WHEN** setup receives a project ID that is not 6 to 30 lowercase letters, digits or hyphens starting with a letter and not ending with a hyphen (such as a legacy domain-scoped ID)
- **THEN** setup SHALL refuse it and write nothing

#### Scenario: Installed from npm

- **WHEN** the owner installs `@skillguild/agent-msg` from npm without checking out the repo
- **THEN** the `agent-msg` command SHALL provide `setup`, `doctor`, `rotate` and `connect`
