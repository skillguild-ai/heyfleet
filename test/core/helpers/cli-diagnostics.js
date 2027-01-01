// Shared assertions for plain-word CLI diagnostics in setup, doctor, rotate,
// and cli (openspec/changes/ai-runs-heyfleet-commands, Group 2).
// Independent of production code: never imports diagnostic strings from core/.
//
// Outside `core/cli.js` usage text on exit 2 and Exception #4
// (`run: gcloud auth login` for missing/expired/unauthenticated Google sign-in),
// diagnostics MUST NOT order a human to type `heyfleet` CLI commands, `chmod`,
// or non-login `gcloud` commands.
import assert from 'node:assert/strict';

export const FORBIDDEN_CLI_ORDER =
  /\b(?:heyfleet\s+(?:setup|doctor|rotate|connect)(?!:)|run\s+(?:heyfleet|setup|doctor)|chmod|gcloud\s+(?:pubsub|services\s+enable|config\s+set))\b/i;

export const PLAIN_SETUP_RETRY =
  /\b(?:try|retry|repeat|finish|complete)\b[^.\n]*\bsetup\b|\bsetup\b[^.\n]*\bagain\b|\bset(?:ting)?\s+(?:it|[A-Z][\w -]*|this app|an app|Heyfleet)\s+up(?:\s+again)?\b|\bset\s+up\b[^.\n]*\bagain\b/i;

export const WAITING_MAIL_WARNING =
  /\blos(?:e|es|ing)\b[^.\n]*\bwaiting\b[^.\n]*\b(?:inbox\s+)?(?:mail|messages?|notices?)\b|\bwaiting\b[^.\n]*\b(?:inbox\s+)?(?:mail|messages?|notices?)\b[^.\n]*\blos(?:e|es|t)\b/i;

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const USER_DELETION_ACTOR =
  /\b(?:have\s+the\s+user\s+(?:fix\s+or\s+)?delete|the\s+user\s+(?:deletes?|must\s+delete|should\s+delete)|delete\s+(?:it|them|the\s+\w+)\s+yourself|you\s+(?:must\s+|should\s+)?delete)\b/i;

const AGENT_DELETION_ORDER =
  /\b(?:ask|tell|have|let)\s+(?:your|their|an?|the)\s+agent\b[^.;\n]*\bdelet(?:e|ing)\b|\b(?:your|their|an?|the)\s+agent\s+(?:should|can|may|will|must|to)?\s*delet(?:e|es|ing)\b/i;

const DELETED_BY_AGENT =
  /(?<!\bnever\s+)(?<!\bnot\s+)\bdelet(?:ed|ing)\s+by\s+(?:your|their|an?|the)\s+agent\b/i;

const RETRY_ACTION_RE =
  /\bask\s+(?:your|the|an?)\s+agent\s+to\s+(?:set\s+up|finish\s+setup|complete\s+setup|retry\s+setup|repeat\s+setup)(?:(?!\.(?:\s|$)|\n).)+/gi;

const APP_NAME_PATTERNS = {
  'claude-code': {
    name: 'Claude',
    expected: /\bClaude\b(?!\s+Code\b)/,
    others: [/\bCodex\b/i, /\bOrca\b/i, /\bAntigravity\b/i, /\b(?:GitHub\s+)?Copilot\b/i],
  },
  codex: {
    name: 'Codex',
    expected: /\bCodex\b/,
    others: [/\bClaude(?:\s+Code)?\b/i, /\bOrca\b/i, /\bAntigravity\b/i, /\b(?:GitHub\s+)?Copilot\b/i],
  },
  orca: {
    name: 'Orca',
    expected: /\bOrca\b/,
    others: [/\bClaude(?:\s+Code)?\b/i, /\bCodex\b/i, /\bAntigravity\b/i, /\b(?:GitHub\s+)?Copilot\b/i],
  },
  antigravity: {
    name: 'Antigravity',
    expected: /\bAntigravity\b/,
    others: [/\bClaude(?:\s+Code)?\b/i, /\bCodex\b/i, /\bOrca\b/i, /\b(?:GitHub\s+)?Copilot\b/i],
  },
  copilot: {
    name: 'GitHub Copilot',
    expected: /\bGitHub Copilot\b/,
    others: [/\bClaude(?:\s+Code)?\b/i, /\bCodex\b/i, /\bOrca\b/i, /\bAntigravity\b/i],
  },
};

export function assertNoCliOrder(text, label = 'diagnostic') {
  assert.equal(typeof text, 'string', `${label}: expected a string`);
  assert.doesNotMatch(text, FORBIDDEN_CLI_ORDER, `${label}: must not order a CLI command to type: ${text}`);
}

export function assertNoCliOrders(items, label = 'diagnostics') {
  for (const item of items) assertNoCliOrder(item, label);
}

// Whole-token match for a service host name (e.g., pubsub.googleapis.com),
// rejecting prefix/suffix lookalikes while tolerating surrounding punctuation.
export function hasServiceToken(text, service) {
  return String(text)
    .split(/[^a-z0-9.-]+/i)
    .some((tok) => tok.replace(/\.+$/, '') === service);
}

// Whole-token match for `project <id>` so `proj-b` never matches `proj-b-old`.
export function assertProjectToken(text, project, label = 'diagnostic') {
  assert.equal(typeof text, 'string', `${label}: expected a string`);
  assert.match(
    text,
    new RegExp(`\\bproject\\s+${escapeRe(project)}(?![a-z0-9-])`),
    `${label}: must name exact project ${project}: ${text}`,
  );
}

// Protected deletions must stay explicitly with the user (never letting
// "Google Cloud Console" or "Finder" alone stand in for the human actor)
// and must never instruct an agent to perform the deletion.
export function assertUserOnlyDeletion(text, label = 'deletion advice') {
  assert.equal(typeof text, 'string', `${label}: expected a string`);
  assert.match(text, /\bdelet(?:e|ing)\b/i, `${label}: must mention deleting: ${text}`);
  assert.match(
    text,
    USER_DELETION_ACTOR,
    `${label}: must explicitly leave deletion to the user (not merely name a console or file manager): ${text}`,
  );
  assert.doesNotMatch(
    text,
    AGENT_DELETION_ORDER,
    `${label}: must never instruct an agent to delete: ${text}`,
  );
  assert.doesNotMatch(
    text,
    DELETED_BY_AGENT,
    `${label}: must never say deletion is performed by an agent: ${text}`,
  );
}

export function assertWaitingMailWarning(text, label = 'subscription deletion warning') {
  assert.equal(typeof text, 'string', `${label}: expected a string`);
  assert.match(
    text,
    WAITING_MAIL_WARNING,
    `${label}: must warn that deleting a subscription loses waiting inbox messages/mail: ${text}`,
  );
}

// Extract the setup retry action clause itself, isolated from any earlier error
// description so app name, project ID, and topic names are checked inside the
// retry instruction rather than accidentally matching the error preamble.
export function extractSetupRetryAction(text, label = 'setup retry advice') {
  assert.equal(typeof text, 'string', `${label}: expected a string`);
  const matches = [...text.matchAll(RETRY_ACTION_RE)].map((m) => m[0].trim());
  assert.ok(matches.length > 0, `${label}: must contain an isolated setup retry action clause: ${text}`);
  return matches.at(-1);
}

export function assertSetupRetryAction(
  text,
  {
    harness = 'codex',
    project,
    expectProject = false,
    topicFlags = [],
    forbiddenProjects = [],
  } = {},
  label = 'setup retry advice',
) {
  assertNoCliOrder(text, label);
  const clause = extractSetupRetryAction(text, label);
  assert.match(clause, PLAIN_SETUP_RETRY, `${label}: retry action must use plain setup-retry wording: ${clause}`);

  const app = APP_NAME_PATTERNS[harness];
  assert.ok(app, `${label}: unknown harness ${harness}`);
  assert.match(clause, app.expected, `${label}: retry action must name ${app.name}: ${clause}`);
  for (const other of app.others) {
    assert.doesNotMatch(clause, other, `${label}: retry action must not name another app (${other}): ${clause}`);
  }

  for (const badProj of forbiddenProjects) {
    assert.ok(!text.includes(badProj), `${label}: must not leak forbidden project ${badProj}: ${text}`);
  }

  if (expectProject) {
    assert.ok(typeof project === 'string' && project.length > 0, `${label}: expectProject requires project`);
    assertProjectToken(clause, project, `${label} retry action`);
  }

  for (const [flag, value] of topicFlags) {
    const kind =
      flag === '--messages-topic'
        ? 'messages'
        : flag === '--directory-topic'
          ? 'directory'
          : null;
    assert.ok(kind, `${label}: unsupported topic flag ${flag}`);
    assert.match(
      clause,
      new RegExp(`\\b${kind}\\s+topic\\s+${escapeRe(value)}(?![A-Za-z0-9._~+%-])`),
      `${label}: retry action must name exact ${kind} topic ${value}: ${clause}`,
    );
  }

  return clause;
}
