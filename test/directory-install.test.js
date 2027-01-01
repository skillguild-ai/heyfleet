// A plugin that a person added from the directory of an app comes without the
// heyfleet command, keys and topics (2026-12-23). The directory shows the README
// of the plugin, also to people who have not decided yet: so that page first says
// what Heyfleet is good for, then what is still to do, and only below that how to
// have the plugin once and how to update it. Held here is what the reader needs
// (place, order, commands, links), not the wording.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { repoRoot } from './core/helpers/procs.js';

const REPO_URL = 'https://github.com/skillguild-ai/heyfleet';
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const FENCE = /^([ \t]*)(`{3,})[^\n]*\n([\s\S]*?)^[ \t]*\2[ \t]*$/gm;

// The lines of all code blocks, a long line with its continuation joined.
const codeOf = (text) => [...text.matchAll(FENCE)].flatMap((m) => m[3].replace(/\\\n\s*/g, ' ').split('\n').map((line) => line.trim()).filter(Boolean));
const proseOf = (text) => text.replace(FENCE, '');
// Paragraphs and list items, each in one line.
const blocksOf = (text) => proseOf(text).split(/\n\s*\n|\n(?=\s*(?:[-*]|\d+\.)\s)/).map((block) => block.replace(/\s+/g, ' ').trim()).filter(Boolean);
const sentencesOf = (text) => blocksOf(text).flatMap((block) => block.split(/(?<=[.!?])\s+/));
const spansOf = (text) => [...proseOf(text).matchAll(/`([^`]+)`/g)].map((m) => m[1].replace(/\s+/g, ' '));
const linksOf = (text) => {
  const prose = proseOf(text);
  return [...prose.matchAll(/\]\(\s*<?([^)\s>]*)/g), ...prose.matchAll(/^ {0,3}\[[^\]]+\]:\s*(\S+)/gm), ...prose.matchAll(/\b(?:href|src)="([^"]*)"/g)].map((m) => m[1]);
};
const notWhole = (text) => linksOf(text).filter((target) => !/^https:\/\//.test(target));

const ONCE = 'Have the plugin only once';
const PAGES = {
  'claude-code': { uninstall: 'claude plugin uninstall heyfleet@heyfleet --scope user', list: 'claude plugin list', update: 'Update', next: 'Use', remove: 'Remove' },
  copilot: { uninstall: 'copilot plugin uninstall heyfleet@heyfleet', list: 'copilot plugin list', update: 'Refresh (after an update)', next: 'Use', remove: 'Uninstall' },
  orca: { uninstall: 'orca plugin uninstall local.heyfleet', list: 'orca plugin list', update: 'Update', next: 'Give the tools to your bots', remove: 'Remove' },
};

const pageOf = (harness) => `plugins/${harness}/README.md`;

// The part for these people, and its place among the ## parts (0 is what stands above them).
function directoryPart(harness) {
  const rel = pageOf(harness);
  const parts = read(rel).split(/^(?=## )/m);
  const at = parts.findIndex((part) => /^## If you added it from .+ directory\n/.test(part));
  assert.notEqual(at, -1, `${rel} has the heading "## If you added it from <...> directory"`);
  return { part: parts[at], at, rel };
}

// The part under the one heading with this title, down to the next heading of its
// level or above: { part, at, level, rel }, where at is its place in the page.
function partOf(harness, title) {
  const rel = pageOf(harness);
  const text = read(rel);
  const headings = [...text.replace(FENCE, (block) => block.replace(/[^\n]/g, ' ')).matchAll(/^(#{1,6}) +(.+?) *$/gm)];
  const found = headings.filter((m) => m[2] === title);
  assert.equal(found.length, 1, `${rel} has one heading "${title}"`);
  const [{ index: at, 1: { length: level } }] = found;
  const end = headings.find((m) => m.index > at && m[1].length <= level)?.index;
  return { part: text.slice(at, end), at, level, rel };
}

for (const [harness, { uninstall, list, update, next, remove }] of Object.entries(PAGES)) {
  test(`${harness} page: it starts with what Heyfleet is good for, in at most two sentences, and then says where the plugin works`, () => {
    const rel = pageOf(harness);
    const [top] = read(rel).split(/^(?=## )/m);
    const [title, first = '', ...rest] = top.split(/\n\s*\n/).map((block) => block.replace(/\s+/g, ' ').trim()).filter(Boolean);
    assert.match(title, /^# [^#]*$/, `${rel}: the title, and nothing between it and the first paragraph`);
    assert.match(first, /^[\p{L}*]/u, `${rel}: a paragraph of text comes first: ${first}`);
    assert.match(first, /\beach app\b[^.]*\bgood at\b/i, `${rel}: each app is good at something of its own: ${first}`);
    assert.match(first, /\bjobs?\b[^.]*\bfits?\b/i, `${rel}: a job goes to the app that fits: ${first}`);
    assert.ok(sentencesOf(first).length <= 2, `${rel}: no more than two sentences: ${first}`);
    assert.doesNotMatch(first, /\bmissing\b|\bnot set up\b/i, `${rel}: what is missing comes later: ${first}`);
    assert.ok(rest.some((block) => /\b(?:works?|runs?|needs?)\b/.test(block)), `${rel}: a paragraph after it says where the plugin works`);
  });

  test(`${harness} page: the part for a plugin from the directory is the first one`, () => {
    const { at, rel } = directoryPart(harness);
    assert.equal(at, 1, `${rel}: no other ## heading stands before it`);
    assert.match(read(rel), /^#{2,3} Install the plugin$/m, `${rel}: the part for the npm package is still there`);
  });

  // Since 2026-12-31 (ai-runs-heyfleet-commands), user-facing setup leads with
  // the AI agent prompt (docs/agent-setup.md) and no longer asks a human to
  // type a manual "Or do it yourself" terminal setup block.
  test(`${harness} page: that part leads with the AI agent prompt and has no manual terminal setup block`, () => {
    const { part, rel } = directoryPart(harness);
    assert.doesNotMatch(part, /\bOr do it yourself\b/i, `${rel}: no manual "Or do it yourself" block`);
    const forbidden = codeOf(part).filter((line) => /\b(?:npm\s+install|gcloud\b|heyfleet\s+setup\b)/i.test(line));
    assert.deepEqual(forbidden, [], `${rel}: no manual terminal setup commands in fenced code blocks`);
    assert.match(part, /docs\/agent-setup\.md/, `${rel}: points to docs/agent-setup.md`);
  });

  test(`${harness} page: that part has the sentence for an AI agent, as in the root README`, () => {
    const offer = read('README.md').split('\n').find((line) => line.startsWith('> Set up Heyfleet for me: read '));
    assert.ok(offer, 'the root README has the sentence');
    const { part, rel } = directoryPart(harness);
    assert.ok(part.split('\n').some((line) => line.trim() === offer), `${rel}: ${offer}`);
  });

  test(`${harness} page: that part leaves out "Install the plugin", and holds nothing on removing, versions or updates`, () => {
    const { part, rel } = directoryPart(harness);
    assert.ok(sentencesOf(part).some((s) => s.includes('Install the plugin') && /\b(?:leave out|skip|not need|do not)\b/i.test(s)), `${rel}: it says to leave out the part "Install the plugin"`);
    const removing = [...codeOf(part), ...spansOf(part)].filter((line) => /\bplugin (?:marketplace )?(?:uninstall|remove|rm)\b/.test(line));
    assert.deepEqual(removing, [], `${rel}: a command that removes a plugin belongs under "${ONCE}"`);
    assert.deepEqual(sentencesOf(part).filter((s) => /\bversions?\b|\bupdat/i.test(s)), [], `${rel}: this belongs under "${update}"`);
  });

  test(`${harness} page: the links of that part are whole addresses, because the directory shows it outside the repo`, () => {
    const { part, rel } = directoryPart(harness);
    assert.deepEqual(notWhole(part), [], `${rel}: links that work only inside the repo`);
    assert.ok(linksOf(part).some((target) => target.startsWith(`${REPO_URL}/`)), `${rel}: at least one link leads on into the repo`);
  });

  test(`${harness} page: "${ONCE}" stands between "Install the plugin" and "${next}"`, () => {
    const once = partOf(harness, ONCE);
    assert.equal(once.level, 3, `${once.rel}: ### ${ONCE}`);
    assert.ok(partOf(harness, 'Install the plugin').at < once.at, `${once.rel}: after "Install the plugin"`);
    for (const title of new Set([next, 'Use'])) assert.ok(once.at < partOf(harness, title).at, `${once.rel}: before "${title}"`);
  });

  test(`${harness} page: "${ONCE}" removes the copy of the npm package and does not install it`, () => {
    const { part, rel } = partOf(harness, ONCE);
    const code = codeOf(part);
    assert.ok([...code, ...spansOf(part)].includes(uninstall), `${rel}: the whole command: ${uninstall}`);
    assert.ok(sentencesOf(part).some((s) => /\bkeep\b[^.]*\bdirectory\b/i.test(s)), `${rel}: the text keeps the copy from the directory, as the command does`);
    const wrong = code.filter((line) => /\bplugin (?:uninstall|remove)\b/.test(line) && line !== uninstall);
    assert.deepEqual(wrong, [], `${rel}: no other command to copy that removes a plugin: it could hit the copy to keep`);
    assert.deepEqual(code.filter((line) => /\bplugin (?:marketplace add|install)\b.*npm root/.test(line)), [], `${rel}: no command that installs the second copy`);
    assert.deepEqual(notWhole(part), [], `${rel}: links that work only inside the repo`);
  });

  test(`${harness} page: "${update}" covers a copy from the directory, wants the same version of plugin and command, and names the commands that show both`, () => {
    const { part, rel } = partOf(harness, update);
    assert.ok(blocksOf(part).some((block) => /\bdirectory\b/.test(block) && /\bupdat|\bnew versions?\b/i.test(block)), `${rel}: how a copy from the directory is updated`);
    assert.ok(sentencesOf(part).some((s) => /\bplugin\b/.test(s) && /\bcommand\b/.test(s) && /\bsame version\b/.test(s)), `${rel}: one sentence says that plugin and command should have the same version`);
    const commands = [...codeOf(part), ...spansOf(part)];
    for (const command of [list, 'npm ls -g @skillguild/heyfleet']) assert.ok(commands.includes(command), `${rel}: it shows a version: ${command}`);
  });

  // A trial with 0.3.0 on one side showed what the reader would not notice
  // (2026-12-23): nobody is told whether a notice was read.
  test(`${harness} page: "${update}" says to update the older one, and what goes wrong with 0.3.0 when the versions differ`, () => {
    const { part, rel } = partOf(harness, update);
    const sentences = sentencesOf(part);
    assert.ok(sentences.some((s) => /\bupdat/i.test(s) && /\bolder\b/i.test(s)), `${rel}: it says to update the older one`);
    assert.ok(sentences.some((s) => /\b0\.3\.0\b/.test(s) && /\b(?:nobody|no one|not|never)\b/i.test(s) && /\b(?:told|tells?|learns?|knows?|hears?)\b/.test(s) && /\bnotices?\b.*\bread\b/.test(s)),
      `${rel}: one sentence names 0.3.0 and says that nobody is told whether a notice was read`);
  });

  // Since the version with jobs (2026-12-27, step 12 of the change
  // hand-over-jobs-with-trust-per-friend; message-delivery "A job travels in
  // the message"), a chat hands a whole job over in the message itself, and a
  // link to an issue or a file is optional; a notice no longer only points to
  // the job.
  test(`${harness} page: above the first ## heading it says that a chat can hand a whole job over in the message, with a link optional`, () => {
    const rel = pageOf(harness);
    const intro = read(rel).split(/^(?=## )/m)[0];
    const blocks = blocksOf(intro);
    assert.ok(blocks.some((b) => /\bjobs?\b/i.test(b)
      && /\bhand(?:s|ing)?\b[^.]{0,30}\bover\b|\bsend(?:s|ing)?\b[^.]{0,20}\bjobs?\b|\bgive[sn]?\b[^.]{0,30}\bjobs?\b|\bpass(?:es)?\b[^.]{0,20}\bjobs?\b/i.test(b)),
    `${rel}: above the first ## heading it says that a chat can hand a job over`);
    assert.ok(sentencesOf(intro).some((s) => /\b(?:whole|entire|full|complete)\b[^.]{0,40}\b(?:job|work|task)\b/i.test(s)
      && /\b(?:message|notice)\b/i.test(s)),
    `${rel}: one sentence above the first ## heading says that the whole job can travel in the message`);
    // In the clause that names the link, so that a "can" earlier in the
    // sentence does not excuse "a link ... is required" (review of 2026-12-27).
    const clausesOf = (s) => s.split(/[;:—–]|,\s+(?=(?:and|but|so)\b)|\b(?=(?:but|while|whereas)\b)/).filter((c) => c.trim());
    const linkClauses = sentencesOf(intro).flatMap(clausesOf).filter((c) => /\blinks?\b/i.test(c));
    assert.ok(linkClauses.some((c) => /\b(?:optional|not needed|no need|needs? no|need not|does not need|do not need|without a link|may|can)\b/i.test(c)
      && /\b(?:issues?|files?|documents?|repositor(?:y|ies)|pull requests?|page)\b/i.test(c)),
    `${rel}: one clause above the first ## heading says that a link, for example to an issue or a file, is optional`);
    assert.deepEqual(linkClauses.filter((c) => /\b(?:required|requires?|mandatory|obligatory|compulsory|must|needed|needs? (?:a|one|the))\b/i.test(c)
      && !/\b(?:not|no|never|optional)\b|n't\b/i.test(c)), [],
    `${rel}: above the first ## heading, no clause says that a link is required`);
    assert.deepEqual(sentencesOf(intro).filter((s) => /\bnotices?\b[^.]{0,40}\bpoints?\b[^.]{0,30}\b(?:job|work)\b/i.test(s)), [],
      `${rel}: above the first ## heading, no notice that only points to the job`);
  });

  test(`${harness} page: that part leads to a second app and, beside it, to a second computer`, () => {
    const { part, rel } = directoryPart(harness);
    const both = ['## Add another app', '## A second machine'].map((heading) => {
      assert.ok(read('README.md').split('\n').includes(heading), `the root README has the heading "${heading}"`);
      return `${REPO_URL}/blob/main/README.md#${heading.slice(3).toLowerCase().replaceAll(' ', '-')}`;
    });
    assert.ok(blocksOf(part).some((block) => both.every((target) => linksOf(block).includes(target))), `${rel}: one paragraph links both: ${both.join(' ')}`);
  });

  test(`${harness} page: "${remove}" says that a copy from the directory has another name`, () => {
    const { part, rel } = partOf(harness, remove);
    assert.ok(sentencesOf(part).some((s) => /\bdirectory\b/.test(s) && /\bname\b/.test(s)), `${rel}: a sentence on the name of a copy from the directory`);
  });
}

// The other two find Node through the path that setup writes down.
test('claude-code page: that part says that the app must find Node under the plain name node', () => {
  const { part, rel } = directoryPart('claude-code');
  assert.ok(sentencesOf(part).some((s) => s.includes('`node`') && /\bapp\b/.test(s) && /\bfinds?\b/.test(s)), rel);
});

test('claude-code page: "Update" says that `claude plugin update` is not for heyfleet@synced', () => {
  const { part, rel } = partOf('claude-code', 'Update');
  assert.ok(sentencesOf(part).some((s) => s.includes('`claude plugin update') && s.includes('`heyfleet@synced`') && /\b(?:not|never|cannot)\b|n't\b/i.test(s)), rel);
});

// The directory brings the plugin only: without this step a bot has no tools.
test('orca page: that part leads to "Give the tools to your bots"', () => {
  const { part, rel } = directoryPart('orca');
  const { next } = PAGES.orca;
  assert.ok(sentencesOf(part).some((s) => s.includes(next) && !/\b(?:leave out|skip|not)\b/i.test(s)), `${rel}: a sentence that sends the reader to "${next}"`);
});

// Since 2026-12-31 (ai-runs-heyfleet-commands), the directory section has no
// manual command fence and leads with the agent setup prompt instead.
test('copilot page: that part says, above the agent setup prompt, that the plugin approves whoami, send and inbox by itself', () => {
  const { part, rel } = directoryPart('copilot');
  const promptAt = part.search(/^>\s*Set up Heyfleet for me:/m);
  assert.notEqual(promptAt, -1, `${rel}: has the "> Set up Heyfleet for me:" agent setup prompt`);
  const top = part.slice(0, promptAt);
  assert.ok(blocksOf(top).some((block) => ['whoami', 'send', 'inbox'].every((tool) => new RegExp(`\\b${tool}\\b`).test(block))
    && /\bapprov|\bwithout asking\b/i.test(block)), `${rel}: above the agent setup prompt`);
});

// ------------------------------------------------------------ the guide for an AI agent

const guide = blocksOf(read('docs/agent-setup.md'));

test('guide: it says how a plugin from a directory looks in the plugin lists of Orca, Claude Code and Copilot', () => {
  const about = guide.filter((block) => /\bdirectory\b/.test(block));
  assert.ok(about.some((block) => block.includes('`skillguild-ai.heyfleet`') && /\bOrca\b/.test(block)), 'Orca: skillguild-ai.heyfleet');
  assert.ok(about.some((block) => /\bClaude Code\b/.test(block) && /\bCopilot\b/.test(block) && /@/.test(block) && /\b(?:not|other than|another|different)\b/.test(block)),
    'Claude Code and Copilot: a name behind the @ that is not heyfleet');
});

test('guide: a plugin from a directory is kept, and the npm copy is not installed beside it', () => {
  const about = guide.filter((block) => /\bdirectory\b/.test(block));
  assert.ok(about.some((block) => /\b(?:keep|kept|stays?|leave)\b/i.test(block) && /\b(?:not|never|n't|no)\b[^.]*\b(?:install|add|beside|second)/i.test(block)),
    'one paragraph or list item says both');
});

test(`guide: when both copies are there, it points to the commands under "${ONCE}" of the app's page`, () => {
  assert.ok(guide.some((block) => /\bdirectory\b/.test(block) && /\bremov/i.test(block) && block.includes(`"${ONCE}"`)), `it names the part "${ONCE}"`);
  assert.deepEqual(guide.filter((block) => /\btop of the page\b/i.test(block)), [], 'the commands no longer stand at the top of the page');
});
