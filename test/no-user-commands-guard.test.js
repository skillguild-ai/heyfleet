// Regression guard for the OpenSpec change `ai-runs-heyfleet-commands`
// (2026-12-31 / 2027-01-01): ensures no user-facing README, plugin README,
// PRIVACY.md, docs/design.md, panel, status bar, skill, runtime diagnostic,
// or OpenSpec spec regresses to ordering a human user to type commands outside
// the four recorded exceptions:
//   1. GitHub Copilot `/mcp reload` fallback after `heyfleet_start_tools`
//      fails, cannot confirm, or cannot load;
//   2. Headless Linux Orca server startup
//      (`ORCA_SERVE_RUNTIME=electron orca-ide serve`);
//   3. OS password elevation (`sudo`/Homebrew), a hard sandbox blocking agent
//      execution, or non-directory local Orca install/update approval
//      (`--approve <fingerprint>`);
//   4. Google sign-in (`gcloud auth login`), kept strictly user-run with the
//      agent giving the command to the user.
//
// Written from the specification, not from the edited docs:
//   - openspec/changes/ai-runs-heyfleet-commands/proposal.md
//   - openspec/changes/ai-runs-heyfleet-commands/design.md
//   - openspec/changes/ai-runs-heyfleet-commands/tasks.md (4.1)
//   - openspec/changes/ai-runs-heyfleet-commands/specs/{harness-plugins,
//     identity-and-friends,message-delivery}/spec.md

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { repoRoot } from './core/helpers/procs.js';

const APPS = ['claude-code', 'codex', 'orca', 'antigravity', 'copilot'];
const DIRECTORY_APPS = ['claude-code', 'copilot', 'orca'];
const PLUGIN_README = (app) => `plugins/${app}/README.md`;
const SKILL_FILE = (app) => `plugins/${app}/skills/heyfleet/SKILL.md`;
const AGENT_SETUP_URL = 'https://github.com/skillguild-ai/heyfleet/blob/main/docs/agent-setup.md';

const RUNTIME_FILES = [
  // Panels
  'core/views.js',
  'core/panel.js',
  'plugins/claude-code/hooks/mod.js',
  'plugins/orca/src/panel.tsx',
  // Orca status bar and daemon startup logs
  'plugins/orca/worker.mjs',
  'plugins/orca/bin/mailroom.js',
  'plugins/antigravity/sidecars/mailroom/main.js',
  'plugins/antigravity/sidecars/mailroom/start.sh',
  // Core user-facing runtime strings
  'core/tool-server.js',
  'core/tools.js',
  'core/problems.js',
  'core/connect.js',
  'core/setup.js',
  'core/rotate.js',
];

const CHANGE = 'ai-runs-heyfleet-commands';
const DELTA_SPECS = ['harness-plugins', 'identity-and-friends', 'message-delivery'];
const ALL_MAIN_SPECS = [
  'chat-views',
  'harness-plugins',
  'identity-and-friends',
  'message-delivery',
  'secure-messages',
];

const read = (rel) => {
  try {
    return fs.readFileSync(path.join(repoRoot, rel), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
};

// Locate the change folder whether open or archived under
// openspec/changes/archive/<YYYY-MM-DD>-ai-runs-heyfleet-commands/.
function resolveChangeDir(root = repoRoot) {
  const open = `openspec/changes/${CHANGE}`;
  if (fs.existsSync(path.join(root, open, 'design.md'))) return open;
  const archive = 'openspec/changes/archive';
  let dated = [];
  try {
    dated = fs.readdirSync(path.join(root, archive))
      .filter((name) => new RegExp(`^\\d{4}-\\d{2}-\\d{2}-${CHANGE}$`).test(name))
      .map((name) => `${archive}/${name}`)
      .filter((dir) => fs.existsSync(path.join(root, dir, 'design.md')));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (dated.length === 1) return dated[0];
  return null;
}

const CHANGE_DIR = resolveChangeDir();

// ============================================================ Markdown helpers

// Strip `## For developers` (and its ###+ subsections) outside fenced blocks.
export function stripDeveloperSections(markdown) {
  const lines = markdown.split(/\r?\n/);
  const out = [];
  let fence = null;
  let skippingLevel = null;

  for (const line of lines) {
    const fenceOpen = !fence && line.match(/^(?:\s|>|[-*+]\s|\d+[.)]\s)*(`{3,}(?!.*`)|~{3,})/);
    const fenceClose = fence && line.match(/^[\s>]*(`{3,}|~{3,})\s*$/);
    if (fence) {
      if (fenceClose && fenceClose[1][0] === fence[0] && fenceClose[1].length >= fence.length) fence = null;
      if (skippingLevel === null) out.push(line);
      continue;
    }
    if (fenceOpen) {
      fence = fenceOpen[1];
      if (skippingLevel === null) out.push(line);
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (heading) {
      const level = heading[1].length;
      const title = heading[2];
      if (skippingLevel !== null && level <= skippingLevel) skippingLevel = null;
      if (skippingLevel === null && /^For developers\b/i.test(title)) {
        skippingLevel = level;
        continue;
      }
    }
    if (skippingLevel === null) out.push(line);
  }
  return out.join('\n');
}

// Extract one section from a heading matching `headingRe` (outside fences)
// down to the next heading of the same or higher level (outside fences).
export function sectionOf(markdown, headingRe) {
  const lines = markdown.split(/\r?\n/);
  let fence = null;
  let start = -1;
  let level = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (fence) {
      const close = line.match(/^[\s>]*(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      continue;
    }
    const open = line.match(/^(?:\s|>|[-*+]\s|\d+[.)]\s)*(`{3,}(?!.*`)|~{3,})/);
    if (open) { fence = open[1]; continue; }
    const m = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (!m) continue;
    if (start < 0) {
      if (headingRe.test(line)) { start = i; level = m[1].length; }
    } else if (m[1].length <= level) {
      return lines.slice(start, i).join('\n');
    }
  }
  return start < 0 ? '' : lines.slice(start).join('\n');
}

// Return every fenced code block with its language, joined command lines, and
// the last few preceding non-empty prose lines for exception-context checks.
export function fencedBlocksOf(markdown) {
  const lines = markdown.split(/\r?\n/);
  const blocks = [];
  const recentProse = [];
  let fence = null;
  let lang = '';
  let body = [];
  let preceding = '';

  for (const line of lines) {
    if (fence) {
      const close = line.match(/^[\s>]*(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) {
        const joined = body.join('\n').replace(/\\\n\s*/g, ' ').split('\n')
          .map((l) => l.trim().replace(/^\$\s+/, ''))
          .filter((l) => l && !l.startsWith('#'));
        blocks.push({ lang, lines: joined, precedingContext: preceding });
        fence = null;
        lang = '';
        body = [];
        preceding = '';
        continue;
      }
      body.push(line);
      continue;
    }
    const open = line.match(/^(?:\s|>|[-*+]\s|\d+[.)]\s)*(`{3,}(?!.*`)|~{3,})(.*)$/);
    if (open && !open[2].includes('`')) {
      fence = open[1];
      lang = open[2].trim().toLowerCase();
      preceding = recentProse.slice(-3).join(' ');
      continue;
    }
    if (line.trim()) {
      recentProse.push(line.trim());
      if (recentProse.length > 6) recentProse.shift();
    }
  }
  return blocks;
}

// Mask fenced code blocks so prose scanners inspect only non-fenced text.
function stripFences(markdown) {
  const lines = markdown.split(/\r?\n/);
  const out = [];
  let fence = null;
  for (const line of lines) {
    if (fence) {
      const close = line.match(/^[\s>]*(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      out.push('');
      continue;
    }
    const open = line.match(/^(?:\s|>|[-*+]\s|\d+[.)]\s)*(`{3,}(?!.*`)|~{3,})(.*)$/);
    if (open && !open[2].includes('`')) {
      fence = open[1];
      out.push('');
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

// Paragraphs, list items, blockquotes, and table cells with wrapped lines joined.
export function proseBlocksOf(markdown) {
  const blocks = [];
  let current = null;
  const close = () => {
    if (current !== null && current.trim()) blocks.push(current.trim());
    current = null;
  };
  for (const line of stripFences(markdown).split(/\r?\n/)) {
    if (!line.trim()) { close(); continue; }
    if (/^\s*\|/.test(line)) {
      close();
      // Skip separator rows like |---|---|
      if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) continue;
      // Split table rows into individual cells so left/right columns do not bleed together.
      const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()).filter(Boolean);
      for (const cell of cells) blocks.push(cell);
      continue;
    }
    if (/^\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>)/.test(line)) {
      close();
      current = line.replace(/^\s*(?:[-*+]\s|\d+[.)]\s|>\s?)/, '');
      continue;
    }
    current = current === null ? line : `${current} ${line.trim()}`;
  }
  close();
  return blocks;
}

export function proseSentencesOf(markdown) {
  return proseBlocksOf(markdown).flatMap((block) =>
    block.split(/(?<=[.!?])\s+(?=[A-Z`"“'*(\[_])/),
  );
}

// ============================================================ command patterns

// Commands that normal human users must not be told to type outside the four
// recorded exceptions. Note: `heyfleet setup:` (with colon) is CLI output, not
// a command to run; `gcloud auth login` is Exception 4 and intentionally excluded.
const FORBIDDEN_CMD = new RegExp([
  String.raw`\b(?:npx\s+(?:-y\s+)?(?:@skillguild\/)?)?(?:node\s+core\/cli\.js|heyfleet)\s+(?:setup|doctor|rotate|connect)\b(?!:)`,
  String.raw`\bnpm\s+(?:install|i|uninstall|rm|remove)\b`,
  String.raw`\bchmod\b(?:\s+[0-7]{3,4}|\s+[ugoa+-]+[rwx]+)`,
  String.raw`\brm\s+-[a-zA-Z]*r[a-zA-Z]*\s+[^\n` + '`' + String.raw`]*\.heyfleet\b`,
  String.raw`\bbrew\s+install\b`,
  String.raw`\b(?:claude|codex|agy|copilot|orca(?:-ide)?)\s+plugin\s+(?:marketplace|install|add|uninstall|remove|update|restart|dev)\b`,
  String.raw`\borca(?:-ide)?\s+bot\s+tools\s+(?:add|rm|remove)\b`,
  String.raw`\bgcloud\s+(?:projects|services|pubsub)\b`,
].join('|'), 'i');

// Generic prose orders telling a human to run a CLI command without writing
// the full binary name (e.g. "run the command in that line", "run setup for that app again").
const GENERIC_HUMAN_RUN = new RegExp([
  String.raw`\brun\s+(?:the\s+)?(?:` + '`?' + String.raw`heyfleet\s+setup` + '`?' + String.raw`\s+)?command\s+in\s+that\s+line\b`,
  String.raw`\brun\s+setup\s+for\s+that\s+app\b`,
  String.raw`\brun\s+` + '`?' + String.raw`doctor` + '`?' + String.raw`\s+again\b`,
  String.raw`\brun\s+the\s+` + '`?' + String.raw`npm` + '`?' + String.raw`\s+line\b`,
  String.raw`\brun\s+step\s+\d+\s+again\b`,
].join('|'), 'i');

const NEGATED_ORDER = /\b(?:do\s+not|don't|never|no\s+need\s+to|not\s+need\s+to|need\s+not|without\s+(?:running|typing|requiring)|instead\s+of\s+(?:running|typing)|not\s+for\s+`|never\s+runs?)\b/i;

const NEGATED_BEFORE_VERB = /(?:\b(?:do\s+not|don't|never|not|no\s+need\s+to|not\s+need\s+to|need\s+not|without|instead\s+of|rather\s+than|shall\s+not|must\s+not|cannot|can't|does\s+not|doesn't)\b)(?:\s+[\w'`-]+){0,3}\s*$/i;

const AGENT_ACTOR = /\b(?:ask|tell|let|have)s?\s+(?:your|the|an)\s+(?:AI\s+)?(?:agent|bot)\b|\b(?:your|the|an)\s+(?:AI\s+)?(?:agent|bot)\s+(?:runs?|executes?|calls?|uses?|compares?|updates?|installs?|removes?|uninstalls?|checks?|can\s+run|may\s+run|will\s+run)\b|\bit\s+(?:runs?|compares?|checks?|updates?|installs?|removes?|uninstalls?|uses?)\b/i;

const IMPERATIVE_HUMAN_ORDER = /\b(?:run|type|enter|execute)\b|\bwith\s+\[?Homebrew\]?(?:\([^)]*\))?:\s*`?brew\s+install\b/i;

const GCLOUD_LOGIN_RE = /`?gcloud\s+auth\s+login`?\b/i;

// Detect any prose reversing Exception 4 (asking an agent to run `gcloud auth
// login`, claiming an agent runs/may run `gcloud auth login`, or saying Google
// sign-in is no longer user-run). Prohibitions like "never runs `gcloud auth
// login`" or "SHALL NOT run `gcloud auth login`" remain allowed.
export function findAgentGcloudLoginViolations(file, markdown) {
  const hits = [];
  // Match asking/telling/letting an agent directly run or sign in with
  // `gcloud auth login`, without flagging guidance that asks an agent to
  // show or give the user the command to run themselves.
  const askAgentLogin = /\b(?:ask|tell|let|have)s?\s+(?:your|the|an)\s+(?:AI\s+)?(?:agent|bot)\s+(?:to\s+)?(?:run|execute|call|invoke|handle|do|sign\s+in\s+with)\b[^.;]{0,45}`?gcloud\s+auth\s+login`?\b/i;
  const agentRunsLogin = /\b(?:(?:your|the|an)\s+)?(?:AI\s+)?(?:agent|bot)\s+(?:(?:MAY|SHALL|MUST|can|may|will|should)\s+)?(?:runs?|executes?|calls?|invokes?|signs?\s+in\s+with)\b[^.;]{0,45}`?gcloud\s+auth\s+login`?\b/i;
  const runsLoginItself = /\b(?:runs?|running|executes?|invokes?)\s+`?gcloud\s+auth\s+login`?\s+(?:itself|themselves|for\s+(?:you|the\s+user)|automatically)\b/i;
  const negatedUserRun = /\b(?:no\s+longer|not|never|stopped\s+being)\s+(?:strictly\s+)?user-run\b/i;

  for (const sentence of proseSentencesOf(markdown)) {
    if (!GCLOUD_LOGIN_RE.test(sentence)) continue;
    const clauses = sentence.split(/[;]|(?:\s+[—–]\s+)/);
    for (const clause of clauses) {
      if (!GCLOUD_LOGIN_RE.test(clause) && !negatedUserRun.test(clause)) continue;

      if (negatedUserRun.test(clause) && GCLOUD_LOGIN_RE.test(sentence)) {
        hits.push(`${file}: reverses user-only gcloud auth login rule: ${clause.trim().slice(0, 220)}`);
        continue;
      }

      const askMatch = clause.match(askAgentLogin);
      if (askMatch) {
        const before = clause.slice(Math.max(0, askMatch.index - 35), askMatch.index);
        if (!NEGATED_BEFORE_VERB.test(before)) {
          hits.push(`${file}: tells user to ask an agent to run gcloud auth login: ${clause.trim().slice(0, 220)}`);
          continue;
        }
      }

      const agentMatch = clause.match(agentRunsLogin);
      if (agentMatch) {
        const verbOffset = agentMatch[0].search(/\b(?:MAY|SHALL|MUST|can|may|will|should|runs?|executes?|calls?|invokes?)\b/i);
        const beforeVerb = clause.slice(Math.max(0, agentMatch.index + verbOffset - 35), agentMatch.index + verbOffset);
        if (!NEGATED_BEFORE_VERB.test(beforeVerb)) {
          hits.push(`${file}: claims an agent runs gcloud auth login: ${clause.trim().slice(0, 220)}`);
          continue;
        }
      }

      const itselfMatch = clause.match(runsLoginItself);
      if (itselfMatch) {
        const beforeVerb = clause.slice(Math.max(0, itselfMatch.index - 35), itselfMatch.index);
        // Only flag when not negated, not speaking of "the user running gcloud
        // auth login themselves", and not asking an agent to show/give the command.
        const userSubject = /\b(?:the\s+|your\s+)?(?:user|owner|human)\b[^.;]{0,25}$/i.test(beforeVerb);
        const guidanceOnly = /\b(?:show|give|tell)s?\s+(?:you|them|the\s+user|your\s+user)\b/i.test(clause);
        if (!NEGATED_BEFORE_VERB.test(beforeVerb) && !userSubject && !guidanceOnly) {
          hits.push(`${file}: claims gcloud auth login runs itself/via agent: ${clause.trim().slice(0, 220)}`);
        }
      }
    }
  }

  return hits;
}

function isException3Fence(line, precedingContext) {
  // Non-directory local Orca install/update approval with --approve <fingerprint>
  if (/\borca(?:-ide)?\s+plugin\s+(?:install|update)\b/i.test(line) && /--approve\b/i.test(line)) {
    return /\b(?:approv|fingerprint|outside\s+Orca'?s\s+(?:plugin\s+)?directory|local)\b/i.test(precedingContext);
  }
  // OS password elevation with sudo when explicitly framed as an elevation/permission fallback
  if (/^sudo\s+/i.test(line)) {
    return /\b(?:EACCES|password|elevat|permission|sandbox)\b/i.test(precedingContext);
  }
  return false;
}

function isException3Prose(sentence) {
  // OS password elevation (sudo/Homebrew), hard sandbox blocking agent execution,
  // or non-directory local Orca install/update --approve <fingerprint> approval.
  if (/\b(?:sudo|password\s+elevat|OS\s+password|EACCES|hard\s+sandbox|sandbox\s+(?:blocks?|prevents?))\b/i.test(sentence)) {
    return true;
  }
  if (/--approve\b/i.test(sentence) && /\b(?:approv|fingerprint|local|non-directory|outside)\b/i.test(sentence)) {
    return true;
  }
  return false;
}

// Check fenced blocks and imperative human prose in a user-facing Markdown text.
function findHumanCommandViolations(file, markdown) {
  const hits = [];

  for (const block of fencedBlocksOf(markdown)) {
    for (const line of block.lines) {
      if (!FORBIDDEN_CMD.test(line)) continue;
      if (isException3Fence(line, block.precedingContext)) continue;
      hits.push(`${file}: forbidden command in fenced code block: ${line}`);
    }
  }

  for (const sentence of proseSentencesOf(markdown)) {
    if (isException3Prose(sentence)) continue;

    // Scope exemptions strictly to each clause so an "ask your agent ..." or
    // negation in one semicolon/dash-separated clause never excuses a direct
    // human command order in another clause.
    const clauses = sentence.split(/[;]|(?:\s+[—–]\s+)|\.\s+/);
    for (const clause of clauses) {
      if (isException3Prose(clause)) continue;

      const genericMatch = clause.match(GENERIC_HUMAN_RUN);
      if (genericMatch) {
        const before = clause.slice(Math.max(0, genericMatch.index - 40), genericMatch.index);
        if (!NEGATED_BEFORE_VERB.test(before) && !AGENT_ACTOR.test(clause)) {
          hits.push(`${file}: tells a human to run a command: ${clause.trim().slice(0, 220)}`);
        }
        continue;
      }

      if (!FORBIDDEN_CMD.test(clause)) continue;
      const impMatch = clause.match(IMPERATIVE_HUMAN_ORDER);
      if (!impMatch) continue;
      const beforeImp = clause.slice(Math.max(0, impMatch.index - 40), impMatch.index);
      if (NEGATED_BEFORE_VERB.test(beforeImp) || NEGATED_ORDER.test(beforeImp)) continue;
      if (AGENT_ACTOR.test(clause)) continue;
      hits.push(`${file}: orders a human to run a command in prose: ${clause.trim().slice(0, 220)}`);
    }
  }

  hits.push(...findAgentGcloudLoginViolations(file, markdown));
  return hits;
}

// ============================================================ 1. User-facing READMEs

export function checkUserReadme(file, text) {
  const hits = [];
  const userPart = stripDeveloperSections(text);

  if (/\bOr do it yourself\b/i.test(userPart)) {
    hits.push(`${file}: contains manual "Or do it yourself" terminal setup block`);
  }

  if (file === 'README.md') {
    const everyday = sectionOf(userPart, /^##\s+Everyday use\b/i);
    if (everyday && /^###\s+Commands\b/im.test(everyday)) {
      hits.push(`${file}: "## Everyday use" still contains a "### Commands" subsection`);
    }
  }

  if (/\bwhich\s+`?doctor`?\s+shows\b/i.test(userPart)) {
    hits.push(`${file}: still says "which doctor shows" instead of panel Copy button or whoami`);
  }
  for (const sentence of proseSentencesOf(userPart)) {
    if (/\bfriend\s+code\b/i.test(sentence)
      && /\b(?:from|in|via|which|shows?|run(?:ning)?)\b[^.]{0,40}\b`?(?:heyfleet\s+)?doctor`?\b/i.test(sentence)
      && !/\b(?:not|never|instead\s+of|rather\s+than)\b/i.test(sentence)) {
      hits.push(`${file}: tells human users to get friend codes from doctor: ${sentence.slice(0, 220)}`);
    }
  }

  hits.push(...findHumanCommandViolations(file, userPart));
  return hits;
}

export function checkReadmeOnboarding(file, text) {
  const hits = [];
  const userPart = stripDeveloperSections(text);
  if (!userPart.includes(AGENT_SETUP_URL)) {
    hits.push(`${file}: user-facing setup/install section does not offer the ${AGENT_SETUP_URL} prompt`);
  }
  const hasPromptBlockquote = userPart.split(/\r?\n/).some(
    (line) => /^>\s+/.test(line) && line.includes(AGENT_SETUP_URL),
  );
  if (!hasPromptBlockquote) {
    hits.push(`${file}: missing a "> ..." blockquote prompt linking to ${AGENT_SETUP_URL} for pasting into an AI chat`);
  }
  return hits;
}

export function checkRootReadmeRemovalAndTroubleshooting(text) {
  const hits = [];
  const userPart = stripDeveloperSections(text);

  const removeSection = sectionOf(userPart, /^##\s+Remove everything\b/i);
  if (!removeSection) {
    hits.push('README.md: missing "## Remove everything" section');
  } else {
    if (!/\b(?:ask|tell)\b[^.]{0,35}\bagent\b|\byour agent\b/i.test(removeSection)) {
      hits.push('README.md: "## Remove everything" does not guide the user to ask their agent to uninstall plugins/package');
    }
    if (!(/\b(?:Trash|Finder|file manager)\b/i.test(removeSection) && /~\/\.heyfleet|\.heyfleet\b/i.test(removeSection))) {
      hits.push('README.md: "## Remove everything" does not guide the user to move ~/.heyfleet to Trash in Finder/file manager');
    }
  }

  const wrongSection = sectionOf(userPart, /^##\s+When something is wrong\b/i);
  if (!wrongSection) {
    hits.push('README.md: missing "## When something is wrong" section');
  } else {
    if (!/\b(?:ask|tell)\b[^.]{0,35}\bagent\b/i.test(wrongSection)) {
      hits.push('README.md: "## When something is wrong" does not guide the user to ask their agent');
    }
    if (!/\bgcloud auth login\b/.test(wrongSection)) {
      hits.push('README.md: "## When something is wrong" lost the recorded gcloud auth login exception');
    }
    if (!/\/mcp reload/.test(wrongSection)) {
      hits.push('README.md: "## When something is wrong" lost the recorded Copilot /mcp reload exception');
    }
  }

  return hits;
}

export function checkOrcaStatusBarTable(text) {
  const hits = [];
  const userPart = stripDeveloperSections(text);
  const rows = userPart.split(/\r?\n/).filter((line) => /^\s*\|/.test(line));
  const problemRow = rows.find((r) => /`Heyfleet problem`/.test(r));
  const loginRow = rows.find((r) => /`Google login`/.test(r));
  if (!problemRow) {
    hits.push('plugins/orca/README.md: missing `Heyfleet problem` row in status-bar table');
  } else {
    if (!/\b(?:ask|tell)\b[^|]{0,45}\b(?:Orca\s+)?(?:bot|agent)\b/i.test(problemRow)) {
      hits.push(`plugins/orca/README.md: status-bar "Heyfleet problem" row does not guide the user to ask a bot/agent: ${problemRow}`);
    }
    if (/\bRun\s+`?heyfleet\s+doctor\b/i.test(problemRow)) {
      hits.push(`plugins/orca/README.md: status-bar "Heyfleet problem" row still tells the user to run heyfleet doctor: ${problemRow}`);
    }
  }
  if (!loginRow || !/\bgcloud auth login\b/.test(loginRow)) {
    hits.push('plugins/orca/README.md: status-bar "Google login" row must keep the gcloud auth login exception');
  }
  return hits;
}

// ============================================================ 2. PRIVACY.md

export function checkPrivacy(text) {
  const hits = [];
  hits.push(...findHumanCommandViolations('PRIVACY.md', text));

  if (/\bwith\s+the\s+command\s+in\s+our\s+README\b/i.test(text)) {
    hits.push('PRIVACY.md: still contains stale manual phrasing "with the command in our README"');
  }

  const blocks = proseBlocksOf(text);
  const hasFreeChatNote = blocks.some(
    (b) => /chats\.log/i.test(b) && /\bfreed\b/i.test(b),
  ) && blocks.some(
    (b) => /`friends`\s+`free`|friends\s+free|\bfreed\b/i.test(b),
  );
  if (!hasFreeChatNote) {
    hits.push('PRIVACY.md: missing free-chat-name privacy note (freed in chats.log / friends free)');
  }

  const hasSubmissionIdNote = blocks.some(
    (b) => /\bsubmission\s+ID\b/i.test(b) && /\bCodex\b/.test(b),
  );
  if (!hasSubmissionIdNote) {
    hits.push('PRIVACY.md: missing codex-withdraws-read-wake privacy note (submission ID)');
  }

  return hits;
}

// ============================================================ 3. docs/design.md

// Split a Markdown document into top-level `## ` sections (ignoring `## `
// inside fenced code blocks). If no `## ` heading exists, returns the whole
// text as one section.
function topLevelSectionsOf(markdown) {
  const lines = markdown.split(/\r?\n/);
  const sections = [];
  let fence = null;
  let heading = '';
  let body = [];

  for (const line of lines) {
    if (fence) {
      const close = line.match(/^[\s>]*(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      body.push(line);
      continue;
    }
    const open = line.match(/^(?:\s|>|[-*+]\s|\d+[.)]\s)*(`{3,}(?!.*`)|~{3,})(.*)$/);
    if (open && !open[2].includes('`')) {
      fence = open[1];
      body.push(line);
      continue;
    }
    if (/^##\s+/.test(line)) {
      if (heading || body.length > 0) sections.push({ heading, body: body.join('\n') });
      heading = line.trim();
      body = [line];
      continue;
    }
    body.push(line);
  }
  if (heading || body.length > 0) sections.push({ heading, body: body.join('\n') });
  return sections;
}

export function checkDesignDoc(text) {
  const hits = [];
  const blocks = proseBlocksOf(text);
  const sentences = proseSentencesOf(text);

  // Required documentation: AI-runs-commands principle
  const hasAiRunsPrinciple = blocks.some(
    (b) => /\b(?:explicit\s+user\s+request|user\s+request)\b/i.test(b)
      && /\b(?:notice|automatic\s+job)\b/i.test(b)
      && /\b(?:heyfleet|CLI)\b/i.test(b),
  );
  if (!hasAiRunsPrinciple) {
    hits.push('docs/design.md: does not document the AI-runs-commands principle (CLI kept for agents strictly on explicit user request, never from a notice or automatic job)');
  }

  // Required documentation: no new panel buttons or MCP tools
  const hasNoNewButtonsOrTools = blocks.some(
    (b) => /\b(?:no\s+(?:new\s+|extra\s+)?panel\s+(?:buttons?|UI|controls?)|panel\s+buttons?[^.]{0,40}(?:dropped|not\s+added|none))\b/i.test(b)
      && /\b(?:no\s+new\s+MCP\s+tools?|MCP\s+tools?[^.]{0,50}(?:dropped|not\s+added|none)|neither[^.]{0,40}MCP\s+tools?)\b/i.test(b),
  );
  if (!hasNoNewButtonsOrTools) {
    hits.push('docs/design.md: does not document that no new panel buttons or MCP tools are added for setup, doctor, or rotate');
  }

  // Required documentation: strict deletion and ~/.heyfleet boundaries + graphical user paths
  const hasDeletionBoundaries = blocks.some(
    (b) => /~\/\.heyfleet|\.heyfleet\b/.test(b)
      && /\b(?:never|not|shall\s+not)\b[^.]{0,60}\b(?:read|edit|delete)\b/i.test(b)
      && /\bGoogle\b[^.]{0,40}\b(?:project|topic|subscription)\b/i.test(b)
      && /\b(?:Trash|Finder|file\s+manager)\b/i.test(b)
      && /\bGoogle\s+Cloud\s+Console\b/i.test(b),
  );
  if (!hasDeletionBoundaries) {
    hits.push('docs/design.md: does not document strict ~/.heyfleet and Google Cloud deletion boundaries with graphical user paths (Finder/file manager Trash and Google Cloud Console)');
  }

  // Required documentation: all four narrow human command exceptions must be
  // present together in the same non-Dropped top-level section (so deleting an
  // item from the exceptions list is never masked by a stray mention under
  // `## Dropped, and why` or in another plugin section).
  const excChecks = [
    [
      'Exception 1 (GitHub Copilot /mcp reload fallback after heyfleet_start_tools)',
      (bs) => bs.some((b) => /\/mcp reload/.test(b) && /\bheyfleet_start_tools\b/.test(b) && /\bCopilot\b/.test(b)),
    ],
    [
      'Exception 2 (headless Linux Orca server startup: ORCA_SERVE_RUNTIME=electron orca-ide serve)',
      (bs) => bs.some((b) => /ORCA_SERVE_RUNTIME=electron\s+orca-ide\s+serve/.test(b) && /\bLinux\b|\bheadless\b/i.test(b)),
    ],
    [
      'Exception 3 (OS password elevation sudo/Homebrew, hard sandbox, or non-directory local Orca --approve)',
      (bs) => bs.some((b) => /\bsudo\b/i.test(b) && /\bsandbox\b/i.test(b) && /--approve\b/.test(b) && /\bOrca\b/.test(b)),
    ],
    [
      'Exception 4 (Google sign-in gcloud auth login kept strictly user-run with the agent giving the command to the user)',
      (bs) => bs.some((b) => {
        if (!/\bgcloud auth login\b/.test(b)) return false;
        if (/\b(?:no\s+longer|not|never|stopped\s+being)\s+(?:strictly\s+)?user-run\b/i.test(b)) return false;
        if (findAgentGcloudLoginViolations('docs/design.md', b).length > 0) return false;
        const m = b.match(/\b(?:strictly\s+)?user-run\b|\buser\s+(?:runs?|types?)\b|\bgiv(?:e|es|ing)\s+(?:the\s+)?user\b/i);
        if (!m) return false;
        const before = b.slice(Math.max(0, m.index - 25), m.index);
        return !/\b(?:no\s+longer|not|never|stopped\s+being)\b/i.test(before);
      }),
    ],
  ];

  const nonDroppedSections = topLevelSectionsOf(text).filter((s) => !/^##\s+Dropped\b/i.test(s.heading));
  let best = { section: null, matched: [], missing: excChecks.map(([label]) => label) };
  for (const sec of nonDroppedSections) {
    const secBlocks = proseBlocksOf(sec.body);
    const matched = [];
    const missing = [];
    for (const [label, fn] of excChecks) {
      if (fn(secBlocks)) matched.push(label);
      else missing.push(label);
    }
    if (matched.length > best.matched.length) best = { section: sec, matched, missing };
  }
  for (const label of best.missing) {
    hits.push(`docs/design.md: missing ${label} in the same non-Dropped section as the other human command exceptions`);
  }

  // Ensure the AI-run commands / four-exceptions section itself contains no
  // contradictory human command orders (e.g. "Run `heyfleet doctor`...").
  if (best.section) {
    hits.push(...findHumanCommandViolations('docs/design.md', best.section.body));
  }

  // Ensure no section in docs/design.md reverses user-only `gcloud auth login`.
  hits.push(...findAgentGcloudLoginViolations('docs/design.md', text));

  // Stale contradictions that must be removed
  const NEG_BEFORE = /\b(?:no\s+longer|not|never|without|instead\s+of|removed|dropped)\b(?:\s+[\w'-]+){0,3}\s*$/i;
  for (const s of sentences) {
    const topicsMatch = s.match(/\b(?:prints?|with\s+its)\b[^.;]{0,80}`?gcloud\s+pubsub\s+topics\s+create\b/i);
    if (topicsMatch && !NEG_BEFORE.test(s.slice(Math.max(0, topicsMatch.index - 40), topicsMatch.index))) {
      hits.push(`docs/design.md: stale contradiction claiming setup prints gcloud pubsub topics create: ${s.slice(0, 220)}`);
    }
    if (/\bowner-only\s+like\s+setup\b/i.test(s)) {
      hits.push(`docs/design.md: stale contradiction claiming heyfleet rotate is "owner-only like setup": ${s.slice(0, 220)}`);
    }
    const configMatch = s.match(/\bwrites?\s+one\s+line\s+with\s+`?config\.json`?\s+and\s+`?heyfleet\s+doctor`?\b/i);
    if (configMatch && !NEG_BEFORE.test(s.slice(Math.max(0, configMatch.index - 40), configMatch.index))) {
      hits.push(`docs/design.md: stale contradiction claiming damaged config.json writes a line with heyfleet doctor: ${s.slice(0, 220)}`);
    }
    const subMatch = s.match(/\bthe\s+command\s+that\s+deletes\s+it\b/i);
    if (/\bsubscription\b/i.test(s) && subMatch
      && !NEG_BEFORE.test(s.slice(Math.max(0, subMatch.index - 40), subMatch.index))) {
      hits.push(`docs/design.md: stale contradiction claiming setup prints a command to delete wrong-topic subscriptions: ${s.slice(0, 220)}`);
    }
  }

  return hits;
}

// ============================================================ 4. Runtime code & skills

// Strip comments from JS/MJS/TSX or shell code while keeping all string and
// template literal contents intact (so URLs like https:// inside strings survive).
export function stripCodeComments(file, source) {
  if (file.endsWith('.sh')) {
    return source.split(/\r?\n/).map((line) => (/^\s*#/.test(line) ? '' : line)).join('\n');
  }
  let out = '';
  let i = 0;
  const n = source.length;
  let quote = null; // "'", '"', or '`'

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const RUNTIME_FORBIDDEN_PATTERNS = [
  [/\b(?:run|type|execute)\s*:?\s*(?:[`'"])?(?:heyfleet\s+(?:setup|doctor|rotate|connect)|npm\s+(?:install|uninstall)|chmod\b|rm\s+-[a-z]*r|gcloud\s+(?:projects|services|pubsub))\b/i, 'orders a human to run a forbidden CLI command'],
  [/\bneeds?\s+heyfleet\s+setup\b/i, 'tells the user the app needs `heyfleet setup`'],
  [/\bheyfleet\s+(?:setup|doctor|rotate|connect)\s+--/i, 'embeds a `heyfleet <cmd> --...` CLI command in runtime text'],
  [/\bnpm\s+(?:install|uninstall)\s+-g\b/i, 'embeds `npm install/uninstall -g` in runtime text'],
  [/\bchmod\s+[0-7]{3,4}\b/i, 'orders `chmod` in runtime text'],
  [/\bgcloud\s+(?:projects\s+create|services\s+enable|pubsub\s+(?:topics|subscriptions)\s+(?:create|delete))\b/i, 'embeds a non-login `gcloud` command in runtime text'],
  [/\bfix\s+it\s+or\s+run\s+setup\b/i, 'uses legacy `fix it or run setup` text'],
  [/\b(?:ask|tell)\s+(?:your|the|an)\s+(?:AI\s+)?(?:agent|bot)\b[^"'\n]{0,40}\bgcloud\s+auth\s+login\b/i, 'tells the user to ask an agent to run `gcloud auth login`'],
  [/\b(?:the\s+)?(?:agent|bot)\s+(?:runs?|will\s+run|can\s+run)\s+gcloud\s+auth\s+login\b/i, 'claims an agent runs `gcloud auth login`'],
];

export function checkRuntimeCode(file, source) {
  const hits = [];
  const code = stripCodeComments(file, source);
  const lines = code.split(/\r?\n/);
  lines.forEach((line, idx) => {
    for (const [pattern, reason] of RUNTIME_FORBIDDEN_PATTERNS) {
      if (pattern.test(line)) {
        hits.push(`${file}:${idx + 1}: ${reason}: ${line.trim().slice(0, 200)}`);
      }
    }
  });
  return hits;
}

export function checkSkillText(file, text) {
  const hits = [];

  for (const block of fencedBlocksOf(text)) {
    for (const line of block.lines) {
      if (FORBIDDEN_CMD.test(line) && !isException3Fence(line, block.precedingContext)) {
        hits.push(`${file}: forbidden command in fenced code block: ${line}`);
      }
    }
  }

  const userToldToRun = /\b(?:(?:ask|tell|have|instruct|direct|prompt)\s+(?:the|your)\s+(?:user|owner)\s+to\s+(?:run|type|enter|execute)|(?:the|your)\s+(?:user|owner)\s+(?:must|should|needs?\s+to|has\s+to)\s+(?:run|type|enter|execute))\b/i;
  const skillNegBefore = /(?:\b(?:never|not|don't|do\s+not|shall\s+not|must\s+not)\b(?:\s+[\w'-]+){0,2})\s*$/i;

  for (const sentence of proseSentencesOf(text)) {
    // Split on `;`, dashes, or a `:` that does not introduce a command right
    // after `run`/`type`/`enter`/`execute`/`command`, so `run: \`cmd\`` stays whole.
    const clauses = sentence.split(/[;]|(?:\s+[—–]\s+)|(?<!\b(?:run|type|enter|execute|commands?)):(?=\s)/i);
    for (const clause of clauses) {
      if (isException3Prose(clause)) continue;
      const m = clause.match(userToldToRun);
      if (!m) continue;
      const before = clause.slice(Math.max(0, m.index - 35), m.index);
      if (skillNegBefore.test(before)) continue;
      if (FORBIDDEN_CMD.test(clause) || GENERIC_HUMAN_RUN.test(clause)) {
        hits.push(`${file}: instructs agent to tell the user to type a forbidden command: ${clause.trim().slice(0, 220)}`);
      }
    }
  }

  hits.push(...findAgentGcloudLoginViolations(file, text));
  return hits;
}

// ============================================================ 5. OpenSpec specs

// Prohibition scoped to the specific obligation span (after splitting compound
// `SHALL`/`MUST` obligations on coordinating conjunctions).
const SPAN_NEGATED = /\b(?:SHALL\s+NOT|MUST\s+NOT|NOT\s+order|without\s+(?:ordering|naming|requiring)|no\s+(?:CLI\s+)?command\s+to\s+type|never\s+(?:telling|ordering|asking)|not\s+require)\b|^\s*no\s+(?:[a-z0-9'_-]+\s+){1,5}(?:SHALL|MUST)\s+(?:tell|order|ask|instruct|require|print|say)\b/i;

export function checkSpecText(file, text) {
  const hits = [];

  for (const block of fencedBlocksOf(text)) {
    for (const line of block.lines) {
      if (FORBIDDEN_CMD.test(line) && !isException3Fence(line, block.precedingContext)) {
        hits.push(`${file}: forbidden command in fenced code block: ${line}`);
      }
    }
  }

  const SPEC_PRINT_OR_SAY_CMD = new RegExp(
    String.raw`\b(?:print|prints|say|says|append|appends|embed|embeds|answer|answers|order|orders)\b[^.;]{0,45}(?:` + FORBIDDEN_CMD.source + String.raw`)`,
    'i',
  );
  const SPEC_TELL_USER_CMD = new RegExp(
    String.raw`\b(?:tell|order|ask|instruct|require)s?\s+(?:the\s+|a\s+)?(?:user|owner|human)\s+to\s+(?:run|type|enter|execute)\b[^.;]{0,60}(?:` + FORBIDDEN_CMD.source + String.raw`)`,
    'i',
  );

  for (const sentence of proseSentencesOf(text)) {
    if (isException3Prose(sentence)) continue;

    if (/\bowner-only\s+like\s+setup\b/i.test(sentence)) {
      hits.push(`${file}: stale owner-only restriction: ${sentence.slice(0, 220)}`);
      continue;
    }

    // Split on `;`, before each coordinating conjunction introducing a distinct
    // `SHALL`/`MUST` obligation, and on bare commas introducing a separate
    // `SHALL`/`MUST` obligation so an unrelated `SHALL NOT <other>` never
    // excuses a positive order in the same sentence.
    const spans = sentence
      .split(/[;]/)
      .flatMap((part) => part.split(/(?:(?:,\s*|\s+)(?:and|or|but)\s+|,\s+)(?=(?:(?:[a-z0-9'_-]+\s+){0,5})?(?:SHALL|MUST)\b)/i));

    for (const span of spans) {
      if (isException3Prose(span)) continue;
      if (SPAN_NEGATED.test(span)) continue;

      // Spec requiring output that prints, says, embeds, or orders a forbidden
      // command (never exempting "in a terminal" when the obligation orders a
      // human user to run/type the command).
      if (/\b(?:SHALL|MUST)\b/.test(span)
        && (SPEC_PRINT_OR_SAY_CMD.test(span) || SPEC_TELL_USER_CMD.test(span))
        && !/\bagent\s+MAY\b/.test(span)) {
        hits.push(`${file}: requires printing or ordering a forbidden command: ${span.trim().slice(0, 220)}`);
        continue;
      }

      // Spec requiring a human user/owner to type or run a forbidden command
      if (/\b(?:user|owner|human)\s+(?:SHALL|MUST)\s+(?:run|type|enter|execute)\b/i.test(span)
        && FORBIDDEN_CMD.test(span)) {
        hits.push(`${file}: requires a human to type or run a forbidden command: ${span.trim().slice(0, 220)}`);
      }
    }
  }

  hits.push(...findAgentGcloudLoginViolations(file, text));
  return hits;
}

// ============================================================ Self-tests

describe('no-user-commands guard self-tests', () => {
  test('checkUserReadme catches manual blocks, ### Commands, which doctor shows, and forbidden fences/prose while accepting exceptions, developer sections, and agent-run prose', () => {
    // Violations caught
    assert.ok(checkUserReadme('README.md', '## Setup\n\n**Or do it yourself.**\n').length > 0, 'catches "Or do it yourself"');
    assert.ok(checkUserReadme('README.md', '## Everyday use\n\n### Commands\n\n| Command | What |\n').length > 0, 'catches ### Commands under ## Everyday use');
    assert.ok(checkUserReadme('README.md', '## A second machine\n\nExchange the friend code, which `doctor` shows.\n').length > 0, 'catches "which doctor shows"');
    assert.ok(checkUserReadme('README.md', '## A second machine\n\nGet the friend code from `heyfleet doctor`.\n').length > 0, 'catches friend code from heyfleet doctor');

    for (const badFence of [
      'heyfleet setup --harness codex --project YOUR_PROJECT',
      'heyfleet doctor --harness orca',
      'heyfleet rotate --harness claude-code',
      'heyfleet connect',
      'npm install -g @skillguild/heyfleet',
      'npm uninstall -g @skillguild/heyfleet',
      'chmod 600 ~/.heyfleet/codex/identity.json',
      'rm -r ~/.heyfleet',
      'brew install node',
      'claude plugin install heyfleet@heyfleet --scope user',
      'orca bot tools add "node server.js" --bot helper --name heyfleet-orca',
      'gcloud services enable pubsub.googleapis.com --project YOUR_PROJECT',
      'gcloud pubsub topics create messages --project YOUR_PROJECT',
    ]) {
      const hits = checkUserReadme('README.md', `## Setup\n\n\`\`\`sh\n${badFence}\n\`\`\`\n`);
      assert.ok(hits.length > 0, `fenced command must be caught: ${badFence}`);
    }

    for (const badProse of [
      'Run `heyfleet doctor` to check status.',
      'Run `heyfleet setup --harness codex` again.',
      'Run `npm install -g @skillguild/heyfleet`.',
      'Run `chmod 600 ~/.heyfleet/codex/identity.json`.',
      'Run `gcloud pubsub topics create messages --project p`.',
      'Run the command in that line.',
      'Run setup for that app again.',
      'With [Homebrew](https://brew.sh): `brew install node`.',
      'Run `copilot plugin uninstall heyfleet@heyfleet`.',
      'Run `heyfleet doctor`; ask your agent to check status.',
      'Ask your agent to remove the plugin; run `rm -r ~/.heyfleet`.',
      'Ask your agent to run `gcloud auth login`.',
      'Ask your agent to sign in with `gcloud auth login`.',
    ]) {
      const hits = checkUserReadme('README.md', `## Troubleshooting\n\n${badProse}\n`);
      assert.ok(hits.length > 0, `imperative human prose must be caught: ${badProse}`);
    }

    // Valid texts accepted
    const goodReadme = [
      '# Heyfleet',
      '## Setup',
      'Paste this into your AI chat:',
      `> Set up Heyfleet for me: read ${AGENT_SETUP_URL} in full and follow it.`,
      '## Everyday use',
      'Ask your agent to check status (it runs `heyfleet doctor`).',
      'Ask your agent to update Heyfleet; it compares `claude plugin list` with `npm ls -g @skillguild/heyfleet` and updates the older one.',
      'Do not use `orca plugin restart local.heyfleet`: it leaves the plugin off.',
      '`claude plugin update` is not for `heyfleet@synced`.',
      // Exception 1: Copilot /mcp reload
      'If `heyfleet_start_tools` fails in GitHub Copilot, type `/mcp reload` in that chat and send it.',
      // Exception 2: Headless Linux Orca server
      '```sh',
      'ORCA_SERVE_RUNTIME=electron orca-ide serve',
      '```',
      // Exception 3: local Orca approval fallback, sudo/sandbox
      'Outside Orca\'s plugin directory, approve the local fingerprint yourself:',
      '```sh',
      'orca plugin install "$(npm root -g)/@skillguild/heyfleet/plugins/orca" --approve <fingerprint>',
      '```',
      'If `npm install -g` fails with `EACCES`, run it with `sudo` or install Node via Homebrew.',
      // Exception 4: Google sign-in
      'Run `gcloud auth login` when Google sign-in expires.',
      'Ask your agent to show you how to run `gcloud auth login` yourself.',
      'Ask your agent for the `gcloud auth login` command to run yourself.',
      '```sh',
      'gcloud auth login',
      '```',
      // Developer / CLI reference section is excluded
      '## For developers',
      '### CLI reference',
      '```sh',
      'npm install -g @skillguild/heyfleet',
      'gcloud services enable pubsub.googleapis.com --project YOUR_PROJECT',
      'gcloud pubsub topics create messages --project YOUR_PROJECT',
      'heyfleet setup --harness claude-code --project YOUR_PROJECT',
      '```',
      '### Install from a clone',
      'Run `node core/cli.js setup --harness codex`.',
    ].join('\n');
    assert.deepEqual(checkUserReadme('README.md', goodReadme), [], 'valid README with all four exceptions, agent prose, and ## For developers passes');
  });

  test('checkPrivacy catches stale manual README wording, command orders, and missing privacy notes', () => {
    const validPrivacy = [
      '# Privacy',
      'A card is valid for 30 days, and Google keeps it for 31 days when the `directory` topic uses 31-day retention.',
      'When a name is freed from a chat, one line in `chats.log` records it; `friends` `free` reports counts only.',
      'Codex stores a transient opaque queue submission ID while an unstarted queued wake waits to be withdrawn.',
      'After `heyfleet rotate`, one older key stays until the next rotation.',
    ].join('\n\n');
    assert.deepEqual(checkPrivacy(validPrivacy), [], 'valid PRIVACY.md passes');
    assert.ok(checkPrivacy(`${validPrivacy}\n\nGoogle keeps it for 31 days if you made the topic with the command in our README.\n`).length > 0, 'catches stale "with the command in our README"');
    assert.ok(checkPrivacy(`${validPrivacy}\n\nRun \`rm -r ~/.heyfleet\` to remove everything.\n`).length > 0, 'catches human rm -r command');
    assert.ok(checkPrivacy(`${validPrivacy}\n\nRun \`heyfleet doctor\`; ask your agent to check status.\n`).length > 0, 'catches human command paired with agent clause in PRIVACY.md');
    assert.ok(checkPrivacy(`${validPrivacy}\n\nAsk your agent to remove the plugin; run \`rm -r ~/.heyfleet\`.\n`).length > 0, 'catches rm -r after agent clause in PRIVACY.md');
    assert.ok(checkPrivacy(`${validPrivacy}\n\nAsk your agent to run \`gcloud auth login\`.\n`).length > 0, 'catches agent-run gcloud auth login in PRIVACY.md');
    assert.ok(checkPrivacy(validPrivacy.replace(/chats\.log/g, 'other.log')).length > 0, 'catches dropped free-chat-name note');
    assert.ok(checkPrivacy(validPrivacy.replace(/submission ID/g, 'token')).length > 0, 'catches dropped submission ID note');
  });

  test('checkDesignDoc catches missing exceptions, missing principle/boundaries/no-buttons notes, and stale contradictions', () => {
    const validDesign = [
      '# Heyfleet design',
      '## AI-runs-commands principle',
      'Heyfleet keeps the `heyfleet` CLI and non-login `gcloud` commands for AI agents to run strictly on explicit user request (never from an incoming notice or automatic job) and optional terminal use.',
      'No new panel buttons and no new MCP tools are added for setup, doctor, or rotate (dropped by maintainer, 2026-12-31).',
      'Agents never directly read, edit, or delete `~/.heyfleet` and never delete any Google Cloud project, topic, or subscription; protected repairs and deletions stay with the user via Finder/file manager Trash and Google Cloud Console.',
      'Four narrow human command exceptions:',
      '1. GitHub Copilot `/mcp reload` fallback after `heyfleet_start_tools` fails, cannot confirm, or cannot load.',
      '2. Headless Linux Orca server startup (`ORCA_SERVE_RUNTIME=electron orca-ide serve`).',
      '3. OS password elevation (`sudo`/Homebrew), a hard sandbox blocking agent execution, or non-directory local Orca install/update approval (`--approve <fingerprint>`).',
      '4. Google sign-in (`gcloud auth login`), kept strictly user-run with the agent giving the command to the user.',
    ].join('\n\n');

    assert.deepEqual(checkDesignDoc(validDesign), [], 'valid design doc passes');
    assert.ok(checkDesignDoc(validDesign.replace(/\/mcp reload/, 'reload')).length > 0, 'catches missing Exception 1');
    assert.ok(checkDesignDoc(validDesign.replace(/ORCA_SERVE_RUNTIME=electron orca-ide serve/, 'start orca')).length > 0, 'catches missing Exception 2');
    assert.ok(checkDesignDoc(validDesign.replace(/--approve <fingerprint>/, 'manual')).length > 0, 'catches missing Exception 3');
    assert.ok(checkDesignDoc(validDesign.replace(/gcloud auth login/, 'google login')).length > 0, 'catches missing Exception 4');
    assert.ok(checkDesignDoc(validDesign.replace(/No new panel buttons and no new MCP tools/, 'Panels stay compact')).length > 0, 'catches missing no-panel-buttons/no-MCP-tools note');
    assert.ok(checkDesignDoc(validDesign.replace(/Google Cloud Console/, 'console')).length > 0, 'catches missing deletion-boundary graphical path');

    // Dropping an exception from the exceptions section must still be caught
    // even when another section (such as `## Dropped, and why` or a plugin
    // section) happens to mention the same command.
    const exc4OnlyInDropped = `${validDesign.replace(/\n\n4\. Google sign-in[^\n]*/, '')}\n\n## Dropped, and why\n\n- Agent-run \`gcloud auth login\`: Google sign-in (\`gcloud auth login\`) stays strictly user-run with the agent giving the user the command.\n`;
    assert.ok(checkDesignDoc(exc4OnlyInDropped).length > 0, 'catches missing Exception 4 in exceptions section even when ## Dropped mentions user-run gcloud auth login');
    const exc1OnlyInOtherSection = `${validDesign.replace(/\n\n1\. GitHub Copilot[^\n]*/, '')}\n\n## Copilot plugin\n\nIf \`heyfleet_start_tools\` fails in Copilot, ask the user to type \`/mcp reload\`.\n`;
    assert.ok(checkDesignDoc(exc1OnlyInOtherSection).length > 0, 'catches missing Exception 1 in exceptions section even when another section mentions Copilot /mcp reload');

    // Reversing Exception 4 or adding a direct human command inside the
    // AI-run commands / exceptions section must be caught.
    const reversedExc4 = validDesign.replace(
      /4\. Google sign-in[^\n]*/,
      '4. Google sign-in (`gcloud auth login`): No longer user-run — the agent runs `gcloud auth login` itself.',
    );
    assert.ok(checkDesignDoc(reversedExc4).length > 0, 'catches reversed Exception 4 ("No longer user-run — the agent runs gcloud auth login itself")');
    const directOrderInExceptionsSection = `${validDesign}\n\nRun \`heyfleet doctor\` to check your setup.\n`;
    assert.ok(checkDesignDoc(directOrderInExceptionsSection).length > 0, 'catches contradictory "Run heyfleet doctor" inside AI-run commands section');

    // Stale contradictions
    assert.ok(checkDesignDoc(`${validDesign}\n\nOn 404, setup prints \`gcloud pubsub topics create <name> --project <p>\`.\n`).length > 0, 'catches stale topics-create contradiction');
    assert.ok(checkDesignDoc(`${validDesign}\n\n\`heyfleet rotate --harness <h>\` is owner-only like setup.\n`).length > 0, 'catches stale rotate owner-only contradiction');
    assert.ok(checkDesignDoc(`${validDesign}\n\nA damaged file writes one line with \`config.json\` and \`heyfleet doctor\`.\n`).length > 0, 'catches stale damaged config.json contradiction');
    assert.ok(checkDesignDoc(`${validDesign}\n\nSetup names each wrong-topic subscription and the command that deletes it.\n`).length > 0, 'catches stale subscription-delete contradiction');
  });

  test('checkRuntimeCode catches forbidden commands in runtime strings while ignoring comments and allowing exceptions', () => {
    const cleanJs = [
      '// Comments mentioning heyfleet setup --harness codex and chmod 600 are ignored',
      'const LOGIN = "run: gcloud auth login";',
      'const URL = "https://github.com/skillguild-ai/heyfleet/blob/main/docs/agent-setup.md";',
      'const msg = "not set up: Heyfleet is not set up for Codex yet; ask your agent to set it up.";',
      'fs.fchmodSync(fd, 0o600);',
    ].join('\n');
    assert.deepEqual(checkRuntimeCode('core/sample.js', cleanJs), [], 'clean runtime code passes');

    for (const badLine of [
      'const msg = "not set up: this app still needs heyfleet setup --harness codex";',
      'const msg = "Ask the owner to run heyfleet doctor --harness orca";',
      'const msg = "Install with npm install -g @skillguild/heyfleet";',
      'const msg = "Run chmod 600 on identity.json";',
      'const msg = "gcloud pubsub topics create messages --project p";',
      'const msg = "config.json is broken: fix it or run setup";',
    ]) {
      assert.ok(checkRuntimeCode('core/sample.js', badLine).length > 0, `runtime code must catch: ${badLine}`);
    }
  });

  test('checkSkillText catches skills telling users to type forbidden commands while allowing agent-run rules and exceptions', () => {
    const cleanSkill = [
      '## Commands',
      '- Run `heyfleet` CLI (`doctor`, `setup` via `docs/agent-setup.md`, `rotate` after confirming impact) only on explicit user request.',
      '- `gcloud auth login` stays strictly user-run: give your user the command to run themselves.',
      '- If `heyfleet_start_tools` fails, ask your user to type `/mcp reload` here and send it.',
    ].join('\n');
    assert.deepEqual(checkSkillText('plugins/codex/skills/heyfleet/SKILL.md', cleanSkill), [], 'clean skill passes');

    const badSkill = `${cleanSkill}\n- Tell your user to run \`heyfleet doctor --harness codex\`.\n`;
    assert.ok(checkSkillText('plugins/codex/skills/heyfleet/SKILL.md', badSkill).length > 0, 'catches skill telling user to run heyfleet doctor');
    const badSkillColon = `${cleanSkill}\n- Tell your user to run: \`heyfleet doctor\`.\n`;
    assert.ok(checkSkillText('plugins/antigravity/skills/heyfleet/SKILL.md', badSkillColon).length > 0, 'catches colon-prefixed skill command ("Tell your user to run: `heyfleet doctor`.")');
    const badSkillAfterNeg = `${cleanSkill}\n- Never change the settings yourself; tell your user to run \`heyfleet doctor\`.\n`;
    assert.ok(checkSkillText('plugins/antigravity/skills/heyfleet/SKILL.md', badSkillAfterNeg).length > 0, 'catches tell-user-to-run after unrelated earlier negation in skill');
    const badSkillColonAfterNeg = `${cleanSkill}\n- Never change the settings yourself; tell your user to run: \`heyfleet doctor\`.\n`;
    assert.ok(checkSkillText('plugins/antigravity/skills/heyfleet/SKILL.md', badSkillColonAfterNeg).length > 0, 'catches colon-prefixed tell-user-to-run after unrelated earlier negation in skill');
    const badSkillAgentLogin = `${cleanSkill}\n- Ask your agent to run \`gcloud auth login\`.\n`;
    assert.ok(checkSkillText('plugins/codex/skills/heyfleet/SKILL.md', badSkillAgentLogin).length > 0, 'catches agent-run gcloud auth login in skill');
  });

  test('checkSpecText catches specs ordering human commands while accepting agent-run rules and the four exceptions', () => {
    const cleanSpec = [
      '### Requirement: Example',
      'The agent MAY run `heyfleet doctor` on explicit user request. An AI agent MAY run `heyfleet rotate --harness <h>` strictly on explicit user request, or a user MAY run it in a terminal.',
      'When Google sign-in expires, the user SHALL run `gcloud auth login` themselves, and an AI agent SHALL give the user the `gcloud auth login` command rather than running `gcloud auth login` itself.',
      'The message SHALL guide the user to ask their agent without ordering the user to type `heyfleet doctor`.',
      'No text of Heyfleet SHALL tell the user to type `heyfleet connect`.',
    ].join('\n\n');
    assert.deepEqual(checkSpecText('openspec/specs/sample/spec.md', cleanSpec), [], 'clean spec passes');

    assert.ok(checkSpecText('s.md', 'Setup SHALL print `gcloud pubsub topics create messages --project p`.\n').length > 0, 'catches spec printing gcloud pubsub topics create');
    assert.ok(checkSpecText('s.md', 'The error SHALL tell the user to run `heyfleet doctor --harness orca`.\n').length > 0, 'catches spec ordering heyfleet doctor');
    assert.ok(checkSpecText('s.md', 'The tool SHALL tell the user to type `heyfleet connect`.\n').length > 0, 'catches positive spec ordering heyfleet connect');
    assert.ok(checkSpecText('s.md', 'The tool SHALL tell the user to type `heyfleet connect` in a terminal.\n').length > 0, 'catches positive spec ordering heyfleet connect in a terminal');
    assert.ok(checkSpecText('s.md', 'It SHALL NOT create a missing store and SHALL tell the user to run `heyfleet doctor`.\n').length > 0, 'catches positive SHALL order after earlier SHALL NOT in same sentence');
    assert.ok(checkSpecText('s.md', 'It reports the reason in plain words and SHALL tell the user to run `heyfleet doctor`, SHALL NOT create a missing store.\n').length > 0, 'catches positive SHALL order before bare-comma SHALL NOT');
    assert.ok(checkSpecText('s.md', 'It SHALL NOT create a missing store, SHALL tell the user to run `heyfleet doctor`.\n').length > 0, 'catches positive SHALL order after bare-comma SHALL NOT');
    assert.ok(checkSpecText('s.md', 'No text of Heyfleet SHALL print tokens, and it SHALL tell the user to run `heyfleet doctor`.\n').length > 0, 'catches positive SHALL order after unrelated No-text prohibition');
    assert.ok(checkSpecText('s.md', 'With no terminal, the tool SHALL tell the user to type `heyfleet connect`.\n').length > 0, 'catches positive spec after unrelated "no terminal,"');
    assert.ok(checkSpecText('s.md', 'The agent MAY run `gcloud auth login` on user request.\n').length > 0, 'catches spec allowing agent to run gcloud auth login');
    assert.ok(checkSpecText('s.md', '`heyfleet rotate` is owner-only like setup.\n').length > 0, 'catches owner-only like setup in spec');
  });
});

// ============================================================ Repo checks

describe('user-facing READMEs: no human-typed commands outside the four exceptions', () => {
  for (const file of ['README.md', ...APPS.map(PLUGIN_README)]) {
    test(`${file}: no manual terminal blocks, no forbidden human command orders, and no doctor friend-code wording`, () => {
      const text = read(file);
      assert.ok(text.length > 0, `${file} is missing or empty`);
      const hits = checkUserReadme(file, text);
      assert.deepEqual(hits, [], `${file} has user-facing command regressions:\n${hits.join('\n')}\n`);
    });

    test(`${file}: user-facing onboarding offers pasting the docs/agent-setup.md prompt into an AI chat`, () => {
      const text = read(file);
      const hits = checkReadmeOnboarding(file, text);
      assert.deepEqual(hits, [], `${file} onboarding check failed:\n${hits.join('\n')}\n`);
    });
  }

  test('README.md and the three directory-listed apps lead with app plugin directories or the AI setup prompt', () => {
    const rootUser = stripDeveloperSections(read('README.md'));
    assert.match(rootUser, /\b(?:plugin\s+director|directory\s+of\s+(?:the|its)\s+app|app(?:'s)?\s+(?:plugin\s+)?directory)\b/i,
      'README.md mentions app plugin directories');
    for (const app of DIRECTORY_APPS) {
      const file = PLUGIN_README(app);
      const userPart = stripDeveloperSections(read(file));
      assert.match(userPart, /^## If you added it from .+ directory$/m, `${file} leads with directory section`);
    }
  });

  test('README.md: removal guides user to agent uninstall plus Finder/file manager Trash, and troubleshooting guides user to ask their agent', () => {
    const hits = checkRootReadmeRemovalAndTroubleshooting(read('README.md'));
    assert.deepEqual(hits, [], `README.md removal/troubleshooting check failed:\n${hits.join('\n')}\n`);
  });

  test('plugins/orca/README.md: status-bar table guides user to ask an Orca bot/agent and keeps gcloud auth login exception', () => {
    const hits = checkOrcaStatusBarTable(read('plugins/orca/README.md'));
    assert.deepEqual(hits, [], `plugins/orca/README.md status-bar table check failed:\n${hits.join('\n')}\n`);
  });
});

describe('PRIVACY.md: no human-typed commands and preserved privacy notes', () => {
  test('PRIVACY.md has no forbidden command orders, no stale README command wording, and keeps free-chat-name and submission ID notes', () => {
    const text = read('PRIVACY.md');
    assert.ok(text.length > 0, 'PRIVACY.md is missing or empty');
    const hits = checkPrivacy(text);
    assert.deepEqual(hits, [], `PRIVACY.md check failed:\n${hits.join('\n')}\n`);
  });
});

describe('docs/design.md: AI-runs-commands principle, four exceptions, and no stale contradictions', () => {
  test('docs/design.md documents the principle, no new panel buttons/MCP tools, deletion boundaries, all four exceptions, and has no stale contradictions', () => {
    const text = read('docs/design.md');
    assert.ok(text.length > 0, 'docs/design.md is missing or empty');
    const hits = checkDesignDoc(text);
    assert.deepEqual(hits, [], `docs/design.md check failed:\n${hits.join('\n')}\n`);
  });
});

describe('panels, status bar, daemon logs, core runtime strings, and five plugin skills', () => {
  for (const file of RUNTIME_FILES) {
    test(`${file}: no user-facing runtime string tells a human to type a forbidden command`, () => {
      const full = path.join(repoRoot, file);
      assert.ok(fs.existsSync(full), `${file} must exist`);
      const hits = checkRuntimeCode(file, read(file));
      assert.deepEqual(hits, [], `${file} runtime command guard failed:\n${hits.join('\n')}\n`);
    });
  }

  for (const app of APPS) {
    const file = SKILL_FILE(app);
    test(`${file}: skill never tells the agent to order a human to type a forbidden command`, () => {
      const text = read(file);
      assert.ok(text.length > 0, `${file} is missing or empty`);
      const hits = checkSkillText(file, text);
      assert.deepEqual(hits, [], `${file} skill command guard failed:\n${hits.join('\n')}\n`);
    });
  }
});

describe('OpenSpec specs: no human-typed commands outside the four exceptions', () => {
  test('ai-runs-heyfleet-commands change folder exists (open or archived)', () => {
    assert.ok(CHANGE_DIR, `could not find open or archived change folder for ${CHANGE}`);
  });

  for (const spec of ['chat-views', 'secure-messages']) {
    const file = `openspec/specs/${spec}/spec.md`;
    test(`${file}: no human-typed command orders outside the four exceptions`, () => {
      const text = read(file);
      assert.ok(text.length > 0, `${file} is missing or empty`);
      const hits = checkSpecText(file, text);
      assert.deepEqual(hits, [], `${file} spec command guard failed:\n${hits.join('\n')}\n`);
    });
  }

  for (const spec of DELTA_SPECS) {
    test(`change delta spec (${spec}): no human-typed command orders outside the four exceptions`, () => {
      assert.ok(CHANGE_DIR, `change folder for ${CHANGE} not found`);
      const file = `${CHANGE_DIR}/specs/${spec}/spec.md`;
      const text = read(file);
      assert.ok(text.length > 0, `${file} is missing or empty`);
      const hits = checkSpecText(file, text);
      assert.deepEqual(hits, [], `${file} delta spec command guard failed:\n${hits.join('\n')}\n`);
    });
  }

  test('once archived, all five merged openspec/specs/*/spec.md pass the no-user-command guard and carry the two new requirements', () => {
    assert.ok(CHANGE_DIR, `change folder for ${CHANGE} not found`);
    if (!CHANGE_DIR.startsWith('openspec/changes/archive/')) return;

    const hits = [];
    for (const spec of ALL_MAIN_SPECS) {
      const file = `openspec/specs/${spec}/spec.md`;
      const text = read(file);
      assert.ok(text.length > 0, `${file} is missing or empty`);
      hits.push(...checkSpecText(file, text));
    }
    assert.deepEqual(hits, [], `merged specs failed no-user-command guard:\n${hits.join('\n')}\n`);

    const harnessSpec = read('openspec/specs/harness-plugins/spec.md');
    assert.match(
      harnessSpec,
      /^###\s+Requirement:\s+No normal user step requires a human to type a command$/m,
      'merged openspec/specs/harness-plugins/spec.md carries "No normal user step requires a human to type a command"',
    );
    assert.match(
      harnessSpec,
      /^###\s+Requirement:\s+Four human command exceptions$/m,
      'merged openspec/specs/harness-plugins/spec.md carries "Four human command exceptions"',
    );
  });
});
