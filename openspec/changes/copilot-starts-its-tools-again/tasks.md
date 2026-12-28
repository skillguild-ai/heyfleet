## 0. Study and specification

- [x] 0.1 Probe each way with a throwaway plugin, offline and in the live app (2026-12-28; see design.md)
- [ ] 0.2 The maintainer says yes to this change of the specification

## 1. Independent tests (red first)

- [ ] 1.1 A separate test author writes tests from the issue, this change and the public interface, with an injected chat and explicit events, and no sleep, real timeout or race against a fixed time: a start once after a load with Heyfleet's server failed or with no state; a start once after a failure event; a reload once when the server is not listed; nothing when it runs, is connected, starting, turned off, waiting for a sign-in or stopped; no second start or reload in the same bring-back; nothing without events; nothing where the plugin is off or the off-switch cannot tell; an error ends the look and changes nothing; overlapping events give one look; the log line after a start and after a reload, and nothing when the log cannot be written; the new agent line in the session-start hook
- [ ] 1.2 Run them before the code and read the expected failures

## 2. Implementation

- [ ] 2.1 Shared code in `core/` for the decision; `npm run build`
- [ ] 2.2 `plugins/copilot/com.github.copilot/extensions/heyfleet/extension.mjs`: off-switch, join, hand over
- [ ] 2.3 The new line in `plugins/copilot/scripts/session-start.js`
- [ ] 2.4 Bring every text in line: `docs/design.md` (replace "No JS extension"), `README.md`, `PRIVACY.md`, `docs/agent-setup.md`, `plugins/copilot/README.md`, the Copilot plugin's description and skill, and the other plugins' pages and skills where they speak of this gap

## 3. Checks

- [ ] 3.1 Run `npm test` under the hard time limit and `npm run spec:validate`
- [ ] 3.2 Run deliberate breaks in a scratch copy and confirm each is caught by a test without the clock
- [ ] 3.3 Live check with a test build in the GitHub Copilot app: the gap made in the order of the live round of 2026-12-27 that made it happen, the chat gets Heyfleet's tools back with no step by the user, and a healthy chat stays as it was; then the published release back in place

## 4. Review and archive

- [ ] 4.1 Answer the review round
- [ ] 4.2 Write the result with its date into `docs/design.md`
- [ ] 4.3 Archive this change as the last commit
