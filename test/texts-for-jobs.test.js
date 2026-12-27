// The public texts for jobs, the choice and the panel (step 12 of the change
// hand-over-jobs-with-trust-per-friend, 2026-12-27): what each text must say
// and must not say.
// Written from the requirement, not from the texts: tasks.md step 12 of the
// change; spec chat-views "The choice in the chat that got a job", "The panel
// of an app", "Where each app shows the choice and the panel" and "The buttons
// are a convenience, not a lock"; message-delivery "A job travels in the
// message", "Both sides keep a record", "The end of a job travels back" and
// "What it costs is small and said"; identity-and-friends "Each friend's jobs
// ask first or start at once", "The agent connects the apps on one computer"
// and "A name that moves is said on both sides"; secure-messages "Plain, short
// text only"; design.md of the change, decision 25, the cost section "What it
// costs", the table "Wire format v1 additions" and decisions 75 to 77; and the
// maintainer's rules for the public texts: no trust because a sender is the
// same person, no command for the user to type for jobs, friends, the choice
// or the panel (`/mcp reload` in GitHub Copilot is the one way out), the Google
// project is the user's own, and Orca is an example, never the rule.
//
// Each check goes by meaning: a few accepted wordings, case-insensitive, in
// one paragraph, list item or table row, so that a plain rewording passes and
// a missing point fails. The examples in comments are made up.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { repoRoot } from './core/helpers/procs.js';
import { CHOICE_SWITCH } from '../core/views.js';
import { PANEL_HARNESSES } from '../core/panel.js';
import { servedTools } from '../core/tool-server.js';

const APPS = ['claude-code', 'codex', 'copilot', 'antigravity', 'orca'];
const PLUGIN_PAGE = (app) => `plugins/${app}/README.md`;
const PUBLIC = ['README.md', 'PRIVACY.md', 'docs/agent-setup.md', ...APPS.map(PLUGIN_PAGE), 'docs/design.md', 'openspec/config.yaml'];

// '' when a file is missing: then each test fails for its own reason, and the
// test "every public text is there" names the file.
const read = (rel) => {
  try {
    return fs.readFileSync(path.join(repoRoot, rel), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
};
const TEXT = Object.fromEntries(PUBLIC.map((file) => [file, read(file)]));
// The design of the change, which records its decisions: in its open folder
// while the change is open, in its dated folder under the archive once it is
// archived (2026-12-27). When neither holds it, or the archive holds it twice,
// the path names what was looked for; `read` gives '' for it, so the tests on
// the design fail and name it.
const CHANGE = 'hand-over-jobs-with-trust-per-friend';
const CHANGE_DESIGN = (() => {
  const open = `openspec/changes/${CHANGE}/design.md`;
  if (fs.existsSync(path.join(repoRoot, open))) return open;
  const archive = 'openspec/changes/archive';
  let dated = [];
  try {
    dated = fs.readdirSync(path.join(repoRoot, archive))
      .filter((name) => new RegExp(`^\\d{4}-\\d{2}-\\d{2}-${CHANGE}$`).test(name))
      .map((name) => `${archive}/${name}/design.md`)
      .filter((file) => fs.existsSync(path.join(repoRoot, file)));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (dated.length === 1) return dated[0];
  return `${open} (not there, and ${dated.length} copies in ${archive}/<date>-${CHANGE}/)`;
})();

// ============================================================ reading a text

// The paragraphs, list items, table rows and lines of code of a text, each as
// one string: lines that wrap a paragraph or a list item are joined.
function blocksOf(text) {
  const blocks = [];
  let current = null;
  let fenced = false;
  const close = () => {
    if (current !== null && current.trim()) blocks.push(current.trim());
    current = null;
  };
  for (const line of text.split('\n')) {
    if (/^\s*(?:```|~~~)/.test(line)) { close(); fenced = !fenced; continue; }
    if (fenced) { close(); if (line.trim()) blocks.push(line.trim()); continue; }
    if (!line.trim()) { close(); continue; }
    if (/^\s*(?:#{1,6}\s|\||[-*+]\s|\d+[.)]\s|>)/.test(line)) { close(); current = line; continue; }
    current = current === null ? line : `${current} ${line.trim()}`;
  }
  close();
  return blocks;
}

// The sentences of a text: each block cut after . ! ? or a colon at the end.
const sentencesOf = (text) => blocksOf(text).flatMap((block) => block.split(/(?<=[.!?])\s+(?=[A-Z`"“'*(\[_])/));

// One part of a text, from a heading that matches `heading` to the next heading
// of the same level or higher; '' when there is none.
function sectionOf(text, heading) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => /^#{1,6}\s/.test(line) && heading.test(line));
  if (start < 0) return '';
  const level = lines[start].match(/^#+/)[0].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const m = lines[i].match(/^(#{1,6})\s/);
    if (m && m[1].length <= level) { end = i; break; }
  }
  return lines.slice(start, end).join('\n');
}

// The parts of a text, each from one heading to the next heading of any level.
const partsOf = (text) => text.split(/\n(?=#{1,6}\s)/);

const all = (text, patterns) => patterns.every((re) => re.test(text));

// The file says `what`: every pattern somewhere in it.
function says(file, text, what, ...patterns) {
  const missing = patterns.filter((re) => !re.test(text));
  assert.equal(missing.length, 0, `${file} does not say ${what} (nothing matches ${missing.join(', ')})`);
}

// The file says `what` in one paragraph, list item or table row.
function saysTogether(file, text, what, ...patterns) {
  assert.ok(blocksOf(text).some((block) => all(block, patterns)),
    `${file} does not say ${what}: no paragraph, list item or table row matches all of ${patterns.join(', ')}`);
}

// Where in `file` a rule is broken: the sentences that `bad` returns true for.
function noSentence(file, text, what, bad) {
  const found = sentencesOf(text).filter(bad);
  assert.equal(found.length, 0, `${file} ${what}:\n${found.map((s) => `  - ${s.slice(0, 300)}`).join('\n')}\n`);
}

// Words that turn a sentence round: "never", "does not", "until", "unless"...
const TURNED = /\b(?:not|never|no|nothing|none|nor|until|unless|without asking you|instead of|rather than)\b|n't\b/i;

// The clauses of a sentence, cut at ; : — – and before "but", "while" and
// "whereas", so that a point is checked where it stands and not because its
// words occur somewhere else in the sentence (review of 2026-12-27).
const unitsOf = (sentence) => sentence.split(/[;:—–]|\s-\s|\b(?=(?:but|while|whereas)\b)/).filter((u) => u.trim());

// A match of `re` that no "not", "never", "nor", "no longer" or "-n't" turns
// round, up to two words before it ("never starts without a question", "does
// not do the work"). The words of the match itself do not count.
const NEGATED_BEFORE = /(?:\b(?:not|never|nor|cannot)|n't|\bno longer)(?:\s+[\w'’-]+){0,2}\s*$/i;
function affirmed(text, re) {
  const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  return [...text.matchAll(global)].some((m) => !NEGATED_BEFORE.test(text.slice(Math.max(0, m.index - 40), m.index)));
}

// In one sentence, a match of `a` and a match of `b` with no match of `apart`
// between them, in either order: "from a friend that starts at once, the work
// is done" pairs the setting with what follows from it, also when the sentence
// goes on with the other setting.
function paired(sentence, a, b, apart) {
  const hits = (re) => [...sentence.matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))];
  return hits(a).some((x) => hits(b).some((y) => {
    const [from, to] = x.index < y.index ? [x.index + x[0].length, y.index] : [y.index + y[0].length, x.index];
    return !apart || !apart.test(sentence.slice(from, to));
  }));
}

// The file says `what` in one sentence: `pattern` there, affirmed in one of
// its clauses, and `others` anywhere in the same sentence.
function saysInClause(file, text, what, pattern, ...others) {
  assert.ok(sentencesOf(text).some((s) => all(s, others) && unitsOf(s).some((u) => affirmed(u, pattern))),
    `${file} does not say ${what}: no sentence has ${pattern} in a clause that does not turn it round, together with ${others.join(', ')}`);
}

// The sentences that a reader takes as the cost of about 0.33 US dollars.
const COST_033 = /(?:US\s?\$|\$|USD\s?)\s?0\.33\b|\b0\.33\s*(?:US )?(?:dollars?|USD)\b/i;
const AT_MOST = /\bat (?:the )?most\b|\bor less\b|\bno more than\b|\bup to\b|\bat worst\b/i;
const AT_LEAST = /\bat (?:the )?least\b|\bor more\b|\bmore than\b|\bminimum\b|\bat best\b|\bupwards of\b/i;

// ============================================================ the files

test('every public text is there', () => {
  for (const file of PUBLIC) assert.ok(TEXT[file].length > 0, `${file} is missing or empty`);
});

// ============================================================ README.md

describe('README.md', () => {
  const file = 'README.md';
  const text = TEXT[file];

  test('a job travels in the message: `job`, a link is optional, the whole job up to 7,500 bytes', () => {
    says(file, text, 'how to send a job (`job`)', /`job(?:: true)?`/);
    saysTogether(file, text, 'that a link is optional for a job',
      /\blinks?\b/i, /\b(?:optional|not needed|no need|need(?:s)? no|need not|do(?:es)? not need|without a link|may|can)\b/i, /\bjobs?\b/i);
    saysTogether(file, text, 'that the whole job fits in the text, up to 7,500 bytes',
      /\b(?:whole|entire|full|complete)\b[^.]{0,40}\b(?:job|work|task|text)\b/i, /7,?500 bytes/i);
  });

  test('each friend asks first or starts at once; every friend asks first, the own apps included; set in the panel or by telling the agent; one direction', () => {
    says(file, text, 'the two settings "ask me each time" and "start at once"', /ask me each time/i, /start at once/i);
    saysTogether(file, text, 'that every friend asks first until the user changes it',
      /\b(?:every|each|a new|new|all)\b[^.]{0,30}\bfriends?\b/i,
      /\b(?:asks?\b[^.]{0,20}\bfirst|ask me each time|waits? for (?:you|the user|your yes|your word))/i,
      /\b(?:until|unless|till|(?:you|the user) (?:can )?(?:change|switch|set))\b/i);
    saysTogether(file, text, 'that the user\'s own apps ask first too',
      /\bown apps?\b|\bsame (?:computer|machine)\b/i,
      /\b(?:included|including|too|also|as well|even|like any|as any|the same)\b/i,
      /\bask/i);
    saysTogether(file, text, 'that the setting is changed in the panel or by telling the agent',
      /\bpanel\b/i, /\b(?:tell(?:ing)?|ask(?:ing)?|say(?:ing)? (?:it )?to)\b[^.]{0,20}\bagent\b/i, /\b(?:start at once|ask me each time|setting|switch)\b/i);
    saysTogether(file, text, 'that the setting holds in one direction',
      /\b(?:one direction|one way|one-way|only one way|in (?:its|one) direction)\b|\b(?:says|decides|changes|sets) nothing (?:about|of|for) (?:what )?the (?:other|friend)/i);
  });

  test('says plainly what a yes in advance means: every job from any chat of that app starts with no question, and it can be changed back', () => {
    // "without a question" counts only in a clause that does not turn it
    // round: "every job ... never starts without a question" says that no
    // friend starts at once (review of 2026-12-27).
    saysInClause(file, text, 'that "start at once" makes every job from any chat of that app start without a question',
      /\bwithout (?:a question|asking|any question|being asked)|\bno question\b/i,
      /start at once/i, /\b(?:every|each|all|any) jobs?\b/i, /\bany chat\b|\bevery chat\b|\ball (?:the )?chats\b/i);
    noSentence(file, text, 'says that a job never starts without a question, as if no friend could start at once',
      (s) => /\bjobs?\b/i.test(s)
        && unitsOf(s).some((u) => /\b(?:never|not|no job)\b[^.;]{0,30}\bstart\w*\b[^.;]{0,20}\bwithout (?:a question|asking|any question|being asked|your yes|a yes)\b/i.test(u)
          && !/\bask(?:s)? (?:you |your user )?first\b|\bask me each time\b|\bunless\b|\buntil\b|\bif\b|\bwhen\b|\bwaits?\b/i.test(u)));
    saysTogether(file, text, 'that a yes in advance can be changed back at any time',
      /start at once/i, /\b(?:chang|switch|set|turn|put)\w*\b[^.]{0,20}\bback\b|\bundo\b|\bat any time\b|\bany time\b/i);
  });

  test('the choice: three buttons in the chat that got the job, words count the same, notices and questions get none', () => {
    says(file, text, 'the three buttons "Start", "Do not" and "From now on always start"',
      /["“*`]Start["”*`]/, /["“*`]Do not["”*`]/, /["“*`]From now on always start["”*`]/);
    saysTogether(file, text, 'that the choice stands in the chat that got the job',
      /\b(?:choice|buttons?)\b/i,
      /\bin the chat (?:that|which|where)\b[^.]{0,30}\b(?:got|gets|received|receives|came|arrived|holds)\b|\bin that chat\b|\bin the (?:receiving|same) chat\b|\bin the chat itself\b/i);
    saysTogether(file, text, 'that answering in words counts the same as a press',
      /\b(?:in words|say(?:ing)? (?:it|so|yes|no)|writ(?:e|ing) (?:it|so|yes|no)|answer(?:ing)? in the chat|tell(?:ing)? the agent)\b/i,
      /\b(?:counts? the same|the same as|does the same|same effect|works the same|just as well|as well as (?:a )?press|counts as (?:a )?press|same way)\b/i);
    saysTogether(file, text, 'that notices and questions get no buttons',
      /\b(?:notices?|questions?)\b/i,
      /\b(?:no (?:buttons|choice)|(?:get|show|have)s? (?:no|neither)\b|do(?:es)? not get (?:the )?(?:buttons|choice)|never get|only (?:a )?jobs? (?:gets?|shows?|has))/i);
  });

  test('the panel lists the mailboxes, each with the chat that holds it, and each app shows the panel in its own place', () => {
    saysTogether(file, text, 'that the panel lists the mailboxes of this app with the chat that holds each',
      /\bpanel\b/i, /\bmailbox(?:es)?\b/i, /\b(?:the chat (?:that|which) holds|held by|which chat holds|the chat holding|chat that has)\b/i);
    saysTogether(file, text, 'where Claude Code shows the panel: a button above the prompt and a pane at the right',
      /\bClaude Code\b/, /\bbutton\b[^.]{0,40}\babove the prompt\b|\babove the prompt\b/i, /\bpane\b[^.]{0,30}\bright\b|\bright(?:-hand)?(?: side)? pane\b/i);
    for (const app of ['Codex', 'GitHub Copilot']) {
      saysTogether(file, text, `where ${app} shows the panel: ask the agent, and it can be moved to the side`,
        new RegExp(String.raw`\b${app === 'Codex' ? 'Codex' : 'Copilot'}\b`), /\bpanel\b/i,
        /\b(?:ask|tell)(?:ing|s)?\b[^.]{0,20}\bagent\b/i, /\b(?:move|drag|put|pin)\w*\b[^.]{0,50}\bside\b/i);
    }
    saysTogether(file, text, 'where Orca shows the panel: its icon in the right sidebar',
      /\bOrca\b/, /\bright sidebar\b/i, /\bicon\b/i);
    saysTogether(file, text, 'where Antigravity shows the panel: the side pane',
      /\bAntigravity\b/, /\bside pane\b/i);
  });

  test('a name that moves to another chat is said in both chats', () => {
    saysTogether(file, text, 'that a name that moves is said in both chats',
      /\bnames?\b/i, /\bmov(?:e|es|ed|ing)\b|\btak(?:e|es|en)s? (?:it|the name|a name)\b/i,
      /\bboth (?:chats|sides)\b|\beach chat\b|\bthe (?:other|old) chat\b[^.]{0,60}\b(?:told|says?|hears?|learns?)\b|\bthe chat that (?:lost|loses|held)\b/i);
  });

  test('both sides keep a record, shown by asking the agent (`log`), kept after a friend is removed, deleted by nothing by itself', () => {
    says(file, text, 'the tool `log`', /`log`/);
    saysTogether(file, text, 'that both sides keep a record',
      /\brecord\b/i, /\bboth sides\b|\beach side\b|\bsender and (?:the )?receiver\b|\bon both (?:computers|apps|ends)\b/i);
    saysTogether(file, text, 'that the user sees the record by asking the agent',
      /\brecord\b|`log`/i, /\b(?:ask|tell)(?:ing|s)?\b[^.]{0,20}\bagent\b/i);
    saysTogether(file, text, 'that the record stays after a friend is removed',
      /\brecord\b/i, /\b(?:after|when|also when|even when|even after|once)\b[^.]{0,40}\bremov(?:e|ed|es|ing)\b/i);
    saysTogether(file, text, 'that nothing deletes the record by itself',
      /\brecord\b/i,
      /\bnothing\b[^.]{0,30}\bdelet(?:e|es)\b|\bdeleted by nothing\b|\bnever\b[^.]{0,20}\b(?:deleted|cleaned up|cleared|removed)\b|\bnot (?:deleted|cleaned up|cleared) (?:by itself|on its own|automatically)\b/i);
  });

  test('the buttons are a convenience, not a lock: an agent with a shell can get around them, Heyfleet does not try to stop it, the app\'s own questions stay', () => {
    saysTogether(file, text, 'that the buttons are a convenience and not a lock',
      /\bconvenience\b/i, /\bnot a lock\b|\bno lock\b|\bnot a (?:guard|safeguard|protection)\b/i);
    saysTogether(file, text, 'that an agent that may run commands as the user can get around the choice and the friend\'s setting',
      /\bagent\b/i, /\b(?:commands?|shell|terminal)\b/i, /\b(?:get|go|work|gets|goes|works) around\b|\bbypass\w*\b|\bcircumvent\w*\b|\bskip (?:them|it)\b/i,
      /\bsetting\b|\bstart at once\b/i);
    saysTogether(file, text, 'that Heyfleet does not try to stop that',
      /\b(?:does not|doesn't|will not|won't|makes no|no attempt|not try)\b[^.]{0,30}\b(?:try|attempt)?\w*\b[^.]{0,20}\b(?:stop|prevent|block)\w*\b/i);
    saysTogether(file, text, 'that what each app itself asks the user, such as before publishing or spending, stays',
      /\bpublish\w*\b|\bspend\w*\b/i, /\b(?:stays?|remains?|unchanged|still asks?|keeps? asking|as (?:it|they) (?:is|are|was|were)|is not changed|changes nothing)\b/i);
  });

  test('the cost: about 0.33 US dollars a month at most, no older figure, and each message wakes its chat once for one turn', () => {
    saysTogether(file, text, 'the cost of about 0.33 US dollars a month at most',
      COST_033, /\b(?:a month|per month|monthly|\/month)\b/i);
    // "at most" in the sentence of the figure, and no "at least" there
    // (review of 2026-12-27).
    saysInClause(file, text, 'that about 0.33 US dollars a month is the most it costs ("at most")', AT_MOST, COST_033);
    noSentence(file, text, 'gives about 0.33 US dollars as the least it costs, not the most',
      (s) => COST_033.test(s) && unitsOf(s).some((u) => affirmed(u, AT_LEAST)));
    noSentence(file, text, 'gives an older cost figure ("ten cents", "about 13 GB")',
      (s) => /\b(?:ten|10) cents\b|\b(?:about|up to|at most|at worst)\s+13(?:\.\d)?\s*GB\b/i.test(s));
    saysTogether(file, text, 'that each message wakes its chat once and costs one turn there',
      /\bwak(?:e|es|ing)\b[^.]{0,60}\bonce\b|\bonce\b[^.]{0,40}\bwak(?:e|es|ing)\b/i, /\bone turn\b/i);
  });

  test('the end of a job travels back: done, refused or failed', () => {
    saysTogether(file, text, 'that the end of a job travels back as done, refused or failed',
      /\bdone\b/i, /\brefused\b/i, /\bfailed\b/i, /\b(?:end|ends|ended|result|back|reports?)\b/i);
  });
});

// ============================================================ all public texts

// Same person: "your own apps", "the same person", "all your agents"...
const SAME_PERSON = /\b(?:same (?:person|owner|user|account|people)|one person'?s|(?:your|the owner'?s|the user'?s|their) own (?:apps?|agents?|chats?)|all (?:of )?(?:your|the owner'?s|the user'?s) (?:apps|agents|chats)|(?:are|is) (?:all )?(?:yours|the owner'?s|the user'?s|one person'?s)|belongs? to (?:you|the owner|the user|the same))\b/i;
// Trust: "start at once", "trusted", "without asking"...
const TRUSTS = /\b(?:trust(?:s|ed|ing)?|start(?:s|ed)? at once|start(?:s|ed)? (?:right away|immediately|by (?:it)?self|on (?:their|its) own)|(?:run|act|start)s? without (?:asking|a question|a yes|confirmation)|need(?:s)? no (?:yes|question|confirmation)|skip(?:s)? the (?:question|choice))\b/i;
// Words that turn a clause round ("not even your own apps start at once",
// "start at once only when you set it", "whether it is yours decides nothing").
// They count only in the clause that has the trust, so that "other friends ask
// first" after a semicolon does not excuse "your own apps start at once"
// (mutation check of 2026-12-27).
const TRUST_TURNED = /\b(?:not|never|no|nothing|none|nor|until|unless|only (?:when|if|after|once)|whoever|whether|regardless|decides nothing)\b|n't\b/i;
const REASON_START = /^\s*(?:so|therefore|thus|hence|which is why|that is why|and so)\b/i;
const CAUSE_START = /^\s*(?:because|since|as)\b/i;
const clausesOf = (sentence) => sentence.split(/[;:,—–()]|\s-\s|\b(?:but|while|whereas)\b/).filter((c) => c.trim());
// A sentence trusts a sender for being the same person when one clause trusts
// and is not turned round, and either names the same person itself ("Your own
// apps start at once"), or gives it as a reason with the clause before ("All
// agents are the owner's, so they trust each other"; "Since all agents are
// yours, jobs start at once").
function trustsSamePerson(sentence) {
  if (!SAME_PERSON.test(sentence)) return false;
  const clauses = clausesOf(sentence);
  const causeNamed = clauses.some((c) => CAUSE_START.test(c) && SAME_PERSON.test(c));
  return clauses.some((c) => TRUSTS.test(c) && !TRUST_TURNED.test(c)
    && (SAME_PERSON.test(c) || REASON_START.test(c) || causeNamed));
}

// A command that the user would type for jobs, friends, the choice or the
// panel. Only `setup`, `doctor`, `rotate` and `connect` exist (core/cli.js);
// these words name none of them and are never offered to type.
const NO_SUCH_COMMAND = /^(?:npx\s+(?:-y\s+)?(?:@skillguild\/)?)?heyfleet\s+(?:log|logs|allow|trust|jobs?|panel|choice|friends?|add|start|accept)\b/i;
const CONNECT = /(?:npx\s+(?:-y\s+)?(?:@skillguild\/)?)?heyfleet\s+connect\b/i;

// The code of a text: lines of fenced code, and spans in backticks.
function codeOf(text) {
  const lines = [];
  let fenced = false;
  for (const line of text.split('\n')) {
    if (/^\s*(?:```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) lines.push(line.trim().replace(/^\$\s+/, ''));
  }
  const prose = text.replace(/^\s*(?:```|~~~)[\s\S]*?^\s*(?:```|~~~)/gm, '');
  const spans = [...prose.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim());
  return { lines, spans };
}

// Decided from identity-and-friends "The agent connects the apps on one
// computer" and decision 25 of the change: `heyfleet connect` stays for
// whoever wants it, so a text may name it as a command that exists (a list of
// commands, what it does); no text tells the user to type it. So these count:
// a line of fenced code that is `heyfleet connect` in a text that the user
// reads, and a sentence in which someone (the user, the owner, "you") runs or
// types it, unless the sentence turns that round ("you never need to run").
// docs/agent-setup.md is read and carried out by the agent itself, so there
// its own steps may run the command; only a sentence that hands it to the user
// counts.
function userCommandHits(file, text) {
  const hits = [];
  const { lines, spans } = codeOf(text);
  for (const code of [...lines, ...spans]) if (NO_SUCH_COMMAND.test(code)) hits.push(`a command that does not exist: ${code}`);
  if (file !== 'docs/agent-setup.md') {
    for (const line of lines) if (/^(?:npx\s+(?:-y\s+)?(?:@skillguild\/)?)?heyfleet\s+connect\b/i.test(line)) hits.push(`a line of code to type: ${line}`);
  }
  const typeIt = file === 'docs/agent-setup.md'
    ? /\b(?:(?:ask|tell|let|have)s?\s+(?:the|your)\s+(?:user|owner)\s+(?:to\s+)?(?:run|type|enter)|(?:user|owner)\b[^.]{0,40}\b(?:runs?|types?|enters?|can run|should run|must run))\b/i
    : /\b(?:run|runs|running|ran|type|types|typing|enter|enters|execute|executes)\b/i;
  for (const sentence of sentencesOf(text)) {
    if (!CONNECT.test(sentence) || !typeIt.test(sentence)) continue;
    if (/\b(?:never|no need|not need|need not|instead of|rather than|nobody|no text|no one)\b|n't need/i.test(sentence)) continue;
    // A sentence that only says what the command does ("`heyfleet connect` makes...") names no step.
    const before = sentence.slice(0, sentence.search(CONNECT));
    if (file !== 'docs/agent-setup.md' && !typeIt.test(before) && !/\b(?:in a terminal|in the terminal|by hand)\b/i.test(sentence)) continue;
    hits.push(`tells the user to type \`heyfleet connect\`: ${sentence.slice(0, 300)}`);
  }
  // A slash command for jobs, friends, the choice or the panel in a chat.
  for (const code of spans) {
    if (/^\/heyfleet\b.*\b(?:panel|jobs?|choice|friends?|log|allow|start)\b/i.test(code)) hits.push(`a slash command: ${code}`);
  }
  return hits;
}

describe('all public texts', () => {
  for (const file of PUBLIC) {
    const text = TEXT[file];

    // What this looks for: a sentence that names the same person ("your own
    // apps", "all agents are the owner's", "the same person") and trust in one
    // breath ("start at once", "trusted", "without asking"), and does not turn
    // it round in the same clause ("not even your own apps start at once",
    // "whether it is yours decides nothing"). Made-up examples that count:
    // "Your own apps start at once." "Your own apps on the same computer start
    // at once; other friends ask first." "All agents are the owner's, so they
    // trust each other."
    test(`${file}: trusts no sender because it belongs to the same person`, () => {
      noSentence(file, text, 'trusts a sender because it belongs to the same person',
        trustsSamePerson);
    });

    test(`${file}: tells the user to type no command for jobs, friends, the choice or the panel`, () => {
      const hits = userCommandHits(file, text);
      assert.equal(hits.length, 0, `${file} names a command for the user to type:\n${hits.map((h) => `  - ${h}`).join('\n')}\n`);
    });

    // `/mcp reload` is the one command a user types, and only in GitHub
    // Copilot, as the way out when Copilot did not start Heyfleet in a chat.
    test(`${file}: names \`/mcp reload\` only as Copilot's way out when Copilot did not start Heyfleet`, () => {
      const notStarted = /\b(?:did not|didn't|does not|doesn't|has not|hasn't|not) (?:start|load|run|connect)\w*\b|\bnot (?:running|connected|started|loaded)\b|\bno Heyfleet tools\b|\b(?:lost|lose|loses|without) (?:its |the |Heyfleet'?s )?tools\b/i;
      // Looked at by part (from one heading to the next), so that a list of
      // notes under a part on Copilot's way out may name it.
      const bad = partsOf(text).filter((part) => /\/mcp reload/i.test(part)
        && !((file === PLUGIN_PAGE('copilot') || /\bCopilot\b/.test(part)) && notStarted.test(part)));
      assert.equal(bad.length, 0, `${file} names /mcp reload outside Copilot's way out, in the part:\n${bad.map((b) => `  - ${b.split('\n')[0].slice(0, 200)}`).join('\n')}\n`);
    });

    // What this looks for: `gcloud projects delete`, and a sentence that
    // deletes, removes or shuts down the (Google) project, or says that it is
    // deleted, unless the sentence turns it round ("Heyfleet never deletes your
    // project", "the project is yours: whether you keep it is up to you").
    test(`${file}: does not delete the user's Google project or tell the user to delete it`, () => {
      const { lines, spans } = codeOf(text);
      const code = [...lines, ...spans].filter((c) => /gcloud\s+projects\s+delete\b/i.test(c));
      assert.equal(code.length, 0, `${file} deletes the Google project: ${code.join(' | ')}`);
      noSentence(file, text, 'deletes the user\'s Google project or tells the user to delete it',
        (s) => (/\b(?:delet|remov|shut)\w*\b(?:\s+down)?\s+(?:the|your|this|that|their|its|a|my)?\s*(?:own\s+)?(?:Google(?: Cloud)?\s+|GCP\s+|Cloud\s+)?project\b(?!\s+(?:id|number|name)\b)/i.test(s)
          || /\bprojects?\b[^.]{0,30}\b(?:is|are|gets|get|will be|can be|should be|must be)\s+(?:deleted|removed|shut down)\b/i.test(s))
          && !/\b(?:not|never|no|nothing|nor|yours|your own|up to you|your (?:call|choice|decision)|belongs to you)\b|n't\b/i.test(s));
    });

    // What this looks for: Orca named as the rule for the main team ("Orca is
    // the main team", "requires Orca as its main team", "the main team must be
    // Orca"); an example ("for example with Orca as the main team") is fine.
    test(`${file}: names Orca as an example only, never as the rule that Orca is the main team`, () => {
      noSentence(file, text, 'makes Orca the rule for the main team',
        (s) => (/\bOrca\s+(?:is|must be|has to be|should be|needs to be|is always)\s+(?:always\s+)?(?:the|your)\s+main\s+(?:team|fleet)\b/i.test(s)
          || /\b(?:needs?|requires?|must have|only with)\s+Orca\s+as\b/i.test(s)
          || /\bmain\s+(?:team|fleet)\s+(?:is|must be|has to be|should be)\s+(?:always\s+)?Orca\b/i.test(s))
          && !/\b(?:for example|e\.g\.|such as|for instance|can be|may be|could be|need not|does not have to|doesn't have to|not)\b/i.test(s));
    });

    // The choice helps the user decide; no text calls it a lock or a
    // protection (chat-views "The buttons are a convenience, not a lock").
    test(`${file}: calls the choice or its buttons no lock and no protection`, () => {
      noSentence(file, text, 'calls the choice or its buttons a lock or a protection',
        (s) => /\b(?:choice|buttons?|setting of a friend|friend'?s setting)\b/i.test(s)
          && /\b(?:is|are|acts? as|works? as|serves? as|gives?|offers?)\s+(?:a\s+|an\s+)?(?:lock|protection|safeguard|security (?:boundary|control))\b|\bprotects? (?:you|the user)\b/i.test(s)
          && !TURNED.test(s));
    });
  }
});

// ============================================================ PRIVACY.md

describe('PRIVACY.md', () => {
  const file = 'PRIVACY.md';
  const text = TEXT[file];

  test('the record is kept until its folder is deleted, also after a friend is removed, never by itself, and says how to delete it', () => {
    saysTogether(file, text, 'that the record of messages and jobs is kept until its folder is deleted',
      /\brecord\b/i, /\b(?:jobs?|messages?)\b/i, /\buntil\b[^.]{0,80}\bdelet\w*\b/i);
    saysTogether(file, text, 'that the record stays after a friend is removed',
      /\brecord\b/i, /\b(?:after|when|also when|even when|even after|once)\b[^.]{0,40}\bremov(?:e|ed|es|ing)\b/i);
    saysTogether(file, text, 'that nothing deletes the record by itself',
      /\brecord\b/i,
      /\bnothing\b[^.]{0,30}\bdelet(?:e|es)\b|\bdeleted by nothing\b|\bnever\b[^.]{0,20}\b(?:deleted|cleaned up|cleared|removed)\b|\bnot (?:deleted|cleaned up|cleared) (?:by itself|on its own|automatically)\b/i);
    saysTogether(file, text, 'how to delete what is kept on the computer',
      /\bdelet\w*\b|\bremov\w*\b|\brm\s+-r/i, /\b(?:folder|directory|store|files?)\b|~\/\.heyfleet|\.heyfleet\b/i);
  });

  test('Orca\'s panel shows the title of an Orca chat from Orca\'s own list, kept nowhere and in no tool answer; the panel in Orca\'s right sidebar is named', () => {
    saysTogether(file, text, 'that Orca\'s panel shows the title of an Orca chat from Orca\'s own list, kept nowhere and in no tool answer',
      /\bOrca\b/, /\btitles?\b/i, /\bpanel\b/i,
      /\b(?:kept nowhere|keeps? (?:it )?nowhere|stores? (?:it )?nowhere|not (?:kept|stored|saved|written)|never (?:kept|stored|saved|written)|nowhere)\b/i,
      /\btool answers?\b|\banswers? of (?:a|any) tool\b|\bno (?:tool|answer)\b|\bin no answer\b/i);
    saysTogether(file, text, 'that the panel in Orca\'s right sidebar is a place that shows the panel',
      /\bpanel\b/i, /\bright sidebar\b/i);
  });

  test('GitHub Copilot keeps which chats run Heyfleet\'s tools, and Codex\'s background program keeps only the kind and time of a failed wake', () => {
    saysTogether(file, text, 'that GitHub Copilot keeps a small record of which chats run Heyfleet\'s tools',
      /\bCopilot\b/, /\bwhich\b[^.|]{0,30}\bchats?\b|\bchats? (?:that|which) (?:run|use|have)\b/i, /\btools?\b/i);
    saysTogether(file, text, 'that Codex\'s background program keeps, for the app\'s log, only the kind and time of a wake that failed',
      /\bCodex\b/, /\b(?:background|process|program)\b/i, /\b(?:kind|type|sort)\b/i, /\btimes?\b|\bwhen\b/i,
      /\bwak(?:e|es|ing)\b|\bstart (?:a|the) chat\b|\bopen (?:a|the) chat\b/i,
      /\b(?:fail\w*|did not work|didn't work|not work|could not|couldn't)\b/i);
  });
});

// ============================================================ docs/agent-setup.md

describe('docs/agent-setup.md', () => {
  const file = 'docs/agent-setup.md';
  const text = TEXT[file];

  test('the plan tells the user that the apps that become friends ask first for jobs until the user sets otherwise', () => {
    const plan = sectionOf(text, /\bplan\b/i);
    assert.ok(plan, `${file} has no part (heading) for the plan`);
    saysTogether(`${file} (its part on the plan)`, plan, 'that the apps that become friends ask first for jobs until the user sets otherwise',
      /\bjobs?\b/i,
      /\basks?\b[^.]{0,30}\bfirst\b|\bask me each time\b|\bwaits? for (?:you|your user|the user|a yes)\b|\bask (?:you|your user|the user) (?:each time|before)\b/i,
      /\b(?:until|unless|can (?:change|set|switch)|(?:sets?|changes?|switch(?:es)?) (?:it|that|this|them)|otherwise)\b/i);
  });

  test('no longer says that the skill leaves connecting the apps to the user', () => {
    noSentence(file, text, 'leaves connecting the apps to the user',
      (s) => /\bleav(?:e|es|ing)\b[^.]{0,40}\bto (?:the|your) (?:user|owner)\b/i.test(s) && /\bconnect\w*\b|\bcommand\b/i.test(s));
  });
});

// ============================================================ the plugin READMEs

// How each app opens its panel (chat-views "Where each app shows the choice
// and the panel").
const PANEL_WAY = {
  'claude-code': ['a button above the prompt and a pane at the right',
    [/\babove the prompt\b/i, /\bpane\b[^.]{0,30}\bright\b|\bright(?:-hand)?(?: side)? pane\b/i]],
  codex: ['asking the agent, and moving it to the side', [/\b(?:ask|tell)(?:ing|s)?\b[^.]{0,20}\bagent\b/i, /\b(?:move|drag|put|pin)\w*\b[^.]{0,50}\bside\b/i]],
  copilot: ['asking the agent, and moving it to the side', [/\b(?:ask|tell)(?:ing|s)?\b[^.]{0,20}\bagent\b/i, /\b(?:move|drag|put|pin)\w*\b[^.]{0,50}\bside\b/i]],
  orca: ['its icon in the right sidebar', [/\bright sidebar\b/i, /\bicon\b/i]],
  antigravity: ['the side pane', [/\bside pane\b/i]],
};

// The tools each plugin offers now (core/views.js CHOICE_SWITCH, core/panel.js
// PANEL_HARNESSES).
const toolsOf = (app) => [
  'whoami', 'send', 'inbox', 'friends', 'log',
  ...(CHOICE_SWITCH[app] === true ? ['show_choice'] : []),
  ...(PANEL_HARNESSES.includes(app) ? ['open_panel'] : []),
];

describe('the plugin READMEs', () => {
  for (const app of APPS) {
    const file = PLUGIN_PAGE(app);
    const text = TEXT[file];

    test(`${file}: a chat can hand over a job, and a job that waits is decided by the choice or in words`, () => {
      saysTogether(file, text, 'that a chat can hand over a job',
        /\bjobs?\b/i, /\bhand(?:s|ing)? (?:\w+ )?(?:over|on)\b|\bsend(?:s|ing)? (?:a |whole )?jobs?\b|`job`|\bgive[sn]? (?:a |another )?(?:chat |agent |app )?(?:a )?jobs?\b/i);
      saysTogether(file, text, 'how a job that waits is decided in this app: the choice, or in words',
        /\bjobs?\b/i, /\b(?:choice|buttons?)\b|["“*`]Start["”*`]/i, /\b(?:in words|say(?:ing)? (?:it|so|yes|no)|writ(?:e|ing) (?:it|so|yes|no)|answer(?:ing)? in the chat|tell(?:ing)? the agent)\b/i);
    });

    test(`${file}: says how to open the panel of this app (${PANEL_WAY[app][0]})`, () => {
      saysTogether(file, text, `how to open the panel: ${PANEL_WAY[app][0]}`, /\bpanel\b/i, ...PANEL_WAY[app][1]);
    });

    test(`${file}: the part for developers lists the tools that exist now, not "the four tools"`, () => {
      const dev = sectionOf(text, /^##\s+For developers\b/i);
      assert.ok(dev, `${file} has no part "For developers"`);
      const missing = toolsOf(app).filter((tool) => !new RegExp('`' + tool + '`').test(dev));
      assert.equal(missing.length, 0, `${file}, part "For developers", does not name the tools ${missing.join(', ')}`);
      noSentence(file, text, 'speaks of "the four tools"', (s) => /\b(?:four|4) tools\b/i.test(s));
    });
  }

  test('README.md speaks of no "four tools" either', () => {
    noSentence('README.md', TEXT['README.md'], 'speaks of "the four tools"', (s) => /\b(?:four|4) tools\b/i.test(s));
  });

  test('plugins/copilot/README.md: when Copilot did not start Heyfleet, the agent asks the user to type `/mcp reload`; a page with no server says to send any message and offers Try again; no new chat first', () => {
    const file = PLUGIN_PAGE('copilot');
    const text = TEXT[file];
    saysTogether(file, text, 'that when Copilot did not start Heyfleet in a chat, the agent is told and asks the user to type `/mcp reload` there',
      /\/mcp reload/, /\bagent\b/i,
      /\b(?:did not|didn't|does not|doesn't|has not|hasn't|not) (?:start|load|run)\w*\b|\bnot (?:running|connected|started|loaded)\b/i);
    saysTogether(file, text, 'that a page (the choice or the panel) whose call finds no Heyfleet server says to send any message in the chat and offers Try again',
      /\b(?:page|choice|panel)\b/i, /\bsend (?:any|a) message\b/i, /\btry again\b/i);
    noSentence(file, text, 'tells the user to open a new chat as the first way',
      (s) => /\b(?:open|start|begin)s?\s+a\s+new\s+chat\b/i.test(s)
        && !/\b(?:if|when|otherwise|still|fails?|last|only then|not help|doesn't help|does not help|never|not)\b/i.test(s));
  });

  test('plugins/codex/README.md: the mailroom runs in a small background program that lives as long as the app, so an unloaded chat still gets its notices', () => {
    const file = PLUGIN_PAGE('codex');
    const text = TEXT[file];
    saysTogether(file, text, 'that the mailroom runs in a background program that lives as long as the app',
      /\bbackground\b/i, /\b(?:program|process)\b/i, /\bas long as\b|\bwhile (?:the app|Codex|the ChatGPT app)\b|\blives?\b/i);
    saysTogether(file, text, 'that a chat that the app unloaded still gets its notices',
      /\bunload\w*\b/i, /\bnotices?\b|\bmessages?\b/i);
  });
});

// ============================================================ docs/design.md

describe('docs/design.md', () => {
  const file = 'docs/design.md';
  const text = TEXT[file];

  test('the wire format has kind 7 `end`, `wake` 2 for a job, the card\'s `takes` with `long` and `jobs`, and texts up to 7,500 bytes of UTF-8', () => {
    saysTogether(file, text, 'the kind 7 `end`', /\b7\b/, /`end`/, /\bkind\b/i);
    saysTogether(file, text, 'the Pub/Sub attribute `k` = `end`', /`k`/, /`end`|\bk\s*=\s*end\b/);
    saysTogether(file, text, 'the value 2 of `wake` for a job', /`?wake`?/, /\b2\b/, /\bjobs?\b/i);
    saysTogether(file, text, 'the card attribute `takes` with `long` and `jobs`', /`takes`/, /`long`|\blong\b/, /`jobs`|\bjobs\b/);
    saysTogether(file, text, 'a text limit of 7,500 bytes of UTF-8', /7,?500 bytes/i, /\bUTF-8\b/i);
    saysTogether(file, text, 'that 500 code points hold only for a friend whose card does not say `long`',
      /\b500\b[^.|]{0,20}\b(?:code points|characters)\b/i, /`long`|\blong\b/i);
  });

  test('the limit of 500 code points is no longer given as the limit of every text', () => {
    noSentence(file, text, 'gives 500 code points as the limit of every text',
      (s) => /\b500\b[^.]{0,20}\b(?:code points|characters)\b|\bcode points,? 500\b/i.test(s)
        && !/\b(?:long|older|old|version|0\.5|card|friend|before|until|was|were|dropped|history|takes)\b/i.test(s));
  });

  test('the cost comes to about 0.33 US dollars a month at most and shows how, with no "about ten cents" left as the result', () => {
    const cost = sectionOf(text, /^##\s+(?:What it )?costs?\b/i);
    assert.ok(cost, `${file} has no part on the cost`);
    says(`${file} (its part on the cost)`, cost, 'the result of about 0.33 US dollars a month at most', COST_033);
    saysInClause(`${file} (its part on the cost)`, cost, 'that about 0.33 US dollars a month is the most it costs ("at most")', AT_MOST, COST_033);
    noSentence(`${file} (its part on the cost)`, cost, 'gives about 0.33 US dollars as the least it costs, not the most',
      (s) => COST_033.test(s) && unitsOf(s).some((u) => affirmed(u, AT_LEAST)));
    says(`${file} (its part on the cost)`, cost, 'how the number is reached (about 18.9 GB a month, 10 GiB free, 40 US dollars a TiB)',
      /\b18\.9\s*GB\b/i, /\b10\s*GiB\b/i, /\b40\b[^.\n|]{0,20}\bTiB\b|\bTiB\b[^.\n|]{0,20}\b40\b/i);
    noSentence(file, text, 'still gives "about ten cents" as the cost', (s) => /\b(?:ten|10) cents\b/i.test(s));
  });

  test('the inbox example in "Guard against poisoning" shows the lines of today', () => {
    const guard = sectionOf(text, /\bGuard against poisoning\b/i);
    assert.ok(guard, `${file} has no part "Guard against poisoning"`);
    const where = `${file} (its part "Guard against poisoning")`;
    saysTogether(where, guard, 'a first line of a notice with `message <id>`', /\[heyfleet notice\b/i, /\bmessage\s+(?:<[^>]+>|[0-9a-f]{6,})/i);
    says(where, guard, 'the line that it is no job', /\bIt is no job\b/i);
    says(where, guard, 'the line that the text below is from the sender',
      /\bBelow is the text of the sender\b|\bNo line of (?:that|the|this) text is from Heyfleet\b|\btext below is (?:from|by) the sender\b/i);
    says(where, guard, 'the closing line `[heyfleet notice — end of the text of the sender.`',
      /\[heyfleet notice\s*[—–-]+\s*end of the text of the sender\./i);
  });
});

// ============================================================ openspec/config.yaml

describe('openspec/config.yaml', () => {
  const file = 'openspec/config.yaml';
  const text = TEXT[file];

  test('the context names jobs with each friend\'s setting (ask first or start at once), the choice and the panel', () => {
    const m = text.match(/^context:\s*\|?\s*\n((?:[ \t]+.*\n|\s*\n)*)/m);
    assert.ok(m, `${file} has no context`);
    const context = m[1];
    const where = `${file} (its context)`;
    says(where, context, 'jobs', /\bjobs?\b/i);
    says(where, context, 'each friend\'s setting: ask first or start at once',
      /\bfriends?\b/i, /\bask(?:s)?\b[^.\n]{0,20}\bfirst\b|\bask me each time\b|`ask`/i, /\bstart(?:s)? at once\b|`at-once`/i);
    says(where, context, 'the choice', /\bchoice\b/i);
    says(where, context, 'the panel', /\bpanel\b/i);
  });
});

// ============================================================ what each side learns (review of 2026-12-27)

// Written from the review of 2026-12-27 of the texts of step 12 and from what
// the specification and the code say: message-delivery "Notices and questions
// are no jobs" (the scenarios of work sent without `job`), "A job starts at
// once only when its sender is set to start at once" (the decision at the
// first reading), "A job travels in the message" (a job to an older version),
// "The sender is told once that a job waits", "The end of a job travels back"
// and "What it costs is small and said"; decisions 22, 29 and 49 of the
// change; core/tools.js (`queueWaitNotice`, `send`, `endIn`), core/notices.js
// (`firstStart`), core/log.js (a notice for information shows its delivery
// only), plugins/copilot/scripts/session-start.js, plugins/codex/scripts/
// untold.js and waker.js, and plugins/orca/bin/server.js (no title in a tool
// answer).

// A message that is no job: "without `job`", "a plain message", "no job".
const NO_JOB_MESSAGE = /\bwithout `?job`?|\bnot (?:sent |marked )?as a job\b|\b(?:plain|ordinary) message\b|\bmessage that is no job\b|\bis no job\b|\bno job\b/i;
const AT_ONCE = /\bstart(?:s|ed)? at once\b|`at-once`/i;
const ASK_FIRST = /\bask(?:s)? (?:you |your user |the user )?first\b|\bask me each time\b|`ask`/i;
// The agent does the work ("does the work", "carries it out"), and that it is not done.
const WORK_DONE = /\b(?:does|do|did|carries out|carry out|takes on|take on)\s+(?:the\s+|that\s+|this\s+|such\s+)?(?:work|task|it)\b|\b(?:the\s+)?work\s+is\s+done\b/i;
const NOT_DONE = /\b(?:is|are|gets?) not done\b|\bisn't done\b|\b(?:does|do|will) not do\b|\b(?:doesn't|don't|won't) do\b|\bnot carried out\b|\bundone\b|\bno work is done\b/i;
const USUAL_RULES = /\busual rules\b|\b(?:own|normal|ordinary) rules\b|\brules of (?:the|that|its|this) app\b/i;
const NO_CHOICE = /\bno (?:choice|buttons)\b|\bwithout (?:a |the |any )?(?:choice|buttons)\b/i;
const NO_START_RECORDED = /\bno start\b[^.;]{0,30}\brecord\w*|\brecord\w*\b[^.;]{0,30}\bno start\b|\bstart\b[^.;]{0,30}\bnot (?:recorded|kept)\b|\bnot recorded\b|\bnothing (?:is )?recorded\b|\brecords? nothing\b/i;
const RESEND_AS_JOB = /\b(?:ask|asks|asked|tell|tells|told)\b[^.]{0,60}\b(?:send|resend|sends)\w*\b[^.]{0,40}\b(?:as a job|with `job`)/i;
const REPLY_TO = /\breply[- ]to\b|`reply_to`|\baddress (?:for|of) (?:the )?answers?\b|\bwhere (?:the )?answers (?:go|should go)\b|\baddress that gets the answers?\b/i;
const OTHER_APP = /\b(?:another|other|a different) app\b|\bin any app\b|\bany of your apps\b/i;
const WAITS_FOR_ANSWER = /\bwaits? for (?:the |an |its )?answer\b|\bchat (?:that|which) (?:expects|awaits) (?:the |an |its )?answer\b/i;
const FYI = /\bfor information\b|`fyi`/i;

// In one sentence, a match of `a` and a match of `b` that is not turned round
// ("does not do the work"), with no match of `apart` between them.
function pairedAffirmed(sentence, a, b, apart) {
  const hits = (re) => [...sentence.matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))];
  const bs = hits(b).filter((y) => !NEGATED_BEFORE.test(sentence.slice(Math.max(0, y.index - 40), y.index)));
  return hits(a).some((x) => bs.some((y) => {
    const [from, to] = x.index < y.index ? [x.index + x[0].length, y.index] : [y.index + y[0].length, x.index];
    return !apart.test(sentence.slice(from, to));
  }));
}

// A text without its fenced code: an example of what the agent sees in a chat
// does not tell the reader what happens.
const proseOf = (text) => text.replace(/^\s*(?:```|~~~)[\s\S]*?^\s*(?:```|~~~)[^\n]*$/gm, '');

describe('README.md: what a yes in advance covers', () => {
  const file = 'README.md';
  const text = proseOf(TEXT[file]);

  test('work sent without `job` by a friend that starts at once is done under the usual rules of the app, with no choice and no start recorded', () => {
    const blocks = blocksOf(text).filter((b) => all(b, [NO_JOB_MESSAGE, USUAL_RULES, NO_CHOICE, NO_START_RECORDED]));
    assert.ok(blocks.some((b) => sentencesOf(b).some((s) => pairedAffirmed(s, AT_ONCE, WORK_DONE, ASK_FIRST))),
      `${file} does not say that a message sent without \`job\` that asks for work, from a friend that starts at once, is done by the agent under the usual rules of the app, with no choice and no start recorded: no paragraph has ${[NO_JOB_MESSAGE, USUAL_RULES, NO_CHOICE, NO_START_RECORDED].join(', ')} and a sentence that pairs ${AT_ONCE} with ${WORK_DONE}`);
  });

  test('work sent without `job` by a friend that asks first is not done, and the sender is asked to send it again as a job', () => {
    const blocks = blocksOf(text).filter((b) => all(b, [NO_JOB_MESSAGE, RESEND_AS_JOB]));
    assert.ok(blocks.some((b) => sentencesOf(b).some((s) => pairedAffirmed(s, ASK_FIRST, NOT_DONE, AT_ONCE))),
      `${file} does not say that a message sent without \`job\` that asks for work, from a friend that asks first, is not done and that its sender is asked to send it as a job: no paragraph has ${NO_JOB_MESSAGE}, ${RESEND_AS_JOB} and a sentence that pairs ${ASK_FIRST} with ${NOT_DONE}`);
  });

  test('a job is decided at its first reading: changing the setting later does not start a job that already waits', () => {
    saysTogether(file, text, 'that a job is decided when it is first read',
      /\bjobs?\b/i, /\bfirst (?:read|reading|time)\b|\bread (?:for the first time|first)\b|\bwhen (?:a|the|its) chat (?:first )?reads? it\b/i, /\bwait\w*\b/i);
    assert.ok(sentencesOf(text).some((s) => /\b(?:chang|switch|set|turn)\w*\b/i.test(s)
      && /\blater\b|\bafterwards\b|\bafter that\b|\bsince then\b|\bthen\b/i.test(s)
      && /\b(?:does not|doesn't|will not|won't|never|not)\b[^.;]{0,30}\bstart\w*\b/i.test(s)
      && /\bwait\w*\b/i.test(s)),
    `${file} does not say in one sentence that a change of the setting later does not start a job that already waits`);
  });

  test('a short job to a friend whose version takes no jobs goes as a plain message, with no choice and no end report', () => {
    saysTogether(file, text, 'that a job to a friend with an older version goes as a plain message, with no choice and no end',
      /\bjobs?\b/i,
      /\bolder version\b|\bversions? (?:that|which) takes? no jobs\b|\btakes? no jobs\b|\bbefore 0\.6\.0\b|\bolder than 0\.6\.0\b/i,
      /\bplain message\b|\bas a (?:plain |normal |ordinary )?message\b|\bmessage that expects\b/i,
      NO_CHOICE,
      /\bno end\b|\b(?:not|never) reports?\b[^.;]{0,20}\bend\b|\breports? no end\b|\bwithout (?:an |its |a )?end\b|\bno report of (?:its|the) end\b/i);
  });
});

describe('README.md: who learns what', () => {
  const file = 'README.md';
  const text = proseOf(TEXT[file]);

  test('the notice that a job waits goes to the job\'s reply-to address, which can be in another app', () => {
    saysTogether(file, text, 'that the notice that a job waits goes to the job\'s reply-to address, which can be in another app',
      /\bwait\w*\b/i, REPLY_TO, OTHER_APP);
  });

  test('the end goes back to the app that sent the job and reaches the chat that waits for the answer; with a sender that is no friend any more, only the record has it', () => {
    saysTogether(file, text, 'that the end goes back to the app that sent the job and reaches the chat that waits for the answer',
      /\bend\b/i, /\b(?:app|identity) that sent (?:the|it|this|a) job\b|\bsending app\b|\b(?:its|the|their) sender\b|\bback\b/i, WAITS_FOR_ANSWER);
    saysTogether(file, text, 'that when the sender is no longer a friend only the own record has the end',
      /\bend\b/i, /\bno longer (?:a )?friends?\b|\bremov\w*\b|\bnot (?:a )?friends? any more\b/i,
      /\bonly\b[^.;]{0,40}\brecord\b|\brecord\b[^.;]{0,40}\bonly\b/i);
    noSentence(file, text, 'says that the chat that sent the job reads the end, whichever chat waits for the answer',
      (s) => /\bchat (?:that|which) sent (?:the|a|this) job\b/i.test(s) && /\bend\b/i.test(s)
        && /\b(?:is woken|wakes|gets|reads|is told)\b/i.test(s) && !WAITS_FOR_ANSWER.test(s) && !REPLY_TO.test(s));
  });

  test('for a notice for information the sender learns only whether it was delivered, not whether it was read', () => {
    saysTogether(file, text, 'that for a notice for information the sender learns whether it was delivered and not whether it was read',
      FYI, /\bdeliver\w*\b|\bpublished\b|\bwent out\b|\bwas sent\b|\barrived\b/i,
      /\bnot?\b[^.;]{0,40}\b(?:whether|if|that)\b[^.;]{0,30}\bread\b|\b(?:never|not|nobody|no one)\b[^.;]{0,20}\b(?:told|learns?|knows?|hears?)\b[^.;]{0,40}\bread\b/i);
  });

  test('Orca\'s chat titles stand only in Orca\'s panel: the agent is not said to show everything the panel shows', () => {
    noSentence(file, text, 'says that the agent shows everything the panel shows, although Orca\'s titles stand only in its panel',
      (s) => /\bagent\b/i.test(s) && /\bshow/i.test(s)
        && /\b(?:the same things|everything|all (?:of )?(?:it|that|this|what the panel shows))\b/i.test(s)
        && !/\bexcept\b|\bbut\b|\bapart from\b|\bnot\b|\btitles?\b|\bother than\b/i.test(s));
    assert.ok(sentencesOf(text).some((s) => /\bOrca\b/.test(s) && /\btitles?\b/i.test(s)
      && /\bonly\b[^.;]{0,40}\bpanel\b|\bpanel\b[^.;]{0,40}\bonly\b|\bagent\b[^.;]{0,40}\b(?:not|never|no)\b|\b(?:not|never|no)\b[^.;]{0,40}\bagent\b|\bno tool answer\b/i.test(s)),
    `${file} does not say in one sentence that Orca's chat title stands only in its panel, and the agent is not told it`);
  });
});

describe('README.md: the cost and its assumptions, and GitHub Copilot', () => {
  const file = 'README.md';
  const text = proseOf(TEXT[file]);

  test('the cost of about 0.33 US dollars names its assumption that the results of jobs are short', () => {
    saysTogether(file, text, 'beside the cost of about 0.33 US dollars, that it assumes short results of jobs',
      COST_033, /\bshort\b[^.;]{0,30}\bresults?\b|\bresults?\b[^.;]{0,30}\bshort\b/i);
    noSentence(file, text, 'calls the estimate the worst case without naming that results are short',
      (s) => /\bworst case\b/i.test(s) && !blocksOf(text).some((b) => b.includes(s) && /\bshort\b[^.;]{0,30}\bresults?\b|\bresults?\b[^.;]{0,30}\bshort\b/i.test(b)));
  });

  test('the hook that adds nothing with no notice or no name is not absolute for GitHub Copilot: on resume it can add the line that Heyfleet\'s tools did not start', () => {
    const blocks = blocksOf(text).filter((b) => /\bhook\b/i.test(b) && /\badds? nothing\b|\bnothing is added\b|\bsays nothing\b|\bstays? silent\b/i.test(b));
    assert.ok(blocks.length > 0, `${file} no longer says when the hook adds nothing; this test then has nothing to check and needs its author`);
    const bad = blocks.filter((b) => !(/\bCopilot\b/.test(b)
      && /\b(?:did not|didn't|does not|doesn't|not) start\w*\b[^.;]{0,60}\btools?\b|\btools?\b[^.;]{0,60}\b(?:did not|didn't|not) start\w*\b/i.test(b)
      && /\bresum\w*\b|\bopened again\b|\bbrought back\b|\bbrings? (?:a|the) chat back\b/i.test(b)));
    assert.deepEqual(bad.map((b) => b.slice(0, 200)), [],
      `${file}: where it says that the hook adds nothing, it must also say that in GitHub Copilot, in a chat that is opened again, the hook can add the line that Heyfleet's tools did not start`);
  });

  test('the part "When something is wrong" points to the Copilot guide for `/mcp reload`', () => {
    const wrong = sectionOf(text, /^##\s+When something is wrong\b/i);
    assert.ok(wrong, `${file} has no part "When something is wrong"`);
    assert.ok(blocksOf(wrong).some((b) => /\bCopilot\b/.test(b) && /plugins\/copilot\/README\.md/.test(b)
      && /\/mcp reload|\btools?\b/i.test(b)),
    `${file}, part "When something is wrong", has no line for GitHub Copilot that links plugins/copilot/README.md for \`/mcp reload\``);
  });
});

describe('PRIVACY.md: what is sent and what each side learns', () => {
  const file = 'PRIVACY.md';
  const text = TEXT[file];

  test('the notice that a job waits goes to the job\'s reply-to, can be in another app, names the job and the chat, and is not sent for an address of no friend or once the job started or ended', () => {
    saysTogether(file, text, 'what the notice that a job waits carries and where it goes',
      /\bwait\w*\b/i, REPLY_TO, OTHER_APP, /\bjob'?s? ID\b|\bID of the job\b/i,
      /\baddress of the chat\b|\bchat'?s address\b|\bthe chat (?:that|which) read\b/i);
    saysTogether(file, text, 'when the notice that a job waits is not sent: the address is no friend\'s, or the job started or ended before it went out',
      /\bwait\w*\b/i, /\bno friend\b|\bnot (?:a |your )?friend'?s?\b|\bbelongs to no friend\b|\bnot (?:one of )?your friends\b/i,
      /\bstart\w*\b[^.;]{0,30}\bor\b[^.;]{0,10}\bend\w*\b[^.;]{0,60}\bbefore\b|\bbefore\b[^.;]{0,40}\b(?:went|goes|was sent|is sent)\b/i);
  });

  test('for a notice for information the sender learns only whether it was delivered, not whether it was read', () => {
    saysTogether(file, text, 'that for a notice for information the sender learns whether it was delivered and not whether it was read',
      FYI, /\bdeliver\w*\b|\bpublished\b|\bwent out\b|\bwas sent\b|\barrived\b/i,
      /\bnot?\b[^.;]{0,40}\b(?:whether|if|that)\b[^.;]{0,30}\bread\b|\b(?:never|not|nobody|no one)\b[^.;]{0,20}\b(?:told|learns?|knows?|hears?)\b[^.;]{0,40}\bread\b/i);
  });

  test('the setting of each friend is kept on the receiving side, but the end of a job that started at once tells its sender so and since when', () => {
    saysTogether(file, text, 'that the end of a job that started at once tells its sender that, and since when the setting held',
      /\bend\b/i, AT_ONCE, /\bsince\b/i, /\bsender\b|\bthe other side\b|\bthe friend\b/i);
    noSentence(file, text, 'says that the setting of a friend is never sent, although the end of a job that started at once carries it',
      (s) => /\bsetting\b/i.test(s) && /\bnever (?:sent|leaves|goes)\b|\bis not sent\b|\bnot sent anywhere\b/i.test(s) && !/\bend\b/i.test(s));
  });

  test('Codex: a failed wake that the app was not told about is deleted by a later Codex run once 7 days old, and can stay while Codex is not run', () => {
    const rows = blocksOf(text).filter((b) => /\bCodex\b/.test(b) && /\bwak(?:e|es|ing)\b/i.test(b) && /\b(?:fail\w*|could not|couldn't)\b/i.test(b) && /\b7 days\b|\bseven days\b/i.test(b));
    assert.ok(rows.length > 0, `${file} does not say how long a failed wake of Codex is kept`);
    assert.ok(rows.some((b) => /\b(?:later|next)\b[^.|]{0,60}\b(?:run|start|chat|time|tool server)\b/i.test(b)
      && /\b(?:stay|stays|remain|remains|kept)\b/i.test(b)
      && /\b(?:while|if|when|as long as)\b[^.|]{0,30}\b(?:not|never|n't|no)\b[^.|]{0,20}\b(?:run|runs|open|opened|start|started|used)\b|\bnot (?:run|opened|started|used)\b/i.test(b)),
    `${file} does not say that a failed wake of Codex is deleted by a later Codex run once 7 days old, and stays while Codex is not run`);
    noSentence(file, rows.join('\n\n'), 'gives a fixed end for a failed wake of Codex ("at most 7 days")',
      (s) => /\bat most 7 days\b|\bno longer than 7 days\b|\b7 days at (?:the )?most\b|\bafter 7 days at the latest\b/i.test(s));
  });

  test('Codex: the time of each chat\'s last prompt or inbox call is named', () => {
    saysTogether(file, text, 'that the Codex plugin keeps, for each chat, the time of its last prompt or inbox call',
      /\bCodex\b/, /\blast\b/i, /\bprompt\b/i, /\binbox\b/i, /\bchats?\b/i, /\btimes?\b|\bwhen\b/i);
  });
});

describe('docs/design.md: the texts of the review of 2026-12-27', () => {
  const file = 'docs/design.md';
  const text = TEXT[file];

  test('the setting of each friend: both bullets say that the end of a job that started at once carries its time', () => {
    const bullets = blocksOf(text).filter((b) => /`friends\.jobs`/.test(b) && /`jobs_since`/.test(b));
    assert.ok(bullets.length >= 2, `${file} has fewer than two bullets on \`friends.jobs\` and \`jobs_since\` (the store and the friend states)`);
    const bad = bullets.filter((b) => !(/`end`|\bend\b/i.test(b) && /\bsen(?:d|ds|t)\b|\btells?\b|\bcarr(?:y|ies|ied)\b|\bgo(?:es)?\b|\bholds?\b|`start_?at`|`startAt`|\bstart time\b/i.test(b)));
    assert.deepEqual(bad.map((b) => b.slice(0, 120)), [], `${file}: a bullet on the setting of each friend does not say that the end of a job that started at once carries the time since which the setting held`);
    noSentence(file, bullets.join('\n\n'), 'says that `jobs_since` is never sent',
      (s) => /\bnever sent\b|\bis not sent\b|\bnever leaves\b/i.test(s) && !/`end`|\bend\b/i.test(s));
  });

  test('the cost names the assumption of short results and what a full-length result in every end would add', () => {
    const cost = sectionOf(text, /^##\s+(?:What it )?costs?\b/i);
    assert.ok(cost, `${file} has no part on the cost`);
    const where = `${file} (its part on the cost)`;
    saysTogether(where, cost, 'that the estimate assumes short results of jobs',
      /\bshort\b[^.;]{0,30}\bresults?\b|\bresults?\b[^.;]{0,30}\bshort\b/i);
    saysTogether(where, cost, 'what a full-length result in every end would add',
      /\bresults?\b/i, /\b(?:full|longest|full-length|7,?500[- ]byte|7\.5 KB)\b/i, /\badd\w*\b|\bmore\b|\bextra\b/i,
      /\d+(?:\.\d+)?\s*(?:GB|US dollars|US cents|cents)\b|\$\s?\d/i);
  });

  test('the stale-traffic paragraph does not justify itself by all agents being the owner\'s own', () => {
    const blocks = blocksOf(text).filter((b) => /\bclock\b/i.test(b) && /\bstale\b/i.test(b) && /\bremov\w*\b/i.test(b) && /\bskew\b|\bclocks?\b[^.]{0,30}\b(?:behind|ahead)\b/i.test(b));
    assert.ok(blocks.length > 0, `${file} no longer has the paragraph on clock skew and stale traffic`);
    const bad = blocks.filter((b) => sentencesOf(b).some((s) => /\baccept\w*\b|\bbecause\b|\bsince\b/i.test(s) && SAME_PERSON.test(s.replace(/\bowner'?s own (?:clock|side|store)\b/gi, ''))
      || /\bevery agent is the owner'?s\b|\ball agents are the owner'?s\b|\bone owner\b/i.test(s)));
    assert.deepEqual(bad.map((b) => b.slice(0, 160)), [], `${file}: the paragraph on clock skew accepts it because the agents belong to the owner`);
  });

  test('removing a friend keeps the rows of the notices sent to it, and marks them', () => {
    // A list after "drops" may go on with commas; it ends where another verb
    // ("keeps", "marks") begins.
    const SENT_ROWS = /\blist of (?:the )?notices (?:we|it|this side) sent\b|`sent`|\bnotices (?:we|this side) sent\b|\bsent (?:rows|notices)\b/i;
    noSentence(file, text, 'says that removing a friend drops or deletes the list of the notices sent to it (`sent`)',
      (s) => /\bremov\w*\b/i.test(s)
        && [...s.matchAll(/\b(?:drops?|dropped|deletes?|deleted|clears?)\b/gi)].some((m) => {
          const rest = s.slice(m.index);
          const at = rest.search(SENT_ROWS);
          return at >= 0 && !/[.;]|\b(?:keeps?|marks?|retains?|leaves?|cancels?)\b/i.test(rest.slice(m[0].length, at));
        }));
    assert.ok(blocksOf(text).some((b) => /\bRemov\w*\b/i.test(b) && /\bmark\w*\b/i.test(b)
      && sentencesOf(b).some((s) => unitsOf(s).some((u) => SENT_ROWS.test(u) && /\b(?:keeps?|retains?|stays?|stay|are kept|is kept|remain|remains)\b/i.test(u)))),
    `${file} does not say that removing a friend keeps the rows of the notices sent to it and marks them`);
  });

  test('the harness\'s chat ids are not said never to leave the machine', () => {
    noSentence(file, text, 'says that the harness\'s chat ids never leave the machine',
      (s) => unitsOf(s).some((u) => /\bchat ids?\b/i.test(u) && /\bnever leaves?\b[^;]*\bmachine\b|\bstays? on the machine\b|\bnever (?:go|goes) out\b/i.test(u)
        && !/\bexcept\b|\bbut\b|\bother than\b|\bapart from\b|\bonly\b|\bPub\/?Sub\b|\bGoogle\b|\bwire\b|\bnotices?\b/i.test(u)));
  });

  test('the parameters of `send` include `job`, `ends` and `outcome`', () => {
    const blocks = blocksOf(text).filter((b) => /`send` parameters\b|\bparameters of `send`/i.test(b));
    assert.ok(blocks.length > 0, `${file} has no paragraph on the parameters of \`send\``);
    for (const name of ['job', 'ends', 'outcome']) {
      assert.ok(blocks.some((b) => b.includes(`\`${name}\``)), `${file}: the paragraph on the parameters of \`send\` does not name \`${name}\``);
    }
  });

  test('the ids made from the outbox row include the end', () => {
    const blocks = blocksOf(text).filter((b) => /\bmessage ids?\b/i.test(b) && /\boutbox\b/i.test(b) && /\bhello\b/i.test(b) && /\baccept\b/i.test(b) && /`read`/.test(b) && /\bmade from\b|`messageIdFor`/i.test(b));
    assert.ok(blocks.length > 0, `${file} has no paragraph on the message ids made from the outbox row`);
    assert.ok(blocks.every((b) => sentencesOf(b).some((s) => /\bmade from\b|`messageIdFor`/i.test(s) && /`end`|\ban? end\b/i.test(s))),
      `${file}: the paragraph on the message ids made from the outbox row does not name the end in the sentence that lists them`);
  });

  test('the visible states of `friends` `list` include the setting for jobs and those who added you', () => {
    const blocks = blocksOf(text).filter((b) => /\bVisible states\b/i.test(b));
    assert.ok(blocks.length > 0, `${file} has no paragraph on the visible states of \`friends\` \`list\``);
    assert.ok(blocks.some((b) => /`jobs: (?:ask|at-once)`|\bjobs\b/i.test(b) && /\badded you\b/i.test(b)),
      `${file}: the paragraph on the visible states of \`friends\` \`list\` names neither the setting for jobs nor those who added you`);
  });
});

describe('the design of the change hand-over-jobs-with-trust-per-friend: the cost', () => {
  const file = CHANGE_DESIGN;
  const text = read(file);

  test('the part on the cost no longer says that the measured hold stays inside the free part', () => {
    const cost = sectionOf(text, /^##\s+What it costs\b/i);
    assert.ok(cost, `${file} has no part "What it costs"`);
    noSentence(`${file} (its part on the cost)`, cost, 'says that at the measured hold the whole stays inside the free part',
      (s) => /\b(?:stays?|remains?|is|fits?|comes?)\s+(?:\w+\s+)?(?:inside|within|in) the free (?:part|amount|tier)\b/i.test(s)
        && !/\bnot\b|n't\b|\bsaid\b|\bwas\b|\bwrong\w*\b/i.test(s));
  });

  test('the correction of the sum is recorded as a decision: what, why, drawbacks, what else was possible, the date and who decided', () => {
    // Each decision up to the next heading of level 2 or 3.
    const parts = text.split(/\n(?=#{2,3}\s)/).filter((p) => /^###\s+\d+\./.test(p));
    const found = parts.filter((p) => /\bfree part\b|\bcost\w*\b/i.test(p) && /\bmeasured\b|\b18\.5\s*s\b/i.test(p)
      && /\b11\.3\d?\s*GB\b|\b0\.6\s*GB\b|\b(?:2|two) (?:US )?cents\b|\bsum\b|\barithmetic\b/i.test(p));
    assert.ok(found.length > 0, `${file} has no decision on the corrected sum of the cost at the measured hold`);
    assert.ok(found.some((p) => /^###[^\n]*\((?:AI|maintainer), 2026-\d\d-\d\d/m.test(p) && /\bWhy\b/.test(p)
      && /\bDrawbacks?\b/.test(p) && /\bWhat else was possible\b/i.test(p)),
    `${file}: the decision on the corrected cost does not give who decided and the date in its heading, Why, Drawback and What else was possible`);
  });
});

describe('plugins/copilot/README.md and plugins/codex/README.md: the recovery cases and the untold rows', () => {
  test('plugins/copilot/README.md: a resumed chat without its tool server (the agent asks for `/mcp reload`) and a page whose call fails because Copilot unloaded the idle chat (send any message, then try again) are two cases', () => {
    const file = PLUGIN_PAGE('copilot');
    const text = TEXT[file];
    saysTogether(file, text, 'that in a chat that Copilot brought back (resumed) without Heyfleet\'s tool server the agent asks for `/mcp reload`',
      /\/mcp reload/, /\bagent\b/i, /\bresum\w*\b|\bbrings? (?:a |the )?chats? back\b|\bbrought back\b|\bopened again\b/i);
    assert.ok(sentencesOf(text).some((s) => /\bsend (?:any|a) message\b/i.test(s) && /\bunload\w*\b|\bidle\b/i.test(s)),
      `${file} does not say, in the sentence that says to send any message, that the page's call failed because Copilot unloaded the idle chat`);
    saysTogether(file, text, 'that after that message the user tries again from the page',
      /\bsend (?:any|a) message\b/i, /\bunload\w*\b|\bidle\b/i, /\btry again\b|\brefresh\b/i, /\b(?:page|choice|panel)\b/i);
  });

  test('plugins/codex/README.md: a row no tool server wrote is deleted by a later run once it is 7 days old, not on a fixed date', () => {
    const file = PLUGIN_PAGE('codex');
    const text = TEXT[file];
    const blocks = blocksOf(text).filter((b) => /`codex-untold:`/.test(b));
    assert.ok(blocks.length > 0, `${file} no longer names the \`codex-untold:\` rows`);
    // By clause: "the next tool server writes them and deletes them; a row
    // no tool server wrote is deleted after 7 days" still gives a fixed date.
    const LATER_RUN = /\b(?:later|next)\b[^.;]{0,60}\b(?:run|start|write|drain|tool server|process|chat)\b/i;
    noSentence(file, blocks.join('\n\n'), 'says that an untold row is deleted after 7 days, as on a fixed date',
      (s) => unitsOf(s).some((u) => /\bdeleted after 7 days\b|\bat most 7 days\b|\bafter 7 days at the latest\b/i.test(u)
        && !LATER_RUN.test(u) && !/\bonce\b[^.;]{0,20}\b7 days old\b|\bolder than 7 days\b/i.test(u)));
    assert.ok(blocks.some((b) => sentencesOf(b).some((s) => unitsOf(s).some((u) => /\b7 days\b/i.test(u) && LATER_RUN.test(u)))),
      `${file} does not say, in one clause, that an untold row is deleted by a later run once it is 7 days old`);
  });
});

describe('plugins/antigravity/README.md: the longest tool name', () => {
  test('the stated longest length of an eager tool name is that of the longest tool it lists, and of the tools the plugin serves', () => {
    const file = PLUGIN_PAGE('antigravity');
    const text = TEXT[file];
    const line = blocksOf(text).find((b) => /`mcp_heyfleet_heyfleet_<tool>`/.test(b));
    assert.ok(line, `${file} no longer names the eager names \`mcp_heyfleet_heyfleet_<tool>\``);
    const stated = line.match(/\bat most (\d+) characters\b/i);
    assert.ok(stated, `${file}: the line on the eager names gives no "at most N characters"`);
    const listed = [...line.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]).filter((name) => !/^mcp_|^heyfleet/.test(name));
    const served = servedTools('antigravity').map(({ name }) => name);
    const longest = (names) => Math.max(...names.map((name) => `mcp_heyfleet_heyfleet_${name}`.length));
    for (const name of served) assert.ok(listed.includes(name), `${file}: the line on the eager names does not list the tool \`${name}\``);
    assert.equal(Number(stated[1]), longest(listed), `${file}: "at most ${stated[1]} characters", but the longest name of the tools it lists has ${longest(listed)}`);
    assert.equal(Number(stated[1]), longest(served), `${file}: "at most ${stated[1]} characters", but the longest name of the tools the plugin serves has ${longest(served)}`);
  });
});
