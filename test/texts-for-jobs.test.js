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
    saysTogether(file, text, 'that "start at once" makes every job from any chat of that app start without a question',
      /start at once/i, /\b(?:every|each|all|any) jobs?\b/i, /\bany chat\b|\bevery chat\b|\ball (?:the )?chats\b/i,
      /\bwithout (?:a question|asking|any question|being asked)|\bno question\b/i);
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
      /(?:US\s?\$|\$|USD\s?)\s?0\.33\b|\b0\.33\s*(?:US )?(?:dollars?|USD)\b/i, /\b(?:a month|per month|monthly|\/month)\b/i);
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
    says(`${file} (its part on the cost)`, cost, 'the result of about 0.33 US dollars a month at most',
      /(?:US\s?\$|\$|USD\s?)\s?0\.33\b|\b0\.33\s*(?:US )?(?:dollars?|USD)\b/i);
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
