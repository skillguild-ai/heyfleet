// Step 10 (task 10.1) of the OpenSpec change `handle-a-reminder-at-the-next-step`:
// the `send` result texts in docs/design.md, the rare-cases rule in all five
// skills, what README.md, the five plugin READMEs and docs/design.md say for a
// chat in a turn (only as far as seen) and on rare cases, and the three carried
// points in the change folder (distinguishing Codex live checks 7.1 and 7.5,
// and naming what was not tried live in Codex's row of design.md).
//
// Written from the requirement, not from the implementation:
//   - openspec/changes/handle-a-reminder-at-the-next-step/tasks.md (10.1)
//   - openspec/changes/handle-a-reminder-at-the-next-step/proposal.md
//   - openspec/changes/handle-a-reminder-at-the-next-step/design.md
//   - openspec/changes/handle-a-reminder-at-the-next-step/specs/message-delivery/spec.md
//   - openspec/changes/handle-a-reminder-at-the-next-step/specs/harness-plugins/spec.md

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { repoRoot } from './core/helpers/procs.js';

const APPS = ['claude-code', 'codex', 'orca', 'antigravity', 'copilot'];
const PLUGIN_README = (app) => `plugins/${app}/README.md`;
const SKILL_FILE = (app) => `plugins/${app}/skills/heyfleet/SKILL.md`;

const read = (rel) => {
  try {
    return fs.readFileSync(path.join(repoRoot, rel), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
};

// Resolve the change folder whether the change is still open or already
// archived under openspec/changes/archive/<YYYY-MM-DD>-<change>/.
const CHANGE = 'handle-a-reminder-at-the-next-step';
const CHANGE_DIR = (() => {
  const open = `openspec/changes/${CHANGE}`;
  if (fs.existsSync(path.join(repoRoot, open, 'design.md'))) return open;
  const archive = 'openspec/changes/archive';
  let dated = [];
  try {
    dated = fs.readdirSync(path.join(repoRoot, archive))
      .filter((name) => new RegExp(`^\\d{4}-\\d{2}-\\d{2}-${CHANGE}$`).test(name))
      .map((name) => `${archive}/${name}`)
      .filter((dir) => fs.existsSync(path.join(repoRoot, dir, 'design.md')));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (dated.length === 1) return dated[0];
  return null;
})();

const EXPECTED_SEND_TEXTS = {
  'Claude Code': "Claude Code tries to wake the receiving chat now; for a chat in a turn it tries to remind it after its next tool call, or else after that turn. If it cannot be woken, the notice stays unread for that chat's next turn or inbox",
  Codex: "Codex tries to wake the receiving chat now; for a chat in a turn it tries to remind it after its next tool call, or else after that turn. If it cannot be woken, the notice stays unread for that chat's next turn or inbox",
  Orca: "Orca tries to deliver it to the receiving chat as Orca mail now; for a chat in a turn it tries to deliver it after its next tool call, or else after that turn. If that fails, the notice stays unread for the bot's inbox action",
  Antigravity: "Antigravity tries to wake the receiving chat now, also inside a running turn. If it cannot be woken, the notice stays unread for that chat's next turn or inbox",
  Copilot: "Copilot tries to wake the receiving chat now, also inside a running turn. If it cannot be woken, the notice stays unread for that chat's next session start or inbox",
};

// ============================================================ text helpers

// Paragraphs, list items, table rows, and headings with wrapped lines joined.
function blocksOf(text) {
  const blocks = [];
  let current = null;
  let fenced = false;
  const close = () => {
    if (current !== null && current.trim()) blocks.push(current.trim());
    current = null;
  };
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) { close(); fenced = !fenced; continue; }
    if (fenced) { close(); if (line.trim()) blocks.push(line.trim()); continue; }
    if (!line.trim()) { close(); continue; }
    if (/^\s*(?:#{1,6}\s|\||[-*+]\s|\d+[.)]\s|>)/.test(line)) { close(); current = line; continue; }
    current = current === null ? line : `${current} ${line.trim()}`;
  }
  close();
  return blocks;
}

const sentencesOf = (text) => blocksOf(text).flatMap((b) => b.split(/(?<=[.!?])\s+(?=[A-Z`"“'*(\[_])/));

function sectionOf(text, headingRe) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^#{1,6}\s/.test(line) && headingRe.test(line));
  if (start < 0) return '';
  const level = lines[start].match(/^#+/)[0].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const m = lines[i].match(/^(#{1,6})\s/);
    if (m && m[1].length <= level) { end = i; break; }
  }
  return lines.slice(start, end).join('\n');
}

const all = (text, patterns) => patterns.every((re) => re.test(text));

function saysTogether(file, text, what, ...patterns) {
  assert.ok(
    blocksOf(text).some((block) => all(block, patterns)),
    `${file} does not say ${what}: no paragraph, list item or table row matches all of ${patterns.join(', ')}`,
  );
}

function noSentence(file, text, what, bad) {
  const found = sentencesOf(text).filter(bad);
  assert.equal(found.length, 0, `${file} ${what}:\n${found.map((s) => `  - ${s.slice(0, 300)}`).join('\n')}\n`);
}

// Parse a markdown table starting at `headerIndex` in `lines`; returns rows as
// arrays of trimmed cell strings (without header and separator) and `endIndex`.
function parseTableAt(lines, headerIndex) {
  const rows = [];
  let i = headerIndex + 2; // skip header and separator
  while (i < lines.length && lines[i].trim().startsWith('|')) {
    const cells = lines[i]
      .trim()
      .replace(/^\||\|$/g, '')
      .split('|')
      .map((c) => c.trim());
    rows.push(cells);
    i += 1;
  }
  return { rows, endIndex: i };
}

// The maintainer's one sentence on rare cases (2026-12-28):
// "In a rare case a reminder can come late, but the message is not lost: it
// stays in the inbox, and the next reminder counts it."
function assertRareCases(file, text) {
  const blocks = blocksOf(text);
  const matching = blocks.filter((b) =>
    /\brare\b/i.test(b)
    && /\breminders?\b[^.;:\n]{0,45}\blate\b|\blate\b[^.;:\n]{0,45}\breminders?\b/i.test(b)
    && /\b(?:not|never)\s+lost\b/i.test(b)
    && /\b(?:stays?|remains?|waits?)\b[^.;:\n]{0,35}\b`?inbox`?\b|\bin\s+the\s+`?inbox`?\b/i.test(b)
    && /\bnext\s+reminder\b[^.;:\n]{0,35}\bcounts?\b/i.test(b)
    && !/\bnext\s+reminder\b[^.;:\n]{0,20}\b(?:not|never|doesn't|does not)\s+count/i.test(b),
  );
  assert.ok(
    matching.length > 0,
    `${file} does not include the rare-cases rule in one block (rare case, reminder can come late, message is not lost, stays in the inbox, and the next reminder counts it)`,
  );
}

// Clauses within a note, split on semicolons, sentence boundaries, em-dashes,
// contrasting conjunctions (", whereas", ", while"), or a comma-and introducing
// the second check (", and on 2026-12-29", ", and live check 7.5").
const clausesOf = (text) => text
  .split(/[;]\s+|(?<=[.!?])\s+|\s+[—–]\s+|,\s+(?:whereas|while)\s+|,\s+and\s+(?=(?:on\s+2026|with\s+the\s+plugin|live\s+check|in\s+7\.5|7\.5\b))/i)
  .map((c) => c.trim())
  .filter(Boolean);

function assertCodexChecksDistinguished(where, text, { requireTaskNumbers = false } = {}) {
  const clauses = clausesOf(text);
  const probeClause = clauses.find((c) =>
    /2026-12-28/.test(c)
    && /\bthrowaway\b/i.test(c)
    && (/\bprobe\b/i.test(c) || /\bnot\s+the\s+fixed\s+hint\b/i.test(c))
    && (!requireTaskNumbers || /\b7\.1\b/.test(c)),
  );
  assert.ok(
    probeClause,
    `${where}: must attribute the 2026-12-28${requireTaskNumbers ? ' (7.1)' : ''} throwaway plugin check to probe text (not the fixed hint) in its own clause; got: ${text}`,
  );
  assert.doesNotMatch(
    probeClause,
    /\bcalled?\s+`?inbox`?\b/i,
    `${where}: the 2026-12-28 throwaway plugin clause must not claim the model called inbox: ${probeClause}`,
  );
  assert.doesNotMatch(
    probeClause,
    /2026-12-29|\b7\.5\b/,
    `${where}: must not lump 2026-12-28 and 2026-12-29 into one shared clause: ${probeClause}`,
  );

  const buildClause = clauses.find((c) =>
    /2026-12-29/.test(c)
    && (/\btest\s+build\b/i.test(c) || /\bfixed\s+hint\b/i.test(c))
    && /\bcalls?\s+`?inbox`?|\bcalled\s+`?inbox`?|\bcall\s+`?inbox`?/i.test(c)
    && (!requireTaskNumbers || /\b7\.5\b/.test(c)),
  );
  assert.ok(
    buildClause,
    `${where}: must attribute the fixed hint and the model calling inbox by itself to the 2026-12-29${requireTaskNumbers ? ' (7.5)' : ''} test build check in its own clause; got: ${text}`,
  );
  assert.doesNotMatch(
    buildClause,
    /2026-12-28|\b7\.1\b|\bthrowaway\b/i,
    `${where}: the 2026-12-29 test build / inbox clause must not lump 2026-12-28 or 7.1 into it: ${buildClause}`,
  );
}

const RUNNING_TURN = /\bin\s+a\s+turn\b|\brunning\s+turn\b|\bbusy\s+(?:bot\s+)?chat\b|\balready\s+in\s+a\s+turn\b|\bif\s+one\s+runs\b/i;
const AFTER_TOOL = /\bafter\b[^.;\n]{0,35}\btool\s+call\b|\bPostToolUse\b/i;
const AFTER_TURN = /\bafter\b[^.;\n]{0,25}\b(?:that\s+turn|the\s+turn|it)\b/i;
const INTO_TURN = /\b(?:into|inside|during)\b[^.;,\n]{0,25}\b(?:(?:running\s+)?turn|it)\b|\bnext\s+step\b/i;
const ORCA_AFTER_TURN = /\bafter\b[^.;\n]{0,25}\b(?:that\s+turn|the\s+turn|it)\b|\bstarts?\s+a\s+new\s+turn\b[^.;\n]{0,45}\b(?:right\s+after|after|(?:when|once)\s+(?:that|the)\s+turn\s+ends?)\b/i;

// Split a block into top-level clauses (sentence boundaries, semicolons,
// contrasting conjunctions like ", and in ...", and colons after an intro
// clause that names no app, all outside parentheses), so two groups of apps
// in one paragraph or sentence do not lend each other's claim, while a
// parenthetical note stays attached to its clause.
const ANY_APP = /\b(?:Claude Code|Codex|Orca|Antigravity|Copilot)\b/;

function topLevelClauses(block) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < block.length; i += 1) {
    const ch = block[i];
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    else if (depth === 0) {
      const rest = block.slice(i);
      const semi = /^;\s+/.exec(rest);
      const sent = /^[.!?]\s+(?=[A-Z`"“'*(\[_])/.exec(rest);
      const conj = /^,\s+(?:and\s+(?=(?:in|for)\b)|(?:while|whereas)\s+)/i.exec(rest);
      const colon = /^:\s+/.exec(rest);
      const splitColon = colon && !ANY_APP.test(block.slice(start, i));
      const sep = semi || sent || conj || (splitColon ? colon : null);
      if (sep) {
        const end = sent ? i + 1 : i;
        const part = block.slice(start, end).trim();
        if (part) out.push(part);
        i += sep[0].length - 1;
        start = i + 1;
      }
    }
  }
  const tail = block.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function hasClauseInRunningTurnBlock(text, ...clausePatterns) {
  return blocksOf(text).some(
    (b) => RUNNING_TURN.test(b) && topLevelClauses(b).some((c) => all(c, clausePatterns)),
  );
}

function orcaInsideTurnWithoutFallback(text) {
  return blocksOf(text)
    .flatMap(topLevelClauses)
    .filter((c) => /\bOrca\b/.test(c) && INTO_TURN.test(c) && !ORCA_AFTER_TURN.test(c));
}

function matchesRootReadmeOrcaRunningTurn(text) {
  return blocksOf(text).some(
    (b) => RUNNING_TURN.test(b)
      && /\bmail\b/i.test(b)
      && topLevelClauses(b).some((c) => all(c, [/\bOrca\b/, AFTER_TOOL, AFTER_TURN])),
  ) && orcaInsideTurnWithoutFallback(text).length === 0;
}

function matchesOrcaPluginRunningTurn(text) {
  return blocksOf(text).some(
    (b) => /\bmail\b/i.test(b)
      && RUNNING_TURN.test(b)
      && (INTO_TURN.test(b) || AFTER_TOOL.test(b))
      && ORCA_AFTER_TURN.test(b),
  );
}

function matchesAntigravityPluginRunningTurn(text) {
  return blocksOf(text).some((b) => RUNNING_TURN.test(b) && INTO_TURN.test(b));
}

// ============================================================ docs/design.md

describe('docs/design.md', () => {
  const file = 'docs/design.md';
  const text = read(file);

  test('send result texts table matches the five harnesses\' expected send published texts', () => {
    const lines = text.split(/\r?\n/);
    const introIdx = lines.findIndex((l) => /^`send` result texts\b/.test(l));
    assert.ok(introIdx >= 0, `${file} has no "\`send\` result texts" table intro`);
    const headerIdx = lines.findIndex((l, i) => i > introIdx && /^\|\s*Harness\s*\|\s*Text\s*\|/.test(l));
    assert.ok(headerIdx > introIdx, `${file} has no "| Harness | Text |" table after "\`send\` result texts"`);
    const { rows } = parseTableAt(lines, headerIdx);
    const byHarness = Object.fromEntries(rows.map(([h, t]) => [h, t]));
    assert.deepEqual(
      Object.keys(byHarness).sort(),
      Object.keys(EXPECTED_SEND_TEXTS).sort(),
      `${file} send result texts table has one row per harness`,
    );
    for (const [harness, expected] of Object.entries(EXPECTED_SEND_TEXTS)) {
      assert.equal(byHarness[harness], expected, `${file} send result text for ${harness}`);
    }
  });

  test('explanation below send result texts and wake sections reflect what was seen live for all five apps, with no stale claims', () => {
    const lines = text.split(/\r?\n/);
    const introIdx = lines.findIndex((l) => /^`send` result texts\b/.test(l));
    const headerIdx = lines.findIndex((l, i) => i > introIdx && /^\|\s*Harness\s*\|\s*Text\s*\|/.test(l));
    assert.ok(headerIdx >= 0, `${file} has no send result texts table`);
    const { endIndex } = parseTableAt(lines, headerIdx);
    const afterLines = [];
    for (let i = endIndex; i < lines.length; i += 1) {
      if (!lines[i].trim()) {
        if (afterLines.length > 0) break;
        continue;
      }
      afterLines.push(lines[i].trim());
    }
    const explanation = afterLines.join(' ');
    assert.ok(explanation.length > 0, `${file} has an explanation paragraph below the send result texts table`);

    // All five apps reflected as seen live in the explanation paragraph.
    for (const app of ['Copilot', 'Antigravity', 'Codex', 'Orca', 'Claude Code']) {
      assert.match(explanation, new RegExp(`\\b${app}\\b`), `${file} explanation below table names ${app}`);
    }
    assert.match(explanation, /\bCopilot\b[^;.]*\b(?:moves?|running\s+turn)\b/i, `${file} explanation covers Copilot`);
    assert.match(explanation, /\bAntigravity\b[^;.]*\b(?:tool|model\s+call)\b/i, `${file} explanation covers Antigravity`);
    assert.match(explanation, /\bmodel\s+call\b/i, `${file} explanation covers Antigravity during a model call with no tool`);
    assert.match(explanation, /\bPostToolUse\b|\btool\s+call\b/i, `${file} explanation covers Codex / Claude Code tool-call hook`);
    assert.match(explanation, /\bOrca\b[^;.]*\b(?:running\s+turn|command|mail)\b/i, `${file} explanation covers Orca mail in a running turn`);

    // No stale claims in the explanation paragraph or anywhere in docs/design.md.
    assert.doesNotMatch(explanation, /\bin\s+the\s+one\s+case\s+tried\b/i, `${file} explanation no longer says Antigravity was only one case tried`);
    assert.doesNotMatch(explanation, /\bat\s+the\s+latest\b/i, `${file} explanation no longer says "at the latest" for Claude Code`);
    assert.doesNotMatch(explanation, /\bwas\s+not\s+tried\b/i, `${file} explanation no longer says Claude Code's waiter during a running turn was not tried`);
    assert.doesNotMatch(explanation, /\bOrca\b[^;.]*\bwaits?\s+for\s+its\s+next\s+turn\b/i, `${file} explanation no longer says Orca waits for its next turn`);

    noSentence(file, text, 'still claims Orca mail to a busy chat waits for its next turn [doc] / not tested',
      (s) => /\bmail\s+to\s+a\s+busy\s+chat\s+waits?\s+for\s+its\s+next\s+turn\b/i.test(s)
        || (/\bOrca\b/.test(s) && /\bbusy\s+chat\b/i.test(s) && /\bwaits?\s+for\s+its\s+next\s+turn\b/i.test(s) && /\b\[doc\b|\bnot\s+tested\b/i.test(s)));
    noSentence(file, text, 'still claims Antigravity send during a model call was not tried / [open]',
      (s) => /\bmodel\s+call\b/i.test(s) && /\bnot\s+tried\b/i.test(s) && /\[open\]/i.test(s));

    // Only-as-far-as-seen qualifications for Orca and Antigravity.
    saysTogether(file, text, 'that Orca\'s running-turn check was in Claude bots and Codex bots were not tried',
      /\bOrca\b/, /\bClaude\b/, /\bCodex\b/, /\bnot\s+(?:been\s+)?tried\b|\bnot\s+(?:been\s+)?tested\b/i);
    saysTogether(file, text, 'that Antigravity\'s running-turn check was on Send Immediately and Queue was not tried',
      /\bAntigravity\b|\bSend Immediately\b/, /\bSend Immediately\b/, /\bQueue\b/, /\bnot\s+(?:been\s+)?tried\b|\bnot\s+(?:been\s+)?tested\b/i);
  });

  test('includes the rare-cases sentence', () => {
    assertRareCases(file, text);
  });
});

// ============================================================ five SKILL.md files

describe('the five skills: rare-cases rule', () => {
  for (const app of APPS) {
    const file = SKILL_FILE(app);
    test(`${file}: includes the rare-cases rule`, () => {
      assertRareCases(file, read(file));
    });
  }
});

// ============================================================ README.md

describe('README.md', () => {
  const file = 'README.md';
  const text = read(file);

  test('states what Heyfleet tries for a chat in a turn for each of the five apps, only as far as seen', () => {
    assert.ok(
      hasClauseInRunningTurnBlock(text, /\bClaude Code\b/, AFTER_TOOL, AFTER_TURN),
      `${file} must describe Claude Code in a running-turn clause as after a tool call, or else after that turn`,
    );
    assert.ok(
      hasClauseInRunningTurnBlock(text, /\bCodex\b/, AFTER_TOOL, AFTER_TURN),
      `${file} must describe Codex in a running-turn clause as after a tool call, or else after that turn`,
    );
    assert.ok(
      matchesRootReadmeOrcaRunningTurn(text),
      `${file} must describe Orca (as Orca mail) in a running-turn clause as after a tool call, or else after that turn, and not in an inside-the-running-turn clause without the after-that-turn fallback`,
    );
    assert.deepEqual(
      orcaInsideTurnWithoutFallback(text),
      [],
      `${file} must not place Orca in an inside-the-running-turn clause without the after-that-turn fallback`,
    );
    assert.ok(
      hasClauseInRunningTurnBlock(text, /\bAntigravity\b/, INTO_TURN),
      `${file} must describe Antigravity in a running-turn clause as into/inside the running turn`,
    );
    assert.ok(
      hasClauseInRunningTurnBlock(text, /\bCopilot\b/, INTO_TURN),
      `${file} must describe GitHub Copilot in a running-turn clause as into/inside the running turn`,
    );

    // Only as far as seen: Orca Claude bots only (Codex bots not tried),
    // Antigravity Send Immediately only (Queue not tried).
    saysTogether(file, text, 'that Orca\'s running-turn behaviour was seen in Claude bots and Codex bots were not tried',
      /\bOrca\b|\bClaude\b/, /\bClaude\b/, /\bCodex\b/, /\bnot\s+(?:been\s+)?tried\b|\bnot\s+(?:been\s+)?tested\b/i);
    saysTogether(file, text, 'that Antigravity\'s running-turn behaviour was seen on Send Immediately and Queue was not tried',
      /\bAntigravity\b|\bSend Immediately\b/, /\bSend Immediately\b/, /\bQueue\b/, /\bnot\s+(?:been\s+)?tried\b|\bnot\s+(?:been\s+)?tested\b/i);
    noSentence(file, text, 'still says Claude Code reminds "at the latest" after a running turn',
      (s) => /\bClaude Code\b/.test(s) && RUNNING_TURN.test(s) && /\bat\s+the\s+latest\b/i.test(s));
  });

  test('includes the rare-cases sentence', () => {
    assertRareCases(file, text);
  });
});

// ============================================================ matcher self-checks

describe('README running-turn matchers reject opposite and misplaced claims', () => {
  test('INTO_TURN and plugin README matchers reject opposite claims that say the reminder waits until the turn ends', () => {
    const oppositeOrca = 'If a bot chat is already in a turn, the mail waits until that turn has ended.';
    const oppositeAgy = 'If the chat is already in a turn, the hint waits until that turn has ended.';
    const oppositeAgyIt = 'If the chat is already in a turn, the hint waits until it ends.';
    const oppositeDuring = 'During a command, the mail waits until that turn ends.';

    for (const bad of [oppositeOrca, oppositeAgy, oppositeAgyIt, oppositeDuring]) {
      assert.doesNotMatch(bad, INTO_TURN, `INTO_TURN must reject: ${bad}`);
    }

    assert.equal(matchesOrcaPluginRunningTurn(oppositeOrca), false, 'Orca plugin README matcher must reject opposite claim');
    assert.equal(
      matchesOrcaPluginRunningTurn('If a bot chat is already in a turn, Orca mail comes into that turn at its next step.'),
      false,
      'Orca plugin README matcher must reject a text with no fallback when no tool call is left',
    );
    assert.equal(
      matchesOrcaPluginRunningTurn('If a bot chat is already in a turn, Orca mail waits and starts a new turn right after.'),
      false,
      'Orca plugin README matcher must reject a text with no mid-turn / next-step delivery',
    );
    assert.equal(
      matchesOrcaPluginRunningTurn(
        'If a bot chat is already in a turn, Orca mail comes into that turn at its next step, or starts a new turn right after if no tool call is left.',
      ),
      true,
      'Orca plugin README matcher accepts mid-turn delivery with new-turn fallback',
    );
    assert.equal(
      matchesOrcaPluginRunningTurn(
        'If a bot chat is already in a turn, Orca mail comes in after a tool call, or else after that turn.',
      ),
      true,
      'Orca plugin README matcher accepts after-tool-call delivery with after-that-turn fallback',
    );

    assert.equal(matchesAntigravityPluginRunningTurn(oppositeAgy), false, 'Antigravity plugin README matcher must reject opposite claim');
    assert.equal(matchesAntigravityPluginRunningTurn(oppositeAgyIt), false, 'Antigravity plugin README matcher must reject opposite claim with "it"');
    assert.equal(
      matchesAntigravityPluginRunningTurn('If the chat is already in a turn, the hint comes into that turn.'),
      true,
      'Antigravity plugin README matcher accepts into-that-turn delivery',
    );
    assert.equal(
      matchesAntigravityPluginRunningTurn('If the chat is already in a turn, the hint comes inside it.'),
      true,
      'Antigravity plugin README matcher accepts inside-it delivery',
    );
  });

  test('root README matchers reject Orca in the inside-the-running-turn group and reject opposite claims', () => {
    const oldGroupingSentences =
      'When a chat is already in a turn, Antigravity, GitHub Copilot and Orca (as Orca mail) take it inside the running turn. '
      + 'Claude Code and Codex remind it after a tool call, or else after that turn.';
    assert.equal(matchesRootReadmeOrcaRunningTurn(oldGroupingSentences), false, 'old Orca inside-turn grouping across sentences must be rejected');
    assert.ok(orcaInsideTurnWithoutFallback(oldGroupingSentences).length > 0, 'old Orca inside-turn clause is flagged');

    const oldGroupingOneSentence =
      'If that chat is already in a turn, it tries to remind it at its next step without stopping the turn: '
      + 'in Antigravity (seen on Send Immediately; Queue has not been tried), GitHub Copilot and Orca (as Orca mail, seen in Claude bots; bots that run Codex have not been tried) inside the running turn, '
      + 'and in Claude Code and Codex after a tool call, or else after that turn.';
    assert.equal(matchesRootReadmeOrcaRunningTurn(oldGroupingOneSentence), false, 'old Orca inside-turn grouping within one sentence must be rejected');
    assert.ok(orcaInsideTurnWithoutFallback(oldGroupingOneSentence).length > 0, 'old Orca inside-turn clause in one sentence is flagged');

    const oppositeAfterColon =
      'If that chat is already in a turn, it tries to remind it at its next step without stopping the turn: '
      + 'in Antigravity and GitHub Copilot the hint waits until that turn has ended, '
      + 'and in Orca the mail waits until that turn has ended.';
    assert.equal(hasClauseInRunningTurnBlock(oppositeAfterColon, /\bAntigravity\b/, INTO_TURN), false, 'opposite Antigravity claim after colon rejected');
    assert.equal(hasClauseInRunningTurnBlock(oppositeAfterColon, /\bCopilot\b/, INTO_TURN), false, 'opposite Copilot claim after colon rejected');
    assert.equal(matchesRootReadmeOrcaRunningTurn(oppositeAfterColon), false, 'opposite Orca claim after colon rejected');

    const oppositeRoot =
      'In Antigravity and GitHub Copilot, if a chat is already in a turn, the hint waits until that turn has ended. '
      + 'In Orca, if a bot chat is already in a turn, the mail waits until that turn has ended.';
    assert.equal(hasClauseInRunningTurnBlock(oppositeRoot, /\bAntigravity\b/, INTO_TURN), false, 'opposite Antigravity claim rejected');
    assert.equal(hasClauseInRunningTurnBlock(oppositeRoot, /\bCopilot\b/, INTO_TURN), false, 'opposite Copilot claim rejected');
    assert.equal(matchesRootReadmeOrcaRunningTurn(oppositeRoot), false, 'opposite Orca claim rejected');

    for (const goodRoot of [
      'When a chat is already in a turn, Antigravity and GitHub Copilot take it inside the running turn; '
      + 'Claude Code, Codex and Orca (as Orca mail; seen in Claude bots, while bots that run Codex have not been tried) '
      + 'deliver it after a tool call, or else after that turn.',
      'If that chat is already in a turn, it tries to remind it at its next step without stopping the turn: '
      + 'in Antigravity (seen on Send Immediately; Queue has not been tried) and GitHub Copilot inside the running turn, '
      + 'and in Claude Code, Codex and Orca (as Orca mail, seen in Claude bots; bots that run Codex have not been tried) after a tool call, or else after that turn.',
    ]) {
      assert.equal(hasClauseInRunningTurnBlock(goodRoot, /\bAntigravity\b/, INTO_TURN), true, goodRoot);
      assert.equal(hasClauseInRunningTurnBlock(goodRoot, /\bCopilot\b/, INTO_TURN), true, goodRoot);
      assert.equal(hasClauseInRunningTurnBlock(goodRoot, /\bClaude Code\b/, AFTER_TOOL, AFTER_TURN), true, goodRoot);
      assert.equal(hasClauseInRunningTurnBlock(goodRoot, /\bCodex\b/, AFTER_TOOL, AFTER_TURN), true, goodRoot);
      assert.equal(matchesRootReadmeOrcaRunningTurn(goodRoot), true, goodRoot);
    }
  });
});

// ============================================================ five plugin READMEs

describe('the five plugin READMEs', () => {
  test('plugins/claude-code/README.md: states what Claude Code tries for a chat in a turn and the rare-cases sentence', () => {
    const file = PLUGIN_README('claude-code');
    const text = read(file);
    saysTogether(file, text, 'what Claude Code tries for a chat in a turn (after next tool call, or else after that turn)',
      RUNNING_TURN, AFTER_TOOL, AFTER_TURN);
    noSentence(file, text, 'still says "at the latest" for a running turn',
      (s) => RUNNING_TURN.test(s) && /\bat\s+the\s+latest\b/i.test(s));
    assertRareCases(file, text);
  });

  test('plugins/codex/README.md: states what Codex tries for a chat in a turn and the rare-cases sentence', () => {
    const file = PLUGIN_README('codex');
    const text = read(file);
    saysTogether(file, text, 'what Codex tries for a chat in a turn (PostToolUse / after next tool call, or else after that turn)',
      RUNNING_TURN, AFTER_TOOL, AFTER_TURN);
    assertRareCases(file, text);
  });

  test('plugins/orca/README.md: states what Orca tries for a chat in a turn (only as far as seen) and the rare-cases sentence', () => {
    const file = PLUGIN_README('orca');
    const text = read(file);
    assert.ok(
      matchesOrcaPluginRunningTurn(text),
      `${file} must say Orca mail comes into that turn (at its next step or after a tool call) and starts a new turn right after (or after that turn) if no tool call is left`,
    );
    saysTogether(file, text, 'that Orca was tried with Claude bots and Codex bots were not tried',
      /\bClaude\b/, /\bCodex\b/, /\bnot\s+(?:been\s+)?tried\b|\bnot\s+(?:been\s+)?tested\b/i);
    assertRareCases(file, text);
  });

  test('plugins/antigravity/README.md: states what Antigravity tries for a chat in a turn (only as far as seen) and the rare-cases sentence', () => {
    const file = PLUGIN_README('antigravity');
    const text = read(file);
    assert.ok(
      matchesAntigravityPluginRunningTurn(text),
      `${file} must say the hint comes into/inside that turn (not merely "in a turn")`,
    );
    saysTogether(file, text, 'that Antigravity was tried on Send Immediately and Queue was not tried',
      /\bSend Immediately\b/, /\bQueue\b/, /\bnot\s+(?:been\s+)?tried\b|\bnot\s+(?:been\s+)?tested\b/i);
    assertRareCases(file, text);
  });

  test('plugins/copilot/README.md: states what GitHub Copilot tries for a chat in a turn and the rare-cases sentence', () => {
    const file = PLUGIN_README('copilot');
    const text = read(file);
    saysTogether(file, text, 'what GitHub Copilot tries for a chat in a turn (into that running turn)',
      RUNNING_TURN, INTO_TURN);
    assertRareCases(file, text);
  });
});

// ============================================================ three carried points in change folder

describe(`change folder (${CHANGE}) carried points`, () => {
  test('design.md risk line distinguishes 7.1 (2026-12-28 throwaway plugin probe text) from 7.5 (2026-12-29 test build fixed hint + inbox)', () => {
    assert.ok(CHANGE_DIR, `could not find open or archived change folder for ${CHANGE}`);
    const file = `${CHANGE_DIR}/design.md`;
    const text = read(file);
    const risks = sectionOf(text, /^##\s+Risks\b/i);
    assert.ok(risks, `${file} has no "## Risks" section`);
    const codexRisk = blocksOf(risks).find((b) => /\b7\.1\b/.test(b) && /\b7\.5\b/.test(b));
    assert.ok(codexRisk, `${file} Risks section has a bullet mentioning 7.1 and 7.5`);
    assertCodexChecksDistinguished(`${file} (risk bullet)`, codexRisk, { requireTaskNumbers: true });
  });

  test('design.md Codex row "Not tried yet" lists what was not seen live and says unit tests cover them', () => {
    assert.ok(CHANGE_DIR, `could not find open or archived change folder for ${CHANGE}`);
    const file = `${CHANGE_DIR}/design.md`;
    const text = read(file);
    const lines = text.split(/\r?\n/);
    const headerIdx = lines.findIndex((l) => /^\|\s*App\s*\|\s*Into the running turn\b/.test(l));
    assert.ok(headerIdx >= 0, `${file} has no Context table starting with "| App | Into the running turn |"`);
    const { rows } = parseTableAt(lines, headerIdx);
    const codexRow = rows.find(([app]) => /^Codex\b/.test(app));
    assert.ok(codexRow, `${file} Context table has a Codex row`);
    assert.equal(codexRow.length, 4, `${file} Codex row has four columns`);
    const notTried = codexRow[3];

    assert.doesNotMatch(notTried, /\bnothing\s+for\s+this\s+change\b/i, `${file} Codex "Not tried yet" no longer says "Nothing for this change": ${notTried}`);
    assert.match(notTried, /\bretry\b[^.;]*\b(?:running\s+turn|5[\s-]*min)|(?:running\s+turn|5[\s-]*min)[^.;]*\bretry\b/i,
      `${file} Codex "Not tried yet" names the retry in a running turn after 5 minutes: ${notTried}`);
    assert.match(notTried, /\b(?:several|multiple)\s+notices?\b[^.;]*\btool\s+call\b|\btool\s+call\b[^.;]*\b(?:several|multiple)\s+notices?\b/i,
      `${file} Codex "Not tried yet" names several notices in one tool call: ${notTried}`);
    assert.match(notTried, /\bbusy\s+store\b/i,
      `${file} Codex "Not tried yet" names a busy store in the real app: ${notTried}`);
    assert.match(notTried, /\b(?:unit|automated)\s+tests?\b[^.;]*\bcover\b|\bcovered\s+by\s+(?:unit|automated)\s+tests?\b/i,
      `${file} Codex "Not tried yet" says unit tests cover them: ${notTried}`);
  });

  test('specs/harness-plugins/spec.md: Codex "A tool call in a running turn" distinguishes 2026-12-28 probe text from 2026-12-29 test build', () => {
    assert.ok(CHANGE_DIR, `could not find open or archived change folder for ${CHANGE}`);
    const targets = [`${CHANGE_DIR}/specs/harness-plugins/spec.md`];
    if (CHANGE_DIR.startsWith('openspec/changes/archive/')) targets.push('openspec/specs/harness-plugins/spec.md');

    for (const file of targets) {
      const text = read(file);
      const req = sectionOf(text, /^###\s+Requirement:\s+A Codex chat in a turn gets its reminder after a tool call\b/);
      assert.ok(req, `${file} has Codex running-turn requirement`);
      const scenario = sectionOf(req, /^####\s+Scenario:\s+A tool call in a running turn\b/);
      assert.ok(scenario, `${file} has scenario "A tool call in a running turn" under Codex requirement`);
      assertCodexChecksDistinguished(`${file} (Codex tool-call scenario)`, scenario);
    }
  });

  test('specs/message-delivery/spec.md: "Codex, a tool call in a running turn" distinguishes 2026-12-28 probe text from 2026-12-29 test build', () => {
    assert.ok(CHANGE_DIR, `could not find open or archived change folder for ${CHANGE}`);
    const targets = [`${CHANGE_DIR}/specs/message-delivery/spec.md`];
    if (CHANGE_DIR.startsWith('openspec/changes/archive/')) targets.push('openspec/specs/message-delivery/spec.md');

    for (const file of targets) {
      const text = read(file);
      const scenario = sectionOf(text, /^####\s+Scenario:\s+Codex, a tool call in a running turn\b/);
      assert.ok(scenario, `${file} has scenario "Codex, a tool call in a running turn"`);
      assertCodexChecksDistinguished(`${file} (Codex tool-call scenario)`, scenario);
    }
  });
});
