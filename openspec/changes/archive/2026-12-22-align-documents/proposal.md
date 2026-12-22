## Why

Three consistency reviews on 2026-12-21 compared the specs, `docs/design.md`, and user-facing texts against each other and the code (issue 137). Later tasks had added behaviour without updating earlier sentences, leaving contradictions and undocumented rules across the specs and design.

## What Changes

- Align `identity-and-friends`, `secure-messages`, `message-delivery`, and `harness-plugins` specs with the shipped code and settled decisions from issue 137 (no behaviour change).
- Update `docs/design.md` to fix every internal contradiction, stale sentence, private note path, and missing mechanism, and bring in present-day facts that previously stood only in the archived records.
- Correct the stale "at most one repeat" comment above `recordAttempt` in `core/notices.js` and rebuild plugin copies with `npm run build`.

## Impact

- Documents only (`openspec/changes/align-documents/`, `docs/design.md`), plus one comment update in `core/notices.js` and its built copies under `plugins/*/core/notices.js`.
- No runtime behaviour changes; Copilot's literal `send` result string stays as the code gives it until issue 139, and setup's pre-write topic existence check is tracked in issue 138.
