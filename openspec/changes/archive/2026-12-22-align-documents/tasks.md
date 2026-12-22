## 1. Delta specs

- [x] 1.1 Update `identity-and-friends` delta spec (connect, topic preconditions and custom topics, project ID rule, npm package, friend states, rotation/address/removal/key-change cases, day-old card republish)
- [x] 1.2 Update `secure-messages` delta spec (cards are unsealed, carry a zero receiver with no outer receiver attribute, and carry no Google ID token; non-overlapping token check order)
- [x] 1.3 Update `message-delivery` delta spec (default topic names, remove owner-specific fallback setting, `send` 10 s timeout / `retry` / `lifetime`, Copilot and unknown-outcome hint exceptions)
- [x] 1.4 Update `harness-plugins` delta spec (repo name, copied vs live-folder installs, Claude Code deny hook, Codex off-switch, Antigravity `ORCA_` rule, reopener edge cases, unknown wake outcomes by harness, temporary reply-to question, `send` parameters, `doctor` Codex hooks check and harness help lines, remove owner-specific fallback setting)

## 2. Design document

- [x] 2.1 Correct `docs/design.md` across all sections for every requirement point, internal contradiction, stale statement, private path, and repo name
- [x] 2.2 Bring present-day facts from archived records into `docs/design.md` with their test marks and dates, and resolve or record open questions

## 3. Code comment and verification

- [x] 3.1 Fix the stale comment above `recordAttempt` in `core/notices.js` and run `npm run build` for plugin copies
- [x] 3.2 Validate specs with `npm run spec:validate`, verify scratch archive diff, and run affected build/package/layout tests
- [x] 3.3 Archive `openspec/changes/align-documents/` as the last commit after review
