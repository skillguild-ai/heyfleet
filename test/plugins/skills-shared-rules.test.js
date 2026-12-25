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
import { TOOL_DEFINITIONS } from '../../core/tool-server.js';
import { startOrcaToolServer } from '../../plugins/orca/bin/server.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';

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

const SAME_COMPUTER = /\b(?:same|one)\s+(?:computer|machine)\b/i;
const SAME_APP = /\b(?:same|one)\s+(?:app|harness)\b|\b(?:another|other)\s+(?:Orca|Codex|Copilot|Antigravity|Claude\s+Code)\s+(?:bot|chat|agent)s?\b/i;
const NOT_BY_HEYFLEET = /\b(?:not|never|n't|without|instead\s+of|rather\s+than)\b[^.;]{0,60}\bheyfleet\b|\bheyfleet\b[^.;]{0,40}\b(?:not|never|n't)\b/i;

// What a ban on Heyfleet names besides the same computer (2026-12-24). Only Orca's
// skill may name one thing more, a computer that is paired in Orca, because Orca
// mail goes there too. Any other place, app or "or" makes the ban wider.
const OWN_LABEL = { 'claude-code': 'Claude Code', codex: 'Codex', orca: 'Orca', antigravity: 'Antigravity', copilot: 'Copilot' };
const PAIRED_IN_ORCA = /,?\s*\bor\s+(?:on\s+|to\s+)?(?:an?|one|another)(?:\s+(?:computer|machine))?(?:\s+(?:that|which)\s+is)?\s+paired\s+(?:in|with|through)\s+Orca\b/i;
const OTHER_PLACE = /\b(?:or|and|nor|also|plus)\b|\b(?:computer|machine|mac|network)s?\b|\b(?:any|every|else)where\b|\b(?:another|other|any|every|all|different)\s+(?:apps?|harness(?:es)?)\b/i;
function bansMore(harness, sentence) {
  let rest = sentence;
  for (const allowed of harness === 'orca' ? [PAIRED_IN_ORCA, SAME_COMPUTER] : [SAME_COMPUTER]) {
    const found = allowed.exec(rest); // each allowed part counts once only
    if (found) rest = rest.slice(0, found.index) + rest.slice(found.index + found[0].length);
  }
  const others = Object.values(OWN_LABEL).filter((label) => label !== OWN_LABEL[harness]);
  return OTHER_PLACE.test(rest) || others.some((label) => rest.includes(label));
}

const NOTICE_ASKED = /\bnotice\b[^.;]{0,20}\b(?:asks?|asked|says?|said|wants?|wanted)\b/i;
const LINKED_WORK = /\bissue\b[^.;]{0,20}\bpull\s+request\b/i;
const actItem = (body) =>
  blocks(body).find((b) => sentencesAndLines(b).some((s) => /\bact\b[^.;]*\bonly\b|\bonly\b[^.;]*\bact\b/i.test(s) && LINKED_WORK.test(s) && /\blink/i.test(s)));
// What an agent does when a notice wants something: the sentences that bring in the user.
const tellUserSentences = (body) =>
  sentencesAndLines(body).filter(
    (s) =>
      /\b(?:tell|ask)\b[^.;]*\buser\b/i.test(s) &&
      /\bnotice\b[^.;]*\b(?:asks?|wants?|needs?|seems?|looks?|requires?|requests?)\b/i.test(s),
  );

// Two paragraphs that every skill has, word for word (2026-12-23). They say when an
// agent uses Heyfleet, and what it may ask at the first request of its user. One word
// more or less can turn "may" into an order, so the whole text is compared.
const WHEN_TO_USE = 'Use Heyfleet when your user asks for it or has allowed it, in this chat or in the instructions of a project, or when a notice comes in. Otherwise leave it alone.';
const FIRST_REQUEST = 'The first time your user asks for Heyfleet or its setup, you may help them choose what is still open, in one go: '
  + 'should this chat get a name, so that others can write to it from now on? May you send notices by yourself, or only when asked? '
  + 'Does that hold for this chat, or for the whole project (then write it into the project\'s instructions)? '
  + 'What they chose stays; do not ask it again. When the request is clear, just do it.';

// What was left of the old procedure (2026-12-23): a question that the agent had to
// ask at the first use in a chat with no name, a branch for Yes and one for No, and a
// name made from the folder. FIRST_REQUEST is not part of it.
const oldProcedure = (body) =>
  blocks(body).filter((b) => b !== FIRST_REQUEST
    && /\bfirst\s+Heyfleet\s+use\b|\bask\s+(?:(?:your|the)\s+user\s+|them\s+)?once\b|\bask\s+what\s+name\b|\bask\s+(?:this|again)\b|\bshould\s+this\s+chat\b|^[-*]\s+\W*(?:Yes|No)\b\W*:|\bsuggest\w*\b[^.;]*\bfolder\b/i.test(b));

// A state that only takes time: the agent waits, and its user hears of it when it
// stays (2026-12-24). LASTS is what makes the difference.
const LASTS = /\b(?:if|when|once|after)\b[^.]*\b(?:stays?|still|remains?|lasts?|long(?:er)?|days?|hours?|(?:nothing|not|n't)\s+(?:changes?|happens?))\b/i;
const NEEDS_USER = /(?<!\b(?:not|never|neither|nothing|no|without)\b[^.;:,()]*)\b(?:needs?|ask|tell)\b[^.;]*\b(?:user|owner)\b/i;
const ONLY_ROTATION = /\bonly\s+(?:the\s+\w+\s+)?`pending rotation[^`]*`(?!\s*(?:,|and|or)\s*`same address)|`pending rotation[^`]*`\s+(?:is\s+the\s+only|alone|only)\b|\bonly\s+one\b/i;
// The parts that tell the agent to add a friend or a code, with no word that its user does it or asks for it.
const addsByItself = (text) =>
  sentencesAndLines(text).flatMap((s) => s.split(/[;:]\s*/)).filter(
    (c) =>
      /(?:^|[,(]\s*|\b(?:then|and|or|to|you|can|may|just)\s+)(?:re-?)?add\b[^.]*\b(?:codes?|friends?|them|it)\b/i.test(c) &&
      !/\b(?:user|owner)\b[^.]*\b(?:to|who|can|may|must|should)\s+(?:\w+\s+){0,4}(?:re-?)?add\b|\bonly\s+(?:when|if)\b[^.]*\b(?:user|owner)\b|\b(?:not|never|n't)\s+(?:\w+\s+){0,2}add\b/i.test(c),
  );

const SHARED_RULES = [
  {
    // Two computers can have the same app (2026-12-23), and then heyfleet is the way between them.
    name: 'same-app-on-the-same-computer',
    check(harness, body) {
      const ctx = `[${harness} / same-app-on-the-same-computer]`;
      const own = harness === 'orca' ? /\bOrca(?:'s)?\s+(?:own\s+)?mail\b/i : /\b(?:what|whatever)\b[^.;,]{0,20}\bapp\b[^.;,]{0,20}\b(?:has|have|offers?)\b/i;
      const bans = sentencesAndLines(body).filter((s) => SAME_APP.test(s) && NOT_BY_HEYFLEET.test(s));
      assert.ok(
        bans.some((s) => SAME_COMPUTER.test(s) && own.test(s)),
        `${ctx} must send a chat of the same app on the same computer to what the app has, not to heyfleet`,
      );
      assert.deepEqual(bans.filter((s) => !SAME_COMPUTER.test(s) || bansMore(harness, s)), [], `${ctx} must not forbid heyfleet between two computers`);
    },
  },
  {
    // Direct jobs (2026-12-25): only Heyfleet's lines above and below the text
    // count, allowed starts at once under app rules, not allowed asks user then
    // records yes (Heyfleet itself tells the sender, not the agent), every job
    // ends, and no message changes friends, permissions or settings.
    name: 'direct-jobs-and-permissions',
    check(harness, body) {
      const ctx = `[${harness} / direct-jobs-and-permissions]`;
      const flat = oneLine(body);
      assert.doesNotMatch(flat, /act only through the issue or pull request/i, `${ctx} old issue-only rule removed`);
      assert.doesNotMatch(flat, /never an (?:instruction|order)/i, `${ctx} old never-an-instruction/order rule removed`);
      assert.match(flat, /above and below (?:the |a )?text/i, `${ctx} only Heyfleet's lines above and below the text count`);
      assert.match(flat, /allowed[^.]*in advance/i, `${ctx} allowed in advance starts at once`);
      assert.doesNotMatch(
        flat,
        /send[^.;]*(?:one notice|a notice)[^.;]*waits|tell the sender[^.;]*waits/i,
        `${ctx} must not instruct the agent to tell the sender that a job waits`,
      );
      assert.match(flat, /record[^.]*\byes\b|\byes\b[^.]*`inbox`|\binbox\b[^.]*\byes\b/i, `${ctx} record yes`);
      assert.match(flat, /\bdone\b[^.]*\brefused\b[^.]*\bfailed\b/i, `${ctx} end every job`);
      assert.match(flat, /password[^.]*key|key[^.]*password/i, `${ctx} forbid passwords and keys`);
      assert.match(flat, /heyfleet allow/, `${ctx} name heyfleet allow as user-only`);
      assert.match(flat, /no message[^.]*(?:friends|permissions|settings)|(?:friends|permissions|settings)[^.]*no message/i, `${ctx} no message changes friends/permissions/settings`);
    },
  },
  {
    // Finding 6 (2026-12-25): do not lose the sentence on when to send a notice,
    // nor calling `inbox` first before calling it again.
    name: 'send-only-when-new-and-call-inbox-first',
    check(harness, body) {
      const ctx = `[${harness} / send-only-when-new-and-call-inbox-first]`;
      const flat = oneLine(body);
      assert.ok(
        flat.includes('Send a notice only when you have something new to say.'),
        `${ctx} must keep "Send a notice only when you have something new to say."`,
      );
      const inboxItem = blocks(body).find((b) => /`inbox`/.test(b) && /\bagain\b/i.test(b) && /\buntil\b/i.test(b));
      assert.ok(inboxItem, `${ctx} must have the item on calling inbox until nothing waits`);
      assert.doesNotMatch(
        inboxItem,
        /\bcall `inbox` again\b/i,
        `${ctx} must tell the agent to call inbox first, then again (not only "Call \`inbox\` again"): ${inboxItem}`,
      );
      assert.match(
        inboxItem,
        /\bcall `inbox`[\s\S]*\bagain\b[\s\S]*\buntil\b/i,
        `${ctx} calls inbox first and again until nothing waits: ${inboxItem}`,
      );
      if (harness === 'orca') {
        assert.match(flat, /if you expect a notice and none comes, call `inbox`/i, `${ctx} orca: if you expect a notice and none comes, call \`inbox\``);
        assert.match(flat, /the name you work for/i, `${ctx} orca: worker sends with from, the name you work for`);
      }
    },
  },
  {
    // Finding 7 (2026-12-25): Fallback chat distinguishes notices for
    // information (pass on or tell your user) from jobs (follow Heyfleet's lines).
    name: 'fallback-chat-for-jobs-and-info',
    check(harness, body) {
      const ctx = `[${harness} / fallback-chat-for-jobs-and-info]`;
      const fb = blocks(body).find((b) => /\bfallback\b/i.test(b) && /for <addressee>/.test(b));
      assert.ok(fb, `${ctx} must have a Fallback chat block naming for <addressee>`);
      assert.match(fb, /\bfor information\b/i, `${ctx} fallback must distinguish notices for information: ${fb}`);
      assert.match(fb, /\bjobs?\b/i, `${ctx} fallback must state what a job follows: ${fb}`);
      assert.match(fb, /Heyfleet(?:'s)? lines/i, `${ctx} fallback must say a job follows Heyfleet's lines: ${fb}`);
    },
  },
  {
    // Two marks need the user: a friend with new keys, and two friends with one
    // address, which the user ends by giving one computer another name (2026-12-24).
    name: 'states-of-a-friend',
    check(harness, body) {
      const ctx = `[${harness} / states-of-a-friend]`;
      const section = markdownSection(unwrapMarkdown(body), 2, /^Friends$/, ctx);
      const marks = [...section.matchAll(/`(added|waiting-for-card|pending rotation|same address as another friend)\b[^`]*`/g)];
      // The words on a state go from its name to the next state, or to the end of the item.
      // A state can be named twice, first in a list and then with its words.
      const words = (state) => {
        const found = marks.flatMap((m, i) => (m[1] === state ? [section.slice(m.index + m[0].length, marks[i + 1]?.index).split('\n')[0].trim()] : []));
        assert.ok(found.length > 0, `${ctx} must name \`${state}\` in the section Friends`);
        return found.join('\n');
      };
      const added = words('added');
      const waiting = words('waiting-for-card');
      const rotation = words('pending rotation');
      const sameAddress = words('same address as another friend');
      assert.match(added, /\b(?:answer|confirm|accept)\w*/i, `${ctx} added: their answer is not here yet: ${added}`);
      assert.match(waiting, /\bcard\b/i, `${ctx} waiting-for-card: their card is not here yet: ${waiting}`);
      const said = sentencesAndLines(section);
      // "Two marks need your user", or a part that ends in ":", leads in the other two.
      for (const s of [added, waiting].flatMap(sentencesAndLines).filter((s) => !/\btwo\b|:$/i.test(s))) {
        assert.ok(!NEEDS_USER.test(s) || LASTS.test(s), `${ctx} added and waiting-for-card need the user only when they stay: ${s}`);
      }
      assert.ok(said.some((s) => /(?<!\b(?:not|never|n't)\s+)\bwait\b/i.test(s)), `${ctx} added and waiting-for-card: the agent waits`);
      assert.ok(said.some((s) => LASTS.test(s) && NEEDS_USER.test(s)), `${ctx} and tells its user if it stays like that`);
      assert.match(rotation, /\bnew\s+keys?\b|\bkeys?\b[^.;]*\b(?:new|changed?)\b/i, `${ctx} pending rotation: that friend has new keys: ${rotation}`);
      assert.match(rotation, /\b(?:whole|full)\s+(?:new\s+|52-character\s+)*(?:friend\s+)?code\b/i, `${ctx} confirmed with the whole code: ${rotation}`);
      assert.match(rotation, /\bnew\s+(?:52-character\s+)?(?:friend\s+)?code\b/i, `${ctx} and with the new one: ${rotation}`);
      assert.ok(
        sentencesAndLines(sameAddress).some((s) => /\b(?:computer|machine|mac)s?\b/i.test(s) && /\b(?:another|other|different|new)\s+name\b|\brenam\w*/i.test(s)),
        `${ctx} same address: one of those computers must get another name: ${sameAddress}`,
      );
      const needs = said.filter((s) => NEEDS_USER.test(s) && !LASTS.test(s));
      for (const [mark, text] of [['pending rotation', rotation], ['same address as another friend', sameAddress]]) {
        assert.ok(
          needs.some((s) => s.includes(`\`${mark}`) || /\b(?:two|these)\b/i.test(s)) || sentencesAndLines(text).some((s) => needs.includes(s)),
          `${ctx} ${mark} needs the user`,
        );
      }
      assert.deepEqual(said.filter((s) => ONLY_ROTATION.test(s)), [], `${ctx} pending rotation is not the only one that needs the user`);
      assert.deepEqual(addsByItself(section), [], `${ctx} the agent does not add a code by itself`);
    },
  },
  {
    // Three of the five named only the last one, so an agent there had to guess
    // what the other two mean (2026-12-24). From 2026-12-25, Sending also names
    // "ended" and "not ended" as answers of `send` for `ends`.
    name: 'three-answers-of-send',
    check(harness, body) {
      const section = markdownSection(unwrapMarkdown(body), 2, /^Sending$/, harness);
      const item = blocks(section).find((b) => /`send`/.test(b) && ['published', 'not sent', 'outcome unknown'].every((answer) => new RegExp(`["“]${answer}["”]`).test(b)));
      assert.ok(item, `[${harness} / three-answers-of-send] one item on \`send\` names "published", "not sent" and "outcome unknown"`);
      assert.match(item, /["“]not sent["”][^.;"“]*\breason\b/i, `[${harness} / three-answers-of-send] "not sent" comes with the reason`);
      const endsItem = blocks(section).find(
        (b) => /`send`|`ends`/.test(b) && ['ended', 'not ended'].every((answer) => new RegExp(`["“]${answer}["”]`).test(b)),
      );
      assert.ok(
        endsItem,
        `[${harness} / three-answers-of-send] Sending must name "ended" and "not ended" as answers of \`send\` (for \`ends\`)`,
      );
    },
  },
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
      // 2026-12-25: example for fyi: true is news that needs no answer, not closing an answer/matter.
      assert.doesNotMatch(
        unwrapMarkdown(body),
        /\bclos(?:e|es|ing)\s+(?:an\s+answer|a\s+matter)\b/i,
        `[${harness} / when-to-set-fyi] must not use "closing an answer" or "closes a matter" as an example for fyi: true`,
      );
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
    // Only in the section on names: "once" also stands in the sentence on `retry`.
    name: 'facts-on-a-name',
    check(harness, body) {
      const section = markdownSection(unwrapMarkdown(body), 2, /^This chat's identity$/, harness);
      const has = (what, ...all) => assert.ok(sentencesAndLines(section).some((s) => all.every((re) => re.test(s))), `[${harness} / facts-on-a-name] ${what}`);
      has('what a name is for: a chat receives notices under it', /\bnotices?\b/i, /\breceiv\w*|\breach\w*|\bget(?:s|ting)?\b/i, /\bname\b/i);
      has('`whoami` with a name sets it', /`whoami`/, /\bname\b/i, /\b(?:call\w*|sets?|gives?|takes?|holds?)\b/i);
      if (harness === 'orca') {
        has('it is set once', /\bset\s+once\b/i);
        has('`home` stays with the Home Chat', /`home`\s+stays\b/, /\bHome\s+Chat\b/);
      } else {
        has('it is set once and cannot change', /\bset\s+once\b/i, /\bcannot\s+change\b/i);
      }
      has('a chat with no name gives `from` and a `reply_to` that a chat really holds', /`from`/, /`reply_to`/, /\bchat\s+really\s+holds\b/i);
    },
  },
  {
    // Else an agent makes up an address, or takes a name, to get on with its notice.
    name: 'reply-to-comes-from-the-user',
    check(harness, body) {
      const section = markdownSection(unwrapMarkdown(body), 2, /^Sending$/, harness);
      const sentence = 'From a chat with no name, give `from` and the `reply_to` that your user gives you.';
      assert.ok(sentencesAndLines(section).includes(sentence), `[${harness} / reply-to-comes-from-the-user] in the section Sending: ${sentence}`);
    },
  },
  {
    name: 'when-to-use-and-the-first-request',
    check(harness, body) {
      for (const text of [WHEN_TO_USE, FIRST_REQUEST]) {
        assert.equal(blocks(body).filter((b) => b === text).length, 1, `[${harness} / when-to-use-and-the-first-request] one paragraph, word for word: ${text}`);
      }
    },
  },
  {
    // It led an agent to ask for a name, and to take one, when nobody had asked for it.
    name: 'no-question-that-an-agent-must-ask',
    check(harness, body) {
      assert.deepEqual(oldProcedure(body), [], `[${harness} / no-question-that-an-agent-must-ask] this is still there`);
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

// Runs one shared rule on a made-up text.
const checkRule = (name, harness, body) => SHARED_RULES.find((rule) => rule.name === name).check(harness, body);

test('the rule on the same computer takes no wider ban', () => {
  const APP = (where) => `To reach another chat of the same app on ${where}, use what that app has, not Heyfleet.`;
  const ORCA = (where) => `To reach another Orca bot on ${where}, use Orca mail, not Heyfleet.`;
  const check = (harness, text) => () => checkRule('same-app-on-the-same-computer', harness, text);
  for (const [harness, text] of [
    ['codex', APP('the same computer')],
    ['orca', ORCA('the same computer')],
    ['orca', ORCA('the same computer, or on one that is paired in Orca')],
    ['orca', ORCA('the same machine or a computer paired in Orca')],
  ]) assert.doesNotThrow(check(harness, text), text);
  for (const [harness, text] of [
    ['codex', APP('the same computer, or on another computer')],
    ['codex', APP('the same computer or any other')],
    ['codex', APP('the same computer, or anywhere else')],
    ['codex', APP('the same computer, or on one that is paired in Orca')],
    ['codex', APP('the same computer').replace('the same app', 'the same app, or of another app,')],
    ['codex', APP('the same computer').replace('the same app', 'the same app (Codex, Claude Code)')],
    ['orca', ORCA('the same computer, or on another computer')],
    ['orca', ORCA('the same computer, on one that is paired in Orca, or on any other')],
    ['orca', ORCA('the same computer, or on one that is paired in Orca, or on another one')],
    ['orca', ORCA('the same computer, or on one that is not paired in Orca')],
    ['orca', `${ORCA('the same computer')} ${ORCA('another computer')}`],
  ]) assert.throws(check(harness, text), /must not forbid heyfleet between two computers/, text);
});

test('the rule on the states of a friend takes other good words and refuses each old or wrong part', () => {
  const WAIT = 'For both, wait; if it stays like that, tell your user.';
  const ROTATION = '`pending rotation`: that friend has new keys, and you confirm them only with the whole new friend code that your user gives you.';
  const SAME = '`same address as another friend`: one of those computers must get another name.';
  const good = '- `added`: waiting for the answer of the other side, which must add your code too. `waiting-for-card`: their card is not here yet. '
    + `${WAIT} Two marks need your user. ${ROTATION} ${SAME}`;
  const check = (text) => () => checkRule('states-of-a-friend', 'made-up', `## Friends\n\n${text}\n\n## Do not touch\n`);
  for (const text of [
    good,
    good.replace('user. `pending', 'user: `pending'),
    good.replace('Two marks need your user. ', 'These need your user: '),
    good.replace(WAIT, 'Wait. When one of them is still there after a day, tell your user, who can add the code again.'),
    good.replace('Two marks need your user. ', 'Only `pending rotation` and `same address as another friend` need your user. '),
    '- `added` (their answer is not here yet) and `waiting-for-card` (their card is not here yet): wait, and if it stays so for long, tell your user.\n'
      + '- Two marks need your user: `pending rotation` (new keys; confirm them only with the whole new friend code) and `same address as another friend` (one of the two machines needs a new name).',
  ]) assert.doesNotThrow(check(text), text);
  for (const [text, problem] of [
    [good.replace(SAME, ''), /must name `same address as another friend`/],
    [good.replace('one of those computers must get another name', 'two friends have it'), /must get another name/],
    [good.replace('Two marks need your user. ', ''), /needs the user/],
    [good.replace('Two marks need your user. ', 'Only `pending rotation` needs your user. '), /same address as another friend needs the user/],
    [good.replace(SAME, `${SAME} Only \`pending rotation\` needs your user.`), /not the only one/],
    [good.replace(WAIT, 'For both, wait.'), /tells its user if it stays/],
    [good.replace(WAIT, 'If it stays like that, tell your user.'), /the agent waits/],
    [good.replace(WAIT, `${WAIT} For both, ask your user.`), /only when they stay/],
    [good.replace(WAIT, 'For both, wait; if it stays like that, tell your user, and add the code again.'), /does not add a code by itself/],
    [good.replace(WAIT, `${WAIT} Then add their code again.`), /does not add a code by itself/],
    [good.replace('the whole new friend code', 'the new friend code'), /whole code/],
  ]) assert.throws(check(text), problem, text);
});

// A notice can ask for work or an answer, too (2026-12-23): an example in quotes shows one.
const REQUEST = /\bplease\b|\b(?:can|could|would|will)\s+you\b/i;
const examplesOf = (body, label) => [...markdownSection(unwrapMarkdown(body), 2, /^Sending$/, label).matchAll(/"([^"]+)"|“([^”]+)”/g)].map((m) => m[1] ?? m[2]);

for (const harness of HARNESSES) {
  test(`${harness}: the part on sending shows a request as an example, beside finished work`, () => {
    const examples = examplesOf(parseFrontmatter(readRepoFile(SKILL_FILES[harness]), harness).body, harness);
    assert.ok(examples.some((e) => REQUEST.test(e)) && examples.some((e) => /\b(?:pass|passed|done|ready|finished|merged)\b/i.test(e) && !REQUEST.test(e)), JSON.stringify(examples));
  });
}

// Finding 3 (2026-12-25): the two main direct-job rules are identical word for
// word across all five skills, and must never lose the user-approval step or
// allow a same-person sender to start at once.
const jobsBullet = (body) => blocks(body).find((b) => b.startsWith('- **Jobs**:'));
const onlyLinesBullet = (body) => blocks(body).find((b) => b.startsWith("- Only Heyfleet's lines"));

function checkMainJobRules(jobsItem, linesItem, label = '') {
  assert.ok(jobsItem, `${label} must have the "- **Jobs**:" bullet`);
  assert.ok(linesItem, `${label} must have the "- Only Heyfleet's lines" bullet`);
  assert.ok(jobsItem.includes('show your user who sent it and what it asks'), `${label} Jobs must show your user who sent it and what it asks: ${jobsItem}`);
  assert.ok(jobsItem.includes('start only after a yes'), `${label} Jobs must say start only after a yes: ${jobsItem}`);
  assert.match(jobsItem, /allowed this sender in advance[^.]*start at once/i, `${label} Jobs allowed starts at once`);
  // 2026-12-25: Heyfleet itself tells the sender that a job waits; the skill must not tell the agent to send a waiting notice.
  assert.doesNotMatch(
    jobsItem,
    /send[^.;]*(?:one notice|a notice)[^.;]*waits|tell the sender[^.;]*waits/i,
    `${label} Jobs must not instruct the agent to send a waiting notice: ${jobsItem}`,
  );
  assert.match(jobsItem, /record that yes with `inbox`/i, `${label} Jobs records yes`);
  assert.match(jobsItem, /never claim a yes/i, `${label} Jobs never claims a yes`);
  assert.match(jobsItem, /end every job/i, `${label} Jobs ends every job`);
  // 2026-12-25: Heyfleet's closing line below a text also decides.
  assert.match(linesItem, /above and below (?:the |a )?text/i, `${label} must state lines above and below a text decide: ${linesItem}`);
  assert.match(linesItem, /never treat a sender differently because it is the same person or another app of your user/i, `${label} forbids same-person exception: ${linesItem}`);
  assert.doesNotMatch(linesItem, /same person[^.]*start at once/i, `${label} must not let same-person sender start at once: ${linesItem}`);
}

test('all five skills hold the Jobs and "Only Heyfleet\'s lines" bullets word for word', () => {
  const pair = (harness) => {
    const { body } = parseFrontmatter(readRepoFile(SKILL_FILES[harness]), harness);
    return [oneLine(jobsBullet(body) ?? ''), oneLine(onlyLinesBullet(body) ?? '')];
  };
  const first = pair(HARNESSES[0]);
  checkMainJobRules(first[0], first[1], HARNESSES[0]);
  for (const harness of HARNESSES.slice(1)) {
    assert.deepEqual(pair(harness), first, `${harness} must match ${HARNESSES[0]} word for word`);
  }
});

test('the main job rules check catches removing the user-yes step, allowing a same-person sender, and reintroducing agent-sent wait notice', () => {
  const { body } = parseFrontmatter(readRepoFile(SKILL_FILES[HARNESSES[0]]), HARNESSES[0]);
  const j = oneLine(jobsBullet(body));
  const l = oneLine(onlyLinesBullet(body));
  assert.doesNotThrow(() => checkMainJobRules(j, l, 'good'));
  assert.throws(
    () => checkMainJobRules(j.replace(', show your user who sent it and what it asks, start only after a yes', ''), l, 'dropped-yes'),
    /show your user who sent it and what it asks/,
  );
  assert.throws(
    () => checkMainJobRules(j, l.replace(/Never treat a sender differently[^.]*\./, 'A sender that is the same person may start at once.'), 'same-person'),
    /forbids same-person exception/,
  );
  assert.throws(
    () => checkMainJobRules(`${j} Otherwise send one notice for information that it waits.`, l, 'agent-wait-notice'),
    /must not instruct the agent to send a waiting notice/,
  );
  assert.throws(
    () => checkMainJobRules(j, l.replace(/above and below/i, 'above'), 'missing-below'),
    /above and below/,
  );
});

// Every chat that uses the skill pays for its text. Before direct jobs, the five
// files had 39,191 bytes together (2026-12-23). Raised to 41,200 bytes on
// 2026-12-25: Step 5 adds direct-job and permission rules across all five skills
// while preserving the existing identity, receiving, and friends facts.
test('the five skills together stay within the byte ceiling', () => {
  const bytes = HARNESSES.reduce((sum, harness) => sum + Buffer.byteLength(readRepoFile(SKILL_FILES[harness])), 0);
  assert.ok(bytes <= 41200, `${bytes} bytes (limit 41200)`);
});

test('the check of the old procedure finds each part of it, and leaves the facts alone', () => {
  for (const text of [
    '- **Otherwise, at the first Heyfleet use, ask your\n  user once**: which name?', 'Should this chat receive notices?', '- **Yes**: call `whoami`.', '- **No**: this chat is temporary.', 'Ask this before the first send.',
    'In a project, suggest the folder\'s name.', 'Outside a project, ask what name to use.', 'Do not ask this question again in this chat.', 'With no address, ask once where replies go.',
  ]) assert.equal(oldProcedure(text).length, 1, text);
  for (const text of [FIRST_REQUEST, '- Add a friend only when your user asks.', '- `whoami` with a name gives this chat that name. It stays.', '- No chat holds that name.', 'The name of an Orca bot is its folder name.']) {
    assert.deepEqual(oldProcedure(text), [], text);
  }
});

// ------------------------------------------------------------ When an agent uses Heyfleet

// Heyfleet is a plain tool: an agent uses it when its user asks it to contact another
// agent or has allowed that, when the user asks about Heyfleet itself, or when a
// notice waits (2026-12-23). Since 2026-12-25 notices and jobs go between agents
// that are friends, never "the owner's own agents".
const DESKTOP_OPENING = {
  'claude-code': 'For Claude Code in the Claude desktop app only; this plugin is off in a claude terminal session and in an Orca chat, so ignore this skill there.',
  codex: 'For Codex in the Codex desktop app only; this plugin is normally off in a codex terminal session (codex or codex exec) and off in an Orca chat, so ignore this skill there.',
  antigravity: 'For the Antigravity desktop app only; this plugin is off in the agy command line and in an Orca chat, so ignore this skill there.',
  copilot: 'For the GitHub Copilot desktop app only; this plugin is off in the copilot command line and in an Orca chat, so ignore this skill there.',
};
const NEWS = (harness) => (harness === 'orca' ? 'Orca mail headed "[heyfleet notice" or "[heyfleet report" arrives' : 'you see "heyfleet: N unread for <name>"');
const OCCASIONS = (harness) => 'Use when your user asks you to contact another agent, or has allowed you to; '
  + `when your user asks about Heyfleet itself, such as its setup or a friend code; or when ${NEWS(harness)}.`;

const ON_REQUEST = /\b(?:user|owner)\b[^.;]*\b(?:asks?|asked|wants?|says?|told|tells?)\b|\ballow\w*|\bpermit\w*|\bpermission\b/i;
const OWN_OCCASION = /\b(?:when|whenever|if|once|after)\s+you\s+(?!see\b|get\b|receive\b|find\b|are\s+(?:asked|told|allowed)\b)|\b(?:by\s+yourself|on\s+your\s+own|your\s+own\s+(?:decision|initiative))\b/i;

// The sentences of a tool's description that tell an agent to call it, with no word of the user.
const pushes = (description) =>
  sentencesAndLines(description).filter((s) => !ON_REQUEST.test(s)
    && /\b(?:calls?|uses?)\s+(?:it|this|whoami|send|inbox|friends)\b|\b(?:at|on|from)\s+the\s+(?:start|beginning)\b|\bfirst\s+thing\b/i.test(s) || OWN_OCCASION.test(s));

const namesTheChat = (description) =>
  sentencesAndLines(description).some((s) => /\bname\b/i.test(s) && /\bchat\b/i.test(s) && /\b(?:gives?|given|sets?|takes?)\b/i.test(s))
  && /\bonce\b|\bstays?\b|\bkeeps?\b|\bcannot\s+change\b/i.test(description);

describe('an agent uses Heyfleet when its user asks for it or has allowed it', () => {
  for (const harness of HARNESSES) {
    test(`${harness}: the description of the skill says where it is on and what it is for, and names these occasions, word for word`, () => {
      const { description } = parseFrontmatter(readRepoFile(SKILL_FILES[harness]), harness).fields;
      const text = oneLine(description);
      const occasions = OCCASIONS(harness);
      assert.ok(text.endsWith(` ${occasions}`), `${harness}: must end with exact occasions:\n${text}`);
      const intro = text.slice(0, text.length - occasions.length).trim();
      if (DESKTOP_OPENING[harness]) {
        assert.ok(intro.startsWith(DESKTOP_OPENING[harness]), `${harness}: keeps desktop opening:\n${intro}`);
      }
      assert.match(intro, /agents that are friends/i, `${harness}: intro names agents that are friends:\n${intro}`);
      assert.doesNotMatch(intro, /owner's (?:own )?agents/i, `${harness}: no owner's agents:\n${intro}`);
      for (const label of ALL_HARNESS_LABELS) {
        assert.ok(intro.includes(label), `${harness}: intro names ${label}:\n${intro}`);
      }
      assert.deepEqual(pushes(intro), [], `${harness}: no hidden occasion in intro:\n${intro}`);
    });
  }

  test('the tools say what they do, in core and in Orca, and none tells an agent to call it', async (t) => {
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output);
    const server = await startOrcaToolServer({ home: scratch(t, 'used-when-asked-').dir, env: {}, orca: async () => ({ ok: false }), input, output });
    let listed;
    try {
      await client.initialize();
      listed = (await client.request('tools/list')).result.tools;
    } finally {
      client.end();
      await server.closed;
    }
    for (const [where, tools] of [['core', TOOL_DEFINITIONS], ['Orca', listed]]) {
      assert.deepEqual(tools.flatMap(({ name, description }) => pushes(description).map((s) => `${name}: ${s}`)), [], `${where}: this tells an agent to call it`);
      assert.ok(namesTheChat(tools.find(({ name }) => name === 'whoami').description), `${where}: whoami with a name gives this chat that name, set once`);
    }
  });

  test('the check of a tool takes other good words and refuses one that tells an agent to call it', () => {
    for (const text of ['With a name it gives this chat that name, set once.', 'Give a name to set the name of this chat; it cannot change later.', 'Shows your address. If name is given, this chat takes that name and keeps it.']) {
      assert.deepEqual([pushes(text), namesTheChat(text)], [[], true], text);
    }
    for (const text of ['A persistent chat calls it once with its name.', 'Call this at the start of a chat.', 'Use it when you want to receive notices.', 'Another persistent chat of the bot calls it once with a chat name.']) {
      assert.equal(pushes(text).length, 1, text);
    }
    assert.deepEqual(pushes('Remove a friend: call it only when your user asks.'), []);
    for (const text of ['Your address and friend code.', 'With a name it gives this chat that name.']) assert.ok(!namesTheChat(text), text);
  });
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

  // Until 2026-12-24 the cell said "after some minutes"; the app of Codex opens a
  // chat that it has not loaded much sooner, unless the chat was just in use.
  const codexIdleProblems = (idle) => [
    [!/\b(?:some|few|several)\s+minutes\b/i.test(idle), 'no vague time'],
    [/\babout\s+(?:30|thirty)\s+seconds\b/i.test(idle), 'about 30 seconds'],
    [/\b(?:not|n't)\s+(?:yet\s+)?loaded\b|\bunloaded\b/i.test(idle), 'when the app has not loaded the chat'],
    [/\b(?:5|five)\s+minutes\s+after\b[^.;]*\blast\b[^.;]*\bused?\b|\b(?:5|five)\s+minutes\s+after\b[^.;]*\blast\s+use\b/i.test(idle), 'or 5 minutes after the chat was last used'],
  ].filter(([ok]) => !ok).map(([, what]) => what);

  test('Codex, idle: about 30 seconds when the app has not loaded the chat, or 5 minutes after its last use', () => {
    for (const harness of HARNESSES) {
      const [idle] = tableRows(harness).Codex;
      assert.deepEqual(codexIdleProblems(idle), [], `${harness}: ${idle}`);
    }
  });

  test('the check of that cell finds each part that is missing', () => {
    const good = 'a turn starts; if the app has not loaded the chat, after about 30 seconds, or 5 minutes after the chat was last used';
    assert.deepEqual(codexIdleProblems(good), []);
    assert.deepEqual(codexIdleProblems(good.replace('about 30 seconds', 'some minutes')), ['no vague time', 'about 30 seconds']);
    assert.deepEqual(codexIdleProblems(good.replace('if the app has not loaded the chat, ', '')), ['when the app has not loaded the chat']);
    assert.deepEqual(codexIdleProblems(good.replace(/, or 5 .*/, '')), ['or 5 minutes after the chat was last used']);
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

    // An app that was closed wakes the chat once it is open again (2026-12-23):
    // only a wake that failed waits for the chat's next turn or session start.
    test(`${harness}: the app was closed: the notice comes by itself once Codex, Antigravity or GitHub Copilot is open again`, () => {
      const rows = tableRows(harness);
      for (const [app, later] of [['Codex', NEXT_TURN], ['Antigravity', NEXT_TURN], ['GitHub Copilot', NEXT_START]]) {
        const [, , closed] = rows[app];
        const clauses = closed.split(/[;.]\s*/);
        const waits = clauses.filter((c) => later.test(c));
        for (const c of waits) assert.match(c, /\bfail\w*|\b(?:could|can|did)\s*(?:not|n't)\b/i, `${app}: only a wake that failed waits: ${closed}`);
        const opened = clauses.filter((c) => !waits.includes(c)).join('; ');
        assert.match(opened, /\bturn\s+starts?\b|\bstarts?\s+a\s+turn\b|\bby\s+itself\b/i, `${app}: it comes by itself: ${closed}`);
        assert.match(opened, /\b(?:once|when|after|as\s+soon\s+as)\b[^;]*\bapp\b[^;,]*\b(?:open(?:ed|s)?|runs?|running)\b/i, `${app}: once the app is open: ${closed}`);
        if (app === 'GitHub Copilot') {
          assert.match(opened, /\bOrca\b[^;,]*\b(?:open|runs?|running)\b[^;,]*\bheyfleet\s+plugin\b/i, `needs Orca open with its heyfleet plugin: ${closed}`);
          assert.match(opened, /\b(?:else|otherwise|or)\b[^;]*\b(?:writes?|messages?)\b[^;]*\bany\b[^;]*\bCopilot\s+chat\b/i, `else a message in any Copilot chat: ${closed}`);
        }
      }
      const [, , claude] = rows['Claude Code'];
      assert.doesNotMatch(claude, /\bstarts?\b|\bopen\w*\b|\bby\s+itself\b/i, `Claude Code waits for the chat's next turn: ${claude}`);
      const [, , orca] = rows.Orca;
      assert.match(orca, /\bmail\b[^;]*\bonce\s+Orca\s+(?:runs|is\s+(?:open|running))\b/i, orca);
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

// The Orca manifest is the page of the plugin in Orca's directory. Since 2026-12-23
// it has a short text of its own there: Orca, and another app as an example.
test(`${MANIFEST_FILES.orca} description names Orca and another harness`, () => {
  const { description } = JSON.parse(readRepoFile(MANIFEST_FILES.orca));
  assert.equal(typeof description, 'string', 'description must be a string');
  const named = ALL_HARNESS_LABELS.filter((label) => description.includes(label));
  assert.ok(named.includes('Orca') && named.length >= 2, `it names ${JSON.stringify(named)}: ${JSON.stringify(description)}`);
});

describe('the other plugin manifest descriptions name all five harnesses including GitHub Copilot', () => {
  for (const harness of HARNESSES.filter((name) => name !== 'orca')) {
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

// What is missing in a paragraph on what a chat loads. In four apps a hook looks for
// notices; in Orca they come as mail (2026-12-23).
function loadsProblems(paragraph) {
  const p = oneLine(paragraph);
  const orca = sentencesAndLines(p).filter((s) => /\bOrca\b/.test(s));
  const noHook = /\b(?:no|not|without|never)\b|n't\b/i;
  return [
    [p.length <= 700, 'short'],
    [/\bskill\b/i.test(p) && /\bdescription\b/i.test(p), 'the short description of the skill'],
    [/\bfour\b[^.]*\btools\b/i.test(p) || ['whoami', 'send', 'inbox', 'friends'].every((tool) => p.includes(tool)), 'the four tools'],
    [/\bhook\b/i.test(p) && /\bunread\b/i.test(p) && /\b(?:this|your|the\s+same)\s+(?:computer|machine|Mac)\b/i.test(p), 'a hook that looks for unread notices on this computer'],
    [/\bnothing\b|\bsilent\b|\bquiet\b/i.test(p), 'it adds nothing when there are none'],
    [orca.some((s) => /\bmail\b/i.test(s)), 'in Orca a notice comes as mail'],
    [!orca.some((s) => /\bhook\b/i.test(s) && !noHook.test(s)) && !/\b(?:all|every|each)\b(?:\s+\w+)?\s+apps?\b[^.]*\bhook\b/i.test(p), 'no hook in Orca'],
  ].filter(([ok]) => !ok).map(([, what]) => what);
}

describe('READMEs', () => {
  test('README.md says in one short paragraph what a chat loads, and claims no hook for Orca', () => {
    const about = paragraphs(readRepoFile('README.md')).filter((p) => /\bhook\b/i.test(p) && /\bskill\b/i.test(p));
    assert.ok(about.length > 0, 'a paragraph that names the skill and the hook');
    assert.ok(about.some((p) => loadsProblems(p).length === 0), JSON.stringify(about.map((p) => [p, loadsProblems(p)]), null, 1));
  });

  test('the check of that paragraph refuses a hook for Orca and a part left out', () => {
    const HOOK = 'In Claude Code, Codex, Antigravity and GitHub Copilot a hook looks for unread notices on this computer and adds nothing when there are none.';
    const good = `A chat loads the short description of the skill and the four tools. ${HOOK} In Orca a notice comes as mail.`;
    assert.deepEqual(loadsProblems(good), []);
    for (const [text, problems] of [
      [good.replace('and GitHub Copilot a hook', 'GitHub Copilot and Orca a hook'), ['no hook in Orca']],
      [good.replace(/In Claude Code.* a hook/, 'In every app a hook'), ['no hook in Orca']],
      [good.replace(' In Orca a notice comes as mail.', ''), ['in Orca a notice comes as mail']],
      [good.replace(' and adds nothing when there are none', ''), ['it adds nothing when there are none']],
      [good.replace(' and the four tools', ''), ['the four tools']],
    ]) assert.deepEqual(loadsProblems(text), problems, text);
  });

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
