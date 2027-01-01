// Checks what each tool answers in an app that is not set up (spec
// harness-plugins "The same tools everywhere", scenario "Tool server started
// before setup"). Independent of core/tool-server.js: never imports
// notSetUpText or APP_NAMES from production code.
import assert from 'node:assert/strict';

export const APP_NAME = Object.freeze({
  'claude-code': 'Claude',
  codex: 'Codex',
  orca: 'Orca',
  antigravity: 'Antigravity',
  copilot: 'GitHub Copilot',
});

export const AGENT_SETUP_URL = 'https://github.com/skillguild-ai/heyfleet/blob/main/docs/agent-setup.md';

export const FORBIDDEN_CLI =
  /\b(?:heyfleet\s+(?:setup|doctor|rotate|connect)|npm\s+install|gcloud)\b|--(?:harness|machine|project)\b|fix it or run setup/i;

export function assertNotSetUp(text, harness, label = harness) {
  assert.equal(typeof text, 'string', `${label}: expected a string`);
  assert.match(text, /^not set up:/, `${label}: must start with "not set up:": ${text}`);
  assert.ok(!text.includes('\n'), `${label}: must be one sentence (no newline): ${text}`);
  const withoutUrl = text.replaceAll(AGENT_SETUP_URL, '<url>');
  assert.doesNotMatch(withoutUrl, /[.!?]\s+\S/, `${label}: must be one sentence: ${text}`);
  const app = APP_NAME[harness] ?? harness;
  assert.ok(text.includes(app), `${label}: must name ${app}: ${text}`);
  assert.match(withoutUrl, /\bask\b.*\bagent\b/i, `${label}: must tell the user to ask their agent: ${text}`);
  assert.match(withoutUrl, /\bset\s+(?:it\s+|Heyfleet\s+)?up\b|\bset\s+up\s+Heyfleet\b/i, `${label}: must mention setting up Heyfleet: ${text}`);
  assert.ok(text.includes(AGENT_SETUP_URL), `${label}: must point the agent to ${AGENT_SETUP_URL}: ${text}`);
  assert.match(withoutUrl, /\bonly\s+(?:if|when)\s+(?:the\s+user|you)\s+asks?\b/i, `${label}: must state the agent follows the guide only if the user asks: ${text}`);
  assert.doesNotMatch(text, FORBIDDEN_CLI, `${label}: must not name a CLI command to type: ${text}`);
}

export function assertNotSetUpResult(result, harness, label = harness) {
  assert.equal(result?.isError, true, `${label}: isError must be true`);
  assert.equal(Array.isArray(result?.content), true, `${label}: content must be an array`);
  assert.equal(result.content.length, 1, `${label}: one text item`);
  assert.equal(result.content[0]?.type, 'text', `${label}: text content`);
  assertNotSetUp(result.content[0].text, harness, label);
}
