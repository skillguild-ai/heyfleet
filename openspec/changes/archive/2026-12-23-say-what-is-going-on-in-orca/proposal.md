## Why

In Orca's status bar, Heyfleet shows the bare word `heyfleet`: no icon, and the same all day. The items next to it have an icon and say something. Someone who has just installed the plugin from Orca's plugin directory sees the same word, although nothing works before the setup.

## What Changes

- The item gets an icon and shows one of four things: all is well, a notice has just come in (for one minute, with the app that it came from), Heyfleet is not set up yet, or the Google login ran out. The tooltip says it in one sentence.
- A problem always wins over a new notice. The item goes back by itself.
- No text of a notice is shown there, and no name that a sender chose: only the usual name of the app, from a fixed list.
- The Orca mailroom reads what to show from its own store, once a second, and tells the worker only when it changes. Until now it told the worker only about the Google login.
- `statusBar.update` needs no capability (Orca's plugin reference, read on 2026-12-23), so the plugin asks for no new access.

## Impact

- `plugins/orca/lib/status.js` (new), `plugins/orca/bin/mailroom.js`, `plugins/orca/worker.mjs`, `plugins/orca/orca-plugin.json`.
- `docs/design.md` and `plugins/orca/README.md`.
- No change to `core/`, the wire format, the store's tables, the log lines or the answers of the tools.
