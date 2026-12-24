## Why

An audit on 2026-12-23 compared the specs, the design, the skills and the code. In about sixty places a sentence still says what was true before an older change, or two texts disagree. Nothing breaks from it, but a reader is told something wrong.

## What Changes

- The four specs say what the code does: the reasons for "not sent", the notice that gets no second wake, the signs that an account label cannot have, the lines and exit codes of the commands, a removal by an older version, an install from an app's own directory, and the limits of the hooks after an update.
- Where a test has not settled a point, the text says so.
- `docs/design.md`, the five skills, the pages of the plugins, `AGENTS.md` and some comments follow.
- The tool server of the Claude Code plugin no longer takes two values that nothing used.
- The test of `orca-catalog.json` says when it compares nothing and why, and a new test keeps the Claude Code plugin from starting a program.

## Impact

- Specs: message-delivery, secure-messages, identity-and-friends, harness-plugins.
- No change to what Heyfleet does.
