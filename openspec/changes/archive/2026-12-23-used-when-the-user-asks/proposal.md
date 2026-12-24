## Why

Heyfleet should be a plain tool: the agent uses it when its user asks for it or has allowed it, in the chat or in the instructions of a project, and otherwise leaves it alone. The texts of the plugins push an agent further than that (read on 2026-12-23):

- The skills for Claude Code, Antigravity and GitHub Copilot say to use it when the agent wants to tell another agent that something is done.
- The description of `whoami` says that a persistent chat calls it once with its name, which reads like something to do at the start of a chat.
- The skills hold a small procedure of questions for a chat with no name.
- In an app that is not set up, the tools answer "run heyfleet setup", which reads like an order.

## What Changes

- Mostly, text goes away. The five skills together are shorter than before.
- The descriptions of the five skills name the same occasions: the user asks the agent to contact another agent, or has allowed it to; the user asks about Heyfleet itself; or a notice comes in. A notice is for any contact, not only for finished work.
- The procedure for a chat with no name goes, and with it the requirement about the one question. The facts about a name stay, and a chat with no name sends with the `reply_to` that its user gives it. The requirement on a chat's identity says that a chat with no name can take one when its user asks for it. In its place, a few sentences, the same in all five skills: when the user first asks for Heyfleet, the agent may help them choose what is still open.
- The description of `whoami` says what it does.
- The answer `not set up` states what is missing. `doctor` and `rotate`, which the user runs, keep their words.
- The README says what a chat loads.

## Impact

- `plugins/*/skills/heyfleet/SKILL.md`, `core/tool-server.js` and its built copies, `plugins/orca/bin/server.js`.
- `README.md`, the pages of the plugins, `docs/design.md`.
- Only texts change. What wakes a chat, the hint, how a chat keeps its name, and the rules for reading and answering a notice stay as they are.
