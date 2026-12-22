## Why

Copilot's mailroom runs only in the tool server of a loaded Copilot chat, and the app unloads the last chat about 10 minutes after its window is hidden or covered. Two wake-on notices for a named Copilot chat lay unread for more than half an hour that way (issue 171, point 1; issue 177). The worker of the Orca plugin runs all the time while Orca is open, and already gives Claude Code this kind of service.

## What Changes

- The worker of the Orca plugin starts a third child, which runs Copilot's mailroom and waker under Copilot's own lease. It does so only while Copilot is set up and its heyfleet plugin is on.
- Right before a wake, that child asks whether the GitHub Copilot app itself runs. While it does not, nothing is sent and the try is kept.
- The waker moves from the Copilot plugin to `core/`, so that there is one, not two copies.
- Requirement "Copilot plugin in the desktop app only" says where the mailroom can run now, and a new requirement "Copilot's mailroom in the Orca plugin" says what the Orca plugin does.

## Impact

- `core/copilot-app.js`, `core/copilot-waker.js`, `core/copilot-server.js` (new in `core/`; the last two hold code moved out of `plugins/copilot/scripts/`), and the built copies in `plugins/*/core/`.
- `plugins/orca/worker.mjs`, `plugins/orca/bin/copilot.js`; `plugins/copilot/scripts/server.js` and `gate.js`.
- `docs/design.md`, `plugins/copilot/README.md`, `plugins/copilot/skills/heyfleet/SKILL.md`, `plugins/orca/README.md`.
- No change to `plugins/orca/orca-plugin.json`, permissions, wire format, or the database schema.
- Without Orca, or with its plugin off, nothing changes.
