// What each tool answers in an app that is not set up. It says what is missing, and
// does not tell the agent to run it: the user decides on a setup. It also names the
// install of the command: a plugin from an app's directory comes without it
// (2026-12-23). Written out here, not taken from the code.
export const notSetUp = (harness) =>
  `not set up: this app still needs heyfleet setup --harness ${harness} (and, if there is no heyfleet command yet, npm install -g @skillguild/heyfleet)`;
