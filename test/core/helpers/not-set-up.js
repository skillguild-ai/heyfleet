// What each tool answers in an app that is not set up. It also names the
// install of the command: a plugin from an app's directory comes without it
// (2026-12-23). Written out here, not taken from the code.
export const notSetUp = (harness) =>
  `not set up: run heyfleet setup --harness ${harness} (if there is no heyfleet command yet, first run npm install -g @skillguild/heyfleet)`;
