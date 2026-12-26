// Environment-variable check for Orca (docs/design.md, "Each plugin" and
// "Copilot plugin": Off-switch).
//
// Any `ORCA_` variable (including unknown names and empty values) switches
// every desktop plugin off, EXCEPT the launch variables handed over when
// Orca's computer use starts a desktop app (2026-12-25):
// - any variable starting with `ORCA_COMPUTER_`
// - `ORCA_APP_VERSION`
// - `ORCA_USER_DATA_PATH`
// - `ORCA_WSL_HOSTS_GATE_STATE`
//
// A desktop app started from a shell inside an Orca chat inherits that chat's
// other `ORCA_` variables and stays off; start the app from the Dock or by
// Orca's computer use.
//
// Keep this rule aligned with plugins/antigravity/sidecars/mailroom/start.sh.

export const ORCA_LAUNCH_PREFIX = 'ORCA_COMPUTER_';

export const ORCA_LAUNCH_VARS = Object.freeze([
  'ORCA_APP_VERSION',
  'ORCA_USER_DATA_PATH',
  'ORCA_WSL_HOSTS_GATE_STATE',
]);

const LAUNCH_VAR_SET = new Set(ORCA_LAUNCH_VARS);

export function isOrcaLaunchVar(name) {
  return name.startsWith(ORCA_LAUNCH_PREFIX) || LAUNCH_VAR_SET.has(name);
}

export function underOrca(env) {
  if (!env || typeof env !== 'object') return false;
  return Object.keys(env).some((name) => name.startsWith('ORCA_') && !isOrcaLaunchVar(name));
}
