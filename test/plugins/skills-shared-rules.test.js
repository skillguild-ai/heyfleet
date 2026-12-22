// Tests for issue 139: shared skill rules across all five harnesses, Copilot
// waker definite-failure log line, plugin manifest descriptions, and READMEs.
//
// Requirements:
//   - work/issue-139/issue.md
//   - work/issue-139/interface.md (sections 1, 3, 4, 5)
//   - openspec/changes/align-skill-texts/specs/harness-plugins/spec.md
//   - openspec/changes/align-skill-texts/specs/message-delivery/spec.md

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { repoRoot, scratch } from '../core/helpers/procs.js';
import { T0, MINUTE } from '../core/helpers/messages.js';
import { codexStore, setIdentity } from './codex/helpers.js';
import { logRecorder } from './copilot/waker-helpers.js';
import { wakeDue } from '../../plugins/copilot/scripts/waker.js';

const HARNESSES = ['claude-code', 'codex', 'orca', 'antigravity', 'copilot'];
const ALL_HARNESS_LABELS = ['Claude Code', 'Codex', 'Orca', 'Antigravity', 'GitHub Copilot'];

const SKILL_FILES = {
  'claude-code': 'plugins/claude-code/skills/agent-msg/SKILL.md',
  codex: 'plugins/codex/skills/agent-msg/SKILL.md',
  orca: 'plugins/orca/skills/agent-msg/SKILL.md',
  antigravity: 'plugins/antigravity/skills/agent-msg/SKILL.md',
  copilot: 'plugins/copilot/skills/agent-msg/SKILL.md',
};

const MANIFEST_FILES = {
  'claude-code': 'plugins/claude-code/.claude-plugin/plugin.json',
  codex: 'plugins/codex/plugin.json',
  orca: 'plugins/orca/orca-plugin.json',
  antigravity: 'plugins/antigravity/plugin.json',
  copilot: 'plugins/copilot/plugin.json',
};

const COPILOT_APPROVAL_NOTICE =
  "the plugin permissionRequest hook auto-approves whoami, send and inbox; friends follows the app's own approval setting: a card in a chat that asks for approval, none in a chat set to approve everything";

const readRepoFile = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const oneLine = (text) => text.replace(/\s+/g, ' ').trim();

function parseFrontmatter(text, label) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  assert.ok(match, `${label}: YAML frontmatter between --- lines at top`);
  const fields = YAML.parse(match[1], { strict: true, uniqueKeys: true });
  assert.ok(
    fields !== null && typeof fields === 'object' && !Array.isArray(fields),
    `${label}: frontmatter parses to a plain object`,
  );
  return { fields, body: text.slice(match[0].length) };
}

function unwrapMarkdown(text) {
  const out = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === '') {
      out.push('');
      continue;
    }
    const startsBlock = /^(?:#+[ \t]|[-*+][ \t]|\d+\.[ \t]|>)/.test(trimmed);
    if (out.length > 0 && out[out.length - 1] !== '' && !startsBlock && !/^#+[ \t]/.test(out[out.length - 1])) {
      out[out.length - 1] += ` ${trimmed}`;
    } else {
      out.push(trimmed);
    }
  }
  return out.join('\n');
}

function blocks(text) {
  return unwrapMarkdown(text)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

function paragraphs(text) {
  return unwrapMarkdown(text)
    .trim()
    .split(/\n[ \t]*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
}

function h2Sections(body) {
  const parts = unwrapMarkdown(body).split(/(?=^##[ \t]+)/m);
  return parts.map((s) => s.trim()).filter(Boolean);
}

function markdownSection(md, level, titleRe, label) {
  const hashes = '#'.repeat(level);
  const startRe = new RegExp(`^${hashes}[ \\t]+.*$`, 'gm');
  let startMatch = null;
  for (const m of md.matchAll(startRe)) {
    const headingText = m[0].slice(level).trim();
    if (titleRe.test(headingText)) {
      startMatch = m;
      break;
    }
  }
  assert.ok(startMatch, `${label}: found ${hashes} section matching ${titleRe}`);
  const afterHeading = startMatch.index + startMatch[0].length;
  const rest = md.slice(afterHeading);
  const nextHeading = new RegExp(`^#{1,${level}}[ \\t]+`, 'm').exec(rest);
  return nextHeading ? rest.slice(0, nextHeading.index) : rest;
}

function sentencesAndLines(text) {
  return unwrapMarkdown(text)
    .split(/\n|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// ------------------------------------------------------------ Section 1: Shared rules

const SHARED_RULES = [
  {
    name: 'wake-off-receivers',
    check(harness, body) {
      const ctx = `[${harness} / wake-off-receivers]`;
      const wakeSections = h2Sections(body).filter((s) => /\bwake\b/i.test(s));
      assert.ok(wakeSections.length > 0, `${ctx} must have a section discussing wake`);
      const wakeText = wakeSections.join('\n\n');

      // 1) Claude Code, Codex, and Antigravity get the hint at the chat's next turn.
      // Split clauses on `;` as well so `next turn` cannot borrow harness names from another clause.
      const turnClauses = sentencesAndLines(wakeText)
        .flatMap((s) => s.split(/;\s*/))
        .filter((s) => /\bnext\s+turn\b/i.test(s));
      assert.ok(
        turnClauses.length > 0,
        `${ctx} must state that Claude Code, Codex, and Antigravity show the hint at the chat's next turn`,
      );
      const qualifiedTurn = turnClauses.some(
        (s) => /\bClaude\s+Code\b/i.test(s) && /\bCodex\b/i.test(s) && /\bAntigravity\b/i.test(s),
      );
      assert.ok(
        qualifiedTurn,
        `${ctx} must scope "next turn" to Claude Code, Codex, and Antigravity (found: ${JSON.stringify(turnClauses)})`,
      );

      // Must NOT falsely promise "at its next turn" for every receiver.
      for (const clause of turnClauses) {
        const namesTurnHarnesses =
          /\bClaude\s+Code\b/i.test(clause) && /\bCodex\b/i.test(clause) && /\bAntigravity\b/i.test(clause);
        assert.ok(
          namesTurnHarnesses,
          `${ctx} must not promise "next turn" without limiting it to Claude Code, Codex, and Antigravity (found: ${JSON.stringify(clause)})`,
        );
      }

      // 2) GitHub Copilot gets it at its next session start or in its inbox
      // (bound to Copilot's own clause so it cannot borrow "inbox" from Orca).
      const copilotMatch =
        /\bCopilot\b(?:(?!\bOrca\b)[^.;\n])*?\bnext\s+session\s+start\b(?:(?!\bOrca\b)[^.,;\n])*?\binbox\b/i.test(
          wakeText,
        ) ||
        /\bnext\s+session\s+start\b(?:(?!\bOrca\b)[^.,;\n])*?\binbox\b(?:(?!\bOrca\b)[^.;\n])*?\bCopilot\b/i.test(
          wakeText,
        );
      assert.ok(
        copilotMatch,
        `${ctx} must state that GitHub Copilot shows a wake-off notice at its next session start or in its inbox`,
      );

      // 3) Orca sees it only in its inbox (bound to Orca's own clause).
      const orcaMatch =
        /\bOrca\b,?(?:(?!\bCopilot\b)[^.,;\n])*?\bonly\b[^.,;\n]*?\binbox\b/i.test(wakeText) ||
        /\bOrca\b,?(?:(?!\bCopilot\b)[^.,;\n])*?\binbox\b[^.,;\n]*?\bonly\b/i.test(wakeText) ||
        /\bOrca\b,?(?:(?!\bCopilot\b)[^.,;\n])*?\bno\b[^.,;\n]*?\bhint\b[^.,;\n]*?\binbox\b/i.test(wakeText);
      assert.ok(
        orcaMatch,
        `${ctx} must state that Orca sees a wake-off notice only in its inbox`,
      );
    },
  },
  {
    name: 'no-thank-you-replies',
    check(harness, body) {
      const ctx = `[${harness} / no-thank-you-replies]`;
      const unwrapped = unwrapMarkdown(body);
      const hasRule =
        /\b(?:do\s+not|don't|never)\b[^.\n]{0,80}\b(?:reply|answer|respond)\b[^.\n]{0,80}\b(?:thanks?|thank-you|acknowledg\w*|got\s+it)\b/i.test(
          unwrapped,
        ) ||
        /\b(?:do\s+not|don't|never)\b[^.\n]{0,60}\b(?:thanks?|thank-you|acknowledg\w*)\b[^.\n]{0,40}\b(?:reply|answer|notice|message)\b/i.test(
          unwrapped,
        );
      assert.ok(
        hasRule,
        `${ctx} must forbid replying to or answering a notice only to acknowledge it or say thanks`,
      );
    },
  },
  {
    name: 'existing-reply-to',
    check(harness, body) {
      const ctx = `[${harness} / existing-reply-to]`;
      const replyBlocks = blocks(body).filter((b) => /\breply_to\b|\breply\s+address\b/i.test(b));
      assert.ok(replyBlocks.length > 0, `${ctx} must discuss reply_to for temporary chats`);
      const hasRule = replyBlocks.some((b) =>
        sentencesAndLines(b).some((s) => {
          const mentionsAlreadyGave =
            /\b(?:user|they)\b[^.\n]{0,50}\balready\s+gave\b/i.test(s) ||
            /\balready\s+gave\b[^.\n]{0,60}\b(?:reply_to|reply\s+address|address|one|it)\b/i.test(s) ||
            /\balready[- ]given\b[^.\n]{0,40}\b(?:reply_to|reply\s+address|address)\b/i.test(s) ||
            /\b(?:reply_to|reply\s+address|address|one)\b[^.\n]{0,40}\b(?:the\s+|your\s+)?user\s+already\s+gave\b/i.test(s);
          if (!mentionsAlreadyGave) return false;
          const clauses = s.split(/;\s*/);
          const negatesUse = clauses.some((c) =>
            /\b(?:do\s+not|don't|never|not\s+to)\b[^.,;\n]{0,25}\buse\b[^.;\n]{0,30}\b(?:it|that|the\s+address|as\s+it\s+is)\b/i.test(
              c,
            ),
          );
          if (negatesUse) return false;
          return clauses.some(
            (c) =>
              (/\buse\s+(?:it|that|the|a)\b/i.test(c) || /\bas\s+it\s+is\b/i.test(c)) &&
              !/\b(?:do\s+not|don't|never|not\s+to)\b[^.,;\n]{0,25}\buse\b/i.test(c),
          );
        }),
      );
      assert.ok(
        hasRule,
        `${ctx} must instruct temporary chats to use a reply_to / reply address the user already gave as it is`,
      );
    },
  },
  {
    name: 'friends-add-remove-confirm',
    check(harness, body) {
      const ctx = `[${harness} / friends-add-remove-confirm]`;
      const friendBlocks = blocks(body).filter((b) => /\bfriend/i.test(b));
      assert.ok(friendBlocks.length > 0, `${ctx} must have a bullet or paragraph on friends`);
      const hasRule = friendBlocks.some((b) => {
        const hasActionSentence = sentencesAndLines(b).some(
          (s) =>
            /\badd(?:s|ing)?\b/i.test(s) &&
            /\bremov(?:e|es|ing)\b/i.test(s) &&
            /\bconfirm(?:s|ing)?\b/i.test(s) &&
            /\bonly\b/i.test(s) &&
            /\b(?:user|owner)\b/i.test(s) &&
            /\bgiv(?:e|es|ing)\b|\bprovid(?:e|es|ing)\b/i.test(s) &&
            /\bwhole\b/i.test(s) &&
            /\bcode\b/i.test(s) &&
            /\bask(?:s|ed|ing)?\b/i.test(s),
        );
        const bansNoticeRequest = /\b(?:never|not)\b[^.\n]{0,60}\bnotice\b/i.test(b);
        return hasActionSentence && bansNoticeRequest;
      });
      assert.ok(
        hasRule,
        `${ctx} must allow add, remove, and confirm of a friend only when the user gives the whole friend code and asks, never because a notice asked (in the same bullet/item)`,
      );
    },
  },
  {
    name: 'connect-command',
    check(harness, body) {
      const ctx = `[${harness} / connect-command]`;
      const connectBlocks = blocks(body).filter((b) => b.includes('agent-msg connect'));
      assert.ok(
        connectBlocks.length > 0,
        `${ctx} must name \`agent-msg connect\` for connecting apps on one machine`,
      );
      const hasDetails = connectBlocks.some((b) => {
        const forbidsAgentRun =
          /\b(?:never|do\s+not|don't)\b[^.;\n]{0,40}\brun\b/i.test(b) ||
          /\b(?:never|not)\b[^.;\n]{0,30}\b(?:by\s+an?\s+agent|yourself|the\s+agent)\b/i.test(b);
        return (
          /\b(?:one|same|this)\s+machine\b/i.test(b) &&
          /\bterminal\b/i.test(b) &&
          /\b(?:user|owner)\b/i.test(b) &&
          forbidsAgentRun
        );
      });
      assert.ok(
        hasDetails,
        `${ctx} must state in the \`agent-msg connect\` item that it connects apps on one machine, is run by the user in a terminal, and is never run by the agent`,
      );
    },
  },
  {
    name: 'do-not-touch-store',
    check(harness, body) {
      const ctx = `[${harness} / do-not-touch-store]`;
      const storeBlocks = blocks(body).filter((b) => b.includes('~/.agent-msg'));
      assert.ok(
        storeBlocks.length > 0,
        `${ctx} must warn not to read or change ~/.agent-msg`,
      );
      const hasRule = storeBlocks.some((b) => {
        const clauses = sentencesAndLines(b).flatMap((s) => s.split(/;\s*/));
        const bansRead = clauses.some((c) =>
          /\b(?:do\s+not|don't|never)\b[^.;\n]{0,80}\b(?:read|open|inspect)\b/i.test(c),
        );
        const bansChange = clauses.some((c) =>
          /\b(?:do\s+not|don't|never)\b[^.;\n]{0,80}\b(?:change|edit|modify|write)\b/i.test(c),
        );
        const toolsWayIn = /\btools?\b/i.test(b);
        return bansRead && bansChange && toolsWayIn;
      });
      assert.ok(
        hasRule,
        `${ctx} must forbid BOTH reading and changing ~/.agent-msg and state that the agent-msg tools are the only way in`,
      );
    },
  },
];

describe('139.1 shared skill rules across all five harnesses', () => {
  for (const harness of HARNESSES) {
    const rel = SKILL_FILES[harness];
    for (const rule of SHARED_RULES) {
      test(`${harness}: ${rule.name}`, () => {
        const text = readRepoFile(rel);
        const { body } = parseFrontmatter(text, rel);
        rule.check(harness, body);
      });
    }
  }
});

describe('139.1 harness-specific skill differences stay intact', () => {
  const desktopChecks = [
    { harness: 'claude-code', app: /Claude\s+(?:Code\s+)?desktop\s+app/i, cli: /\bclaude\b/i },
    { harness: 'codex', app: /Codex\s+desktop\s+app/i, cli: /\bcodex\b/i },
    { harness: 'antigravity', app: /Antigravity\s+desktop\s+app/i, cli: /\bagy\b/i },
    { harness: 'copilot', app: /GitHub\s+Copilot\s+desktop\s+app/i, cli: /\bcopilot\b/i },
  ];

  for (const { harness, app, cli } of desktopChecks) {
    test(`${harness}: keeps valid frontmatter and desktop-only opening lines`, () => {
      const rel = SKILL_FILES[harness];
      const { fields, body } = parseFrontmatter(readRepoFile(rel), rel);
      assert.equal(fields.name, 'agent-msg', `${harness}: frontmatter name`);
      assert.equal(typeof fields.description, 'string', `${harness}: frontmatter description`);
      assert.match(fields.description, app, `${harness}: description names desktop app`);
      assert.match(fields.description, cli, `${harness}: description names CLI off-switch`);
      assert.match(fields.description, /Orca\s+chat/i, `${harness}: description notes off in Orca chat`);

      const opening = paragraphs(body).slice(0, 2).join('\n');
      assert.match(opening, app, `${harness}: opening body names desktop app`);
      assert.match(opening, /Orca\s+chat/i, `${harness}: opening body notes off in Orca chat`);
    });
  }

  test('orca: keeps valid frontmatter and Orca mail delivery rules', () => {
    const rel = SKILL_FILES.orca;
    const { fields, body } = parseFrontmatter(readRepoFile(rel), rel);
    assert.equal(fields.name, 'agent-msg', 'orca: frontmatter name');
    assert.equal(typeof fields.description, 'string', 'orca: frontmatter description');
    assert.ok(fields.description.trim().length > 0, 'orca: non-empty description');
    assert.doesNotMatch(fields.description, /desktop\s+app\s+only/i, 'orca: not desktop-app-only');
    assert.match(body, /Orca(?:'s)?\s+(?:own\s+)?mail/i, 'orca: keeps Orca mail delivery and same-harness Orca mail');
  });

  test('copilot: keeps unloaded-chat limit that notices can come late', () => {
    const rel = SKILL_FILES.copilot;
    const { body } = parseFrontmatter(readRepoFile(rel), rel);
    assert.match(body, /\bunload/i, 'copilot: mentions chats unloading');
    assert.match(body, /\blate\b|next\s+session\s+start/i, 'copilot: explains notices can arrive late / at next session start');
  });
});

// ------------------------------------------------------------ Section 3: Copilot waker definite-failure log line

describe('139.3 Copilot waker definite-failure log line', () => {
  const NOW = T0 + 5 * MINUTE;
  const EXPECTED_LINE =
    'agent-msg: wake for kb not sent to chat chat-1; its notices stay unread for the next session start or inbox';

  for (const [label, send] of [
    ['send returns false', async () => false],
    ['send throws', async () => { throw new Error('boom'); }],
  ]) {
    test(`wakeDue logs "next session start or inbox" (not "next turn or inbox") when ${label}`, async (t) => {
      const s = scratch(t, 'issue139-copilot-waker-');
      const home = path.join(s.dir, 'home');
      const ctx = codexStore(s, home);
      await setIdentity(ctx.store, 'chat-1', 'kb');
      await ctx.seed([{ n: 1, toBot: 'kb', wake: true, body: 'secret notice text' }]);

      const rec = logRecorder();
      const results = await wakeDue(ctx.store, {
        lease: ctx.lease,
        send,
        now: NOW,
        log: rec.log,
      });

      assert.deepEqual(results, [{ bot: 'kb', chat: 'chat-1', ok: false }]);
      assert.equal(rec.lines.length, 1, `expected one log line, got: ${JSON.stringify(rec.lines)}`);
      assert.equal(rec.lines[0], EXPECTED_LINE);
      assert.ok(rec.lines[0].includes('next session start or inbox'), rec.lines[0]);
      assert.ok(!rec.lines[0].includes('next turn or inbox'), rec.lines[0]);
      assert.ok(!rec.lines[0].includes('secret notice text'), 'must not log notice body');
    });
  }
});

// ------------------------------------------------------------ Section 4: Plugin manifest descriptions

describe('139.4 plugin manifest descriptions name all five harnesses including GitHub Copilot', () => {
  for (const harness of HARNESSES) {
    const rel = MANIFEST_FILES[harness];
    test(`${rel} description names all five harnesses`, () => {
      const manifest = JSON.parse(readRepoFile(rel));
      assert.equal(typeof manifest.description, 'string', `${rel}: description must be a string`);
      for (const label of ALL_HARNESS_LABELS) {
        assert.ok(
          manifest.description.includes(label),
          `${rel}: description must name "${label}", got: ${JSON.stringify(manifest.description)}`,
        );
      }
    });
  }
});

// ------------------------------------------------------------ Section 5: READMEs

const FOLDER_STAY_RE =
  /\b(?:stay(?:s)?\s+in\s+place|must\s+stay|keep\b[^.\n]{0,40}\bin\s+place|leave\b[^.\n]{0,40}\bin\s+place|not\s+(?:delete|remove|move)\b[^.\n]{0,40}\b(?:folder|directory|checkout))\b/i;

describe('139.5 READMEs', () => {
  test('README.md Layout section says live-folder installs (Copilot, Claude Code, Orca) must keep their folder in place, not only Copilot', () => {
    const readme = readRepoFile('README.md');
    const layout = markdownSection(readme, 2, /^Layout$/i, 'README.md');

    // Must not claim only Copilot needs the folder kept in place.
    assert.doesNotMatch(
      layout,
      /\bonly\s+(?:GitHub\s+)?Copilot\b/i,
      `README.md Layout must not claim only Copilot needs the folder kept in place:\n${layout}`,
    );
    assert.doesNotMatch(
      layout,
      /\b(?:GitHub\s+)?Copilot\s+only\b[^.\n]*\b(?:folder|checkout|place|stay|keep)\b/i,
      `README.md Layout must not limit keeping the folder to Copilot only:\n${layout}`,
    );

    // Copied installs still noted (Codex, Antigravity).
    assert.match(layout, /\bCodex\b/i, 'README.md Layout mentions Codex');
    assert.match(layout, /\bAntigravity\b/i, 'README.md Layout mentions Antigravity');

    // Live-folder installs (Copilot, Claude Code, Orca) must each be associated with staying in place.
    const paras = paragraphs(layout);
    const combinedPara = paras.some(
      (p) =>
        FOLDER_STAY_RE.test(p) &&
        /\bCopilot\b/i.test(p) &&
        /\bClaude\s+Code\b/i.test(p) &&
        /\bOrca\b/i.test(p),
    );
    const eachInOwnPara = ['Copilot', 'Claude Code', 'Orca'].every((name) =>
      paras.some((p) => new RegExp(`\\b${name.replace(' ', '\\s+')}\\b`, 'i').test(p) && FOLDER_STAY_RE.test(p)),
    );
    assert.ok(
      combinedPara || eachInOwnPara,
      `README.md Layout must state that Copilot, Claude Code, and Orca must keep their folder in place:\n${layout}`,
    );
  });

  test('plugins/claude-code/README.md states folder must stay in place', () => {
    const readme = readRepoFile('plugins/claude-code/README.md');
    assert.match(
      readme,
      FOLDER_STAY_RE,
      'plugins/claude-code/README.md must state the local folder must stay in place',
    );
  });

  test('plugins/claude-code/README.md mentions agent-msg connect', () => {
    const readme = readRepoFile('plugins/claude-code/README.md');
    assert.ok(
      readme.includes('agent-msg connect'),
      'plugins/claude-code/README.md must mention `agent-msg connect`',
    );
  });

  test('plugins/orca/README.md states folder must stay in place for bin/server.js', () => {
    const readme = readRepoFile('plugins/orca/README.md');
    assert.ok(readme.includes('bin/server.js'), 'plugins/orca/README.md mentions bin/server.js');
    assert.match(
      readme,
      FOLDER_STAY_RE,
      'plugins/orca/README.md must state the folder must stay in place',
    );
  });

  test('plugins/orca/README.md mentions agent-msg connect', () => {
    const readme = readRepoFile('plugins/orca/README.md');
    assert.ok(
      readme.includes('agent-msg connect'),
      'plugins/orca/README.md must mention `agent-msg connect`',
    );
  });

  test('plugins/codex/README.md mentions agent-msg connect', () => {
    const readme = readRepoFile('plugins/codex/README.md');
    assert.ok(
      readme.includes('agent-msg connect'),
      'plugins/codex/README.md must mention `agent-msg connect`',
    );
  });

  test('plugins/copilot/README.md mentions agent-msg connect and keeps exact approval notice', () => {
    const readme = readRepoFile('plugins/copilot/README.md');
    assert.ok(
      readme.includes('agent-msg connect'),
      'plugins/copilot/README.md must mention `agent-msg connect`',
    );
    assert.ok(
      oneLine(readme).includes(COPILOT_APPROVAL_NOTICE),
      'plugins/copilot/README.md must keep the exact approval notice sentence intact',
    );
  });

  test('plugins/antigravity/README.md mentions agent-msg connect', () => {
    const readme = readRepoFile('plugins/antigravity/README.md');
    assert.ok(
      readme.includes('agent-msg connect'),
      'plugins/antigravity/README.md must mention `agent-msg connect`',
    );
  });

  test('plugins/antigravity/README.md removes spike 21/30 leftover cleanup', () => {
    const readme = readRepoFile('plugins/antigravity/README.md');
    assert.ok(
      !readme.includes('agent-msg-spike'),
      'plugins/antigravity/README.md must not include spike 21 leftover cleanup (agent-msg-spike)',
    );
    assert.ok(
      !readme.includes('agent-msg-caller-spike'),
      'plugins/antigravity/README.md must not include spike 30 leftover cleanup (agent-msg-caller-spike)',
    );
  });

  test('plugins/antigravity/README.md states setup tells (not asks) about friends while Antigravity asks and writes the grant', () => {
    const readme = readRepoFile('plugins/antigravity/README.md');
    const unwrapped = unwrapMarkdown(readme);
    assert.ok(readme.includes('mcp(agent-msg_msg/friends)'), 'mentions mcp(agent-msg_msg/friends)');
    assert.ok(readme.includes('~/.gemini/config/config.json'), 'mentions ~/.gemini/config/config.json');

    // Must NOT claim setup asks for friends (unless explicitly negated).
    // Stop at clause boundaries (., ;, newline) so "Setup tells ...; Antigravity asks ..."
    // does not cross the semicolon into Antigravity's clause.
    const clauses = sentencesAndLines(unwrapped).flatMap((s) => s.split(/;\s*/));
    for (const c of clauses) {
      if (/\bsetup\b[^.;\n]{0,80}\basks?\b[^.;\n]{0,80}\bfriends\b/i.test(c)) {
        assert.match(
          c,
          /\b(?:does\s+not|doesn't|never|not)\s+ask/i,
          `plugins/antigravity/README.md must not say setup asks for friends (found: ${JSON.stringify(c)})`,
        );
      }
    }

    // Must state that setup tells about friends and Antigravity asks/writes the grant.
    const setupTells =
      /\bsetup\b[^.;\n]{0,80}\b(?:tells?|prints?|notes?|shows?)\b[^.;\n]{0,80}\bfriends\b/i.test(unwrapped) ||
      /\bsetup\b[^.;\n]{0,80}\b(?:only\s+tells?|does\s+not\s+(?:ask|write))\b/i.test(unwrapped);
    assert.ok(
      setupTells,
      'plugins/antigravity/README.md must state that setup tells (not asks) about friends',
    );
    const agyAsksAndWrites = paragraphs(unwrapped).some(
      (p) =>
        /\bAntigravity\b/i.test(p) &&
        /\basks?\b/i.test(p) &&
        /\b(?:writes?|adds?|saves?|records?)\b/i.test(p) &&
        /\bfriends\b/i.test(p),
    );
    assert.ok(
      agyAsksAndWrites,
      'plugins/antigravity/README.md must state that Antigravity asks and writes the friends grant when allowed',
    );
  });
});
