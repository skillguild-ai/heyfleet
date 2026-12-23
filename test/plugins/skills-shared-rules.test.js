// Tests of the shared skill rules across all five harnesses, the Copilot
// waker definite-failure log line, plugin manifest descriptions, and READMEs.
//
// Spec:
//   - openspec/specs/harness-plugins/spec.md
//   - openspec/specs/message-delivery/spec.md

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { repoRoot, scratch } from '../core/helpers/procs.js';
import { T0, MINUTE } from '../core/helpers/messages.js';
import { codexStore, setIdentity } from './codex/helpers.js';
import { logRecorder } from './copilot/waker-helpers.js';
import { wakeDue } from '../../core/copilot-waker.js';

const HARNESSES = ['claude-code', 'codex', 'orca', 'antigravity', 'copilot'];
const ALL_HARNESS_LABELS = ['Claude Code', 'Codex', 'Orca', 'Antigravity', 'GitHub Copilot'];

const SKILL_FILES = {
  'claude-code': 'plugins/claude-code/skills/heyfleet/SKILL.md',
  codex: 'plugins/codex/skills/heyfleet/SKILL.md',
  orca: 'plugins/orca/skills/heyfleet/SKILL.md',
  antigravity: 'plugins/antigravity/skills/heyfleet/SKILL.md',
  copilot: 'plugins/copilot/skills/heyfleet/SKILL.md',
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
    name: 'every-notice-wakes-and-costs-a-turn',
    check(harness, body) {
      const hasRule = blocks(body).some(
        (b) =>
          /\b(?:every|each)\s+notice\s+wakes\b/i.test(b) &&
          (/\bcosts?\b[^.;\n]{0,60}\bturn\b/i.test(b) || /\bturn\b[^.;\n]{0,40}\bcosts?\b/i.test(b)),
      );
      assert.ok(hasRule, `[${harness}] must say in one item that every notice wakes its receiver and costs a turn there`);
      for (const old of [/\bwake:\s*(?:true|false)\b/i, /`wake`/i, /\bwake[- ](?:off|on)\b/i]) {
        assert.doesNotMatch(body, old, `[${harness}] must not speak of the old switch any more`);
      }
    },
  },
  {
    name: 'when-to-set-fyi',
    check(harness, body) {
      const hasRule = blocks(body).some((b) =>
        sentencesAndLines(b).some(
          (s) =>
            /\bfyi:\s*true\b/.test(s) &&
            /\bexpect\w*\s+nothing\b|\bnothing\s+back\b|\bno\s+(?:answer|reply)\b|\b(?:not|n't)\s+expect\b/i.test(s) &&
            !/\b(?:never|not|n't)\s+(?:set|give|use)\b/i.test(s),
        ),
      );
      assert.ok(hasRule, `[${harness}] must say that the sender sets \`fyi: true\` when it expects nothing back`);
    },
  },
  {
    name: 'notice-for-information-is-never-answered',
    check(harness, body) {
      const item = blocks(body).find((b) =>
        sentencesAndLines(b).some(
          (s) =>
            /\bfor\s+(?:your\s+)?information\b/i.test(s) &&
            /\b(?:never|not|n't)\b[^.\n]{0,40}\b(?:answer|reply|replied|respond)/i.test(s),
        ),
      );
      assert.ok(item, `[${harness}] must say that a notice for information is never answered`);
      assert.match(item, /\b(?:go(?:es)?|carry|carries)\s+on\b/i, `[${harness}] its receiver goes on with its own work`);
      assert.match(item, /\bends?\b[^.\n]{0,20}\bturn\b/i, `[${harness}] or ends its turn`);
    },
  },
  {
    name: 'inbox-has-every-unread-notice',
    check(harness, body) {
      const hasRule = sentencesAndLines(body).some((s) => /`inbox`\s+has\s+every\s+unread\s+notice\b[^.\n]*\bhint\s+or\s+not\b/i.test(s));
      assert.ok(hasRule, `[${harness}] must say that \`inbox\` has every unread notice, hint or not`);
    },
  },
  {
    // From 2026-12-22: the sender hears when nobody read a notice, and must know when silence says nothing.
    name: 'told-when-nobody-reads',
    check(harness, body) {
      const item = blocks(body).find(
        (b) => /\b(?:nobody|no\s+one|not)\b[^.\n]{0,60}\bread\w*\b/i.test(b) && /\b30[\s-]+minutes?\b/i.test(b),
      );
      assert.ok(item, `[${harness}] must say in one item what happens when nobody reads a notice within 30 minutes`);
      assert.match(item, /\b(?:tells?|told|reports?|hears?)\b/i, `[${harness}] the sender is told`);
      const said = sentencesAndLines(item);
      const exception = said.filter((s) => /\b(?:not|never|no|unless|except|only)\b/i.test(s)).join(' ');
      assert.match(exception, /\bfyi\b|\bfor\s+(?:your\s+)?information\b/i, `[${harness}] not for a notice for information`);
      assert.match(
        exception,
        /\b(?:not|never|nothing|no)\b[^.\n]{0,60}\breport\w*\b|\breport\w*\b[^.\n]{0,60}\b(?:not|never|nothing|before|earlier)\b/i,
        `[${harness}] nor when the receiver has not reported reading so far`,
      );
      assert.ok(
        said.some((s) => /\b(?:not|never|nothing|n't)\b[^.\n]{0,60}\b(?:answer\w*|repl(?:y|ies|ied)|respond)\b/i.test(s)),
        `[${harness}] such a report is not answered`,
      );
    },
  },
  {
    // From 2026-12-22: the skills said flatly that sending again does not help.
    // That is wrong when the other side dropped the notice.
    name: 'sending-again-after-a-report',
    check(harness, body) {
      const ctx = `[${harness} / sending-again-after-a-report]`;
      const item = blocks(body).find((b) => b.includes('[heyfleet report') && /\b30[\s-]+minutes?\b/i.test(b));
      assert.ok(item, `${ctx} must have the item on the report`);
      const said = sentencesAndLines(item);
      const flat = said.filter(
        (s) =>
          /\b(?:again|resend\w*)\b[^.\n]{0,60}\b(?:not|never|no|n't)\b[^.\n]{0,20}\b(?:help|use|point)\w*/i.test(s) &&
          !/\b(?:if|when|while|then|may|might|can|could|case|as\s+long\s+as|unless)\b/i.test(s),
      );
      assert.deepEqual(flat, [], `${ctx} must not say with no condition that sending again does not help`);
      assert.match(
        item,
        /\b(?:may|might|can|could|if|either)\b[^.\n]{0,80}\bwait(?:s|ing)?\b|\bwait(?:s|ing)?\b[^.\n]{0,40}\b(?:perhaps|maybe)\b/i,
        `${ctx} the notice may still wait there`,
      );
      assert.match(item, /\bremov\w*\b/i, `${ctx} or the other side removed this one`);
      assert.match(
        item,
        /\bconfirm\w*\b[^.\n]{0,40}\bkeys?\b|\bkeys?\b[^.\n]{0,40}\bconfirm\w*/i,
        `${ctx} or it has not confirmed the new keys`,
      );
      assert.match(item, /\b(?:drop\w*|refus\w*|discard\w*|thrown\s+away)\b/i, `${ctx} then the notice was dropped`);
      assert.match(
        item,
        /\b(?:once|after|until|when|before)\b[^.\n]{0,60}\b(?:settled|sorted|solved|cleared|confirm\w*|add(?:s|ed)?|friends?)\b/i,
        `${ctx} and a new one arrives only once that is settled`,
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
      const connectBlocks = blocks(body).filter((b) => b.includes('heyfleet connect'));
      assert.ok(
        connectBlocks.length > 0,
        `${ctx} must name \`heyfleet connect\` for connecting apps on one machine`,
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
        `${ctx} must state in the \`heyfleet connect\` item that it connects apps on one machine, is run by the user in a terminal, and is never run by the agent`,
      );
    },
  },
  {
    name: 'do-not-touch-store',
    check(harness, body) {
      const ctx = `[${harness} / do-not-touch-store]`;
      const storeBlocks = blocks(body).filter((b) => b.includes('~/.heyfleet'));
      assert.ok(
        storeBlocks.length > 0,
        `${ctx} must warn not to read or change ~/.heyfleet`,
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
        `${ctx} must forbid BOTH reading and changing ~/.heyfleet and state that the heyfleet tools are the only way in`,
      );
    },
  },
];

describe('shared skill rules across all five harnesses', () => {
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

// ------------------------------------------------------------ The table of what happens on the other side

// The sender can choose rightly only when it knows what each app does with a
// notice (2026-12-22), so all five skills carry one table.
const TABLE_HEADER = '| Receiving app | Chat is idle | Chat is in a turn | App is closed, or the chat cannot be woken |';

// The table as it stands in the file, line by line.
function skillTable(harness) {
  const rel = SKILL_FILES[harness];
  const lines = readRepoFile(rel).split(/\r?\n/);
  const at = lines.indexOf(TABLE_HEADER);
  assert.ok(at >= 0, `${rel}: has the table with the header ${TABLE_HEADER}`);
  assert.equal(lines.lastIndexOf(TABLE_HEADER), at, `${rel}: has it once`);
  const section = lines.slice(0, at).findLast((l) => /^##[ \t]/.test(l));
  assert.match(section ?? '', /^##[ \t]+Sending[ \t]*$/, `${rel}: the table is in the section Sending`);
  let end = at;
  while (end < lines.length && lines[end].startsWith('|')) end += 1;
  return lines.slice(at, end);
}

const cellsOf = (line) => line.replace(/^\||\|[ \t]*$/g, '').split('|').map((c) => c.replace(/[*`]/g, '').trim());

// { app: [idle, in a turn, cannot be woken] }
function tableRows(harness) {
  const [, rule, ...rows] = skillTable(harness);
  assert.match(rule ?? '', /^\|(?:[ \t]*:?-+:?[ \t]*\|){4}[ \t]*$/, `${harness}: a markdown table of four columns`);
  const cells = rows.map(cellsOf);
  for (const row of cells) {
    assert.equal(row.length, 4, `${harness}: four cells: ${JSON.stringify(row)}`);
    for (const cell of row) assert.notEqual(cell, '', `${harness}: no empty cell: ${JSON.stringify(row)}`);
  }
  assert.deepEqual(cells.map(([app]) => app).sort(), [...ALL_HARNESS_LABELS].sort(), `${harness}: one row for each app`);
  return Object.fromEntries(cells.map(([app, ...facts]) => [app, facts]));
}

const INSIDE_TURN = /\b(?:inside|within|during|in)\b[^.;]*\bturn\b/i;
const AFTER_TURN = /\bafter\b[^.;]*\b(?:turn|it)\b/i;
const NEXT_TURN = /\bnext\s+turn\b/i;
const NEXT_START = /\bnext\s+session\s+start\b/i;

describe('the table of what happens to a notice in each receiving app', () => {
  test('all five skills carry the same table, character for character', () => {
    const first = skillTable(HARNESSES[0]).join('\n');
    for (const harness of HARNESSES.slice(1)) assert.equal(skillTable(harness).join('\n'), first, harness);
  });

  for (const harness of HARNESSES) {
    test(`${harness}: idle: a turn starts in every app, in Orca by Orca mail`, () => {
      const rows = tableRows(harness);
      for (const [app, [idle]] of Object.entries(rows)) {
        assert.match(idle, /\bstarts?\b[^.;]*\bturn\b|\bturn\b[^.;]*\bstarts?\b/i, `${app}: ${idle}`);
        if (app === 'Orca') assert.match(idle, /\bOrca\s+mail\b/i, `${app}: ${idle}`);
        else assert.doesNotMatch(idle, /\bmail\b/i, `${app}: ${idle}`);
      }
    });

    test(`${harness}: in a turn: Antigravity and GitHub Copilot inside it, Codex and Orca after it, Claude Code after it at the latest`, () => {
      const rows = tableRows(harness);
      for (const app of ['Antigravity', 'GitHub Copilot']) {
        const [, busy] = rows[app];
        assert.match(busy, INSIDE_TURN, `${app}: ${busy}`);
        assert.doesNotMatch(busy, AFTER_TURN, `${app}: ${busy}`);
      }
      for (const app of ['Codex', 'Orca', 'Claude Code']) {
        const [, busy] = rows[app];
        assert.match(busy, AFTER_TURN, `${app}: ${busy}`);
        if (app === 'Claude Code') assert.match(busy, /\blatest\b/i, `${app}: ${busy}`);
        else assert.doesNotMatch(busy, /\blatest\b|\b(?:inside|within|during)\b/i, `${app}: ${busy}`);
      }
    });

    test(`${harness}: cannot be woken: the next turn in Claude Code, Codex and Antigravity, the next session start in GitHub Copilot, only the inbox in Orca`, () => {
      const rows = tableRows(harness);
      for (const app of ['Claude Code', 'Codex', 'Antigravity']) {
        const [, , closed] = rows[app];
        assert.match(closed, NEXT_TURN, `${app}: ${closed}`);
        assert.doesNotMatch(closed, NEXT_START, `${app}: ${closed}`);
      }
      const [, , copilot] = rows['GitHub Copilot'];
      assert.match(copilot, NEXT_START, copilot);
      assert.doesNotMatch(copilot, NEXT_TURN, copilot);
      const [, , orca] = rows.Orca;
      assert.match(orca, /\bonly\b[^.;]*\binbox\b|\binbox\b[^.;]*\bonly\b/i, orca);
      assert.doesNotMatch(orca, NEXT_TURN, orca);
      assert.doesNotMatch(orca, NEXT_START, orca);
    });
  }
});

describe('harness-specific skill differences stay intact', () => {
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
      assert.equal(fields.name, 'heyfleet', `${harness}: frontmatter name`);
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
    assert.equal(fields.name, 'heyfleet', 'orca: frontmatter name');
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

describe('Copilot waker definite-failure log line', () => {
  const NOW = T0 + 5 * MINUTE;
  const EXPECTED_LINE =
    'heyfleet: wake for kb not sent to chat chat-1; its notices stay unread for the next session start or inbox';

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

describe('plugin manifest descriptions name all five harnesses including GitHub Copilot', () => {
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

describe('READMEs', () => {
  test('README.md says that every notice wakes its receiver, and no README tells of a notice with wake on or off', () => {
    assert.match(oneLine(readRepoFile('README.md')), /\b(?:every|each|all)\s+notices?\b[^.]*\bwakes?\b/i, 'README.md');
    for (const rel of ['README.md', ...HARNESSES.map((h) => `plugins/${h}/README.md`)]) {
      assert.doesNotMatch(readRepoFile(rel), /\bwake[- ](?:on|off)\b|\bwake:\s*(?:true|false)\b/i, rel);
    }
  });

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

  test('plugins/claude-code/README.md mentions heyfleet connect', () => {
    const readme = readRepoFile('plugins/claude-code/README.md');
    assert.ok(
      readme.includes('heyfleet connect'),
      'plugins/claude-code/README.md must mention `heyfleet connect`',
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

  test('plugins/orca/README.md mentions heyfleet connect', () => {
    const readme = readRepoFile('plugins/orca/README.md');
    assert.ok(
      readme.includes('heyfleet connect'),
      'plugins/orca/README.md must mention `heyfleet connect`',
    );
  });

  test('plugins/codex/README.md mentions heyfleet connect', () => {
    const readme = readRepoFile('plugins/codex/README.md');
    assert.ok(
      readme.includes('heyfleet connect'),
      'plugins/codex/README.md must mention `heyfleet connect`',
    );
  });

  test('plugins/copilot/README.md mentions heyfleet connect and keeps exact approval notice', () => {
    const readme = readRepoFile('plugins/copilot/README.md');
    assert.ok(
      readme.includes('heyfleet connect'),
      'plugins/copilot/README.md must mention `heyfleet connect`',
    );
    assert.ok(
      oneLine(readme).includes(COPILOT_APPROVAL_NOTICE),
      'plugins/copilot/README.md must keep the exact approval notice sentence intact',
    );
  });

  test('plugins/antigravity/README.md mentions heyfleet connect', () => {
    const readme = readRepoFile('plugins/antigravity/README.md');
    assert.ok(
      readme.includes('heyfleet connect'),
      'plugins/antigravity/README.md must mention `heyfleet connect`',
    );
  });

  test('plugins/antigravity/README.md holds no leftover cleanup of old test plugins', () => {
    const readme = readRepoFile('plugins/antigravity/README.md');
    assert.ok(
      !readme.includes('heyfleet-spike'),
      'plugins/antigravity/README.md must not include the leftover cleanup of an old test plugin (heyfleet-spike)',
    );
    assert.ok(
      !readme.includes('heyfleet-caller-spike'),
      'plugins/antigravity/README.md must not include the leftover cleanup of an old test plugin (heyfleet-caller-spike)',
    );
  });

  test('plugins/antigravity/README.md states setup tells (not asks) about friends while Antigravity asks and writes the grant', () => {
    const readme = readRepoFile('plugins/antigravity/README.md');
    const unwrapped = unwrapMarkdown(readme);
    assert.ok(readme.includes('mcp(heyfleet_heyfleet/friends)'), 'mentions mcp(heyfleet_heyfleet/friends)');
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
