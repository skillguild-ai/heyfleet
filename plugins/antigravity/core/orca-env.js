// Environment variables that Orca sets in its own agent chats, panes and
// terminals (docs/design.md, "Each plugin" and "Copilot plugin": Off-switch).
//
// Narrower than any `ORCA_*` prefix on purpose (2026-12-25): when Orca's
// computer use starts a desktop app, that app inherits computer-use helper and
// app-level variables (ORCA_COMPUTER_SIDECAR, ORCA_COMPUTER_SIDECAR_DEV_BUILD,
// ORCA_COMPUTER_USE_SCK_SCREENSHOTS, ORCA_APP_VERSION, ORCA_USER_DATA_PATH,
// ORCA_WSL_HOSTS_GATE_STATE), which do not mean an Orca chat. Checking only
// the chat, pane and terminal markers keeps apps started that way working
// while still switching every desktop plugin off inside Orca's chats and
// terminals (including when a marker such as ORCA_PANE_KEY is set empty).
//
// Keep this list aligned with plugins/antigravity/sidecars/mailroom/start.sh.

export const ORCA_CHAT_VARS = Object.freeze([
  'ORCA_AGENT_SESSION_ID',
  'ORCA_AGENT_SESSION_SPAWN_TOKEN',
  'ORCA_PANE_KEY',
  'ORCA_AGENT_PANE',
  'ORCA_TERMINAL_HANDLE',
  'ORCA_STRUCTURED_SESSION',
]);

const CHAT_VAR_SET = new Set(ORCA_CHAT_VARS);

export function underOrca(env) {
  if (!env || typeof env !== 'object') return false;
  return Object.keys(env).some((name) => CHAT_VAR_SET.has(name));
}
