## Why

Someone who adds Heyfleet from the plugin directory of an app has the plugin, but no `heyfleet` command, no keys and no topics in Google Cloud. Nothing tells them so. The tools answer `not set up: run heyfleet setup --harness <app>`, and that command is not there: the next step they can really do is the install of the npm package. The READMEs, which the directories show, begin with that package and do not speak to these people (found on 2026-12-23, when the plugins were made ready for the directories).

## What Changes

- In an app that is not set up, the four tools name the install of the `heyfleet` command too, for a computer that does not have it. The answer stays one sentence and starts as before.
- The READMEs of the Claude Code, the GitHub Copilot and the Orca plugin say first what Heyfleet is good for. Then comes a part for people who installed from a directory: what is missing, the easy way, the way by hand, and where to go on. Further down, the pages say how to have the plugin only once, how such a copy is updated, and that command and plugin should have the same version. What happens when the versions differ is in `docs/design.md`, with its trial.
- The guide for an AI agent covers this way too.

## Impact

- `core/tool-server.js` and its copies, `plugins/antigravity/scripts/server.js`, `plugins/orca/bin/server.js`.
- `README.md`, the READMEs of the three plugins, `docs/agent-setup.md`, `docs/design.md`.
- `heyfleet doctor` and `rotate` keep their words: who reads them has the command. No new option, file or network call.
