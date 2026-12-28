// The Copilot plugin's extension: the start tool heyfleet_start_tools
// (scripts/start-tool.js; docs/design.md "Copilot plugin", "When Copilot did
// not start the tool server", 2026-12-28). Copilot starts it only when an
// agent calls the tool and marks that start; started any other way, it ends
// at once without joining the chat and without loading Copilot's SDK.
import { runExtension } from '../../../scripts/start-tool.js';

let joined = null;
if (process.env.COPILOT_EXTENSION_INITIALIZATION === 'module') {
  try {
    joined = await runExtension({
      env: process.env,
      join: async (config) => (await import('@microsoft/copilot-sdk/extension')).joinSession(config),
    });
  } catch {
    // a join that Copilot refuses leaves the plugin's hooks and tools as they are
  }
}
if (!joined) process.exit(0);
