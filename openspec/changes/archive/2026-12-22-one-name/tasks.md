## 1. Scripted rename and manual adjustments

- [x] 1.1 Run `rename.sh` across tracked files outside `openspec/changes/archive/` and `spikes/`, including moving `plugins/*/skills/` folders
- [x] 1.2 Rebuild `test/core/fixtures/encoding-fixtures.json` and cross-check with `check-encoding-fixtures.py`; update hand-computed wire offsets, collapsed patterns, `heyfleet-orca` registration name, and `test/package-publish.test.js`
- [x] 1.3 Update `test/core/*.live.js` to require `HEYFLEET_LIVE_PROJECT` and `HEYFLEET_LIVE_ROBOT`

## 2. Spec and independent guard tests

- [x] 2.1 Create `openspec/changes/one-name/` with `proposal.md`, `tasks.md`, and `specs/identity-and-friends/spec.md`
- [x] 2.2 Write `interface.md` and have a separate test author write tests for the `One name, heyfleet` requirement and the old-name guard

## 3. Wording, version, build, and checks

- [x] 3.1 Update descriptions, tagline, short Google section in `README.md`, set version `0.2.0`, and run `npm run build`
- [x] 3.2 Run full `npm test`, `npm run spec:validate`, and four deliberate breaks in a scratch copy inside the task folder
- [x] 3.3 Address PR 174 review findings (Antigravity server key `heyfleet`, per-delivery refusal wording, restored Codex `send` with `from` case, proposal spec-exception note) and rerun checks
- [x] 3.4 Archive `openspec/changes/one-name/` as the last commit after review
