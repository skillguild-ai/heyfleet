// A plugin that a person added from the directory of an app comes without the
// heyfleet command, keys and topics (2026-12-23). The directory shows the README
// of the plugin, so that page starts with what is still to do. Held here is what
// the reader needs (place, order, commands, links), not the wording.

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
const sentencesOf = (text) => blocksOf(text).flatMap((block) => block.split(/(?<=[.!?:;])\s+/));

// The steps as the root README has them, so that the two pages cannot drift.
const rootCode = codeOf(read('README.md'));
const step = (start) => {
  const lines = [...new Set(rootCode.filter((line) => (typeof start === 'string' ? line.startsWith(start) : start.test(line))))];
  assert.equal(lines.length, 1, `the root README has one command like this: ${start}`);
  return lines[0];
};
const stepsFor = (harness) => [
  step('npm install -g '),
  step('gcloud auth login'),
  step('gcloud services enable pubsub.googleapis.com '),
  step('gcloud pubsub topics create messages '),
  step('gcloud pubsub topics create directory '),
  step(/^heyfleet setup --harness claude-code --project YOUR_PROJECT$/).replace('claude-code', harness),
];

const PAGES = {
  'claude-code': 'claude plugin uninstall heyfleet@heyfleet --scope user',
  copilot: 'copilot plugin uninstall heyfleet@heyfleet',
  orca: 'orca plugin uninstall local.heyfleet',
};

// The part for these people: { part, before } where before is what stands above it.
function directoryPart(harness) {
  const rel = `plugins/${harness}/README.md`;
  const parts = read(rel).split(/^(?=## )/m);
  const at = parts.findIndex((part) => /^## If you added it from .+ directory\n/.test(part));
  assert.notEqual(at, -1, `${rel} has the heading "## If you added it from <...> directory"`);
  return { part: parts[at], at, rel };
}

for (const [harness, uninstall] of Object.entries(PAGES)) {
  test(`${harness} page: the part for a plugin from the directory is the first one`, () => {
    const { at, rel } = directoryPart(harness);
    assert.equal(at, 1, `${rel}: no other ## heading stands before it`);
    assert.match(read(rel), /^#{2,3} Install the plugin$/m, `${rel}: the part for the npm package is still there`);
  });

  test(`${harness} page: that part has the steps of the root README, in the order that works`, () => {
    const { part, rel } = directoryPart(harness);
    const code = codeOf(part);
    let last = -1;
    for (const command of stepsFor(harness)) {
      const at = code.indexOf(command);
      assert.notEqual(at, -1, `${rel}: in a code block, word for word as in the root README: ${command}`);
      assert.ok(at > last, `${rel}: in its place in the order: ${command}`);
      last = at;
    }
    assert.match(stepsFor(harness)[4], /--message-retention-duration=31d/, 'cards are kept for 31 days');
    for (const line of code.filter((text) => text.startsWith('gcloud '))) assert.ok(rootCode.includes(line), `${rel}: the root README has this too: ${line}`);
  });

  test(`${harness} page: that part has the sentence for an AI agent, as in the root README`, () => {
    const offer = read('README.md').split('\n').find((line) => line.startsWith('> Set up Heyfleet for me: read '));
    assert.ok(offer, 'the root README has the sentence');
    const { part, rel } = directoryPart(harness);
    assert.ok(part.split('\n').some((line) => line.trim() === offer), `${rel}: ${offer}`);
  });

  test(`${harness} page: that part keeps the plugin once: it removes the copy of the npm package and does not install it`, () => {
    const { part, rel } = directoryPart(harness);
    const code = codeOf(part);
    const spans = [...proseOf(part).matchAll(/`([^`]+)`/g)].map((m) => m[1].replace(/\s+/g, ' '));
    assert.ok([...code, ...spans].includes(uninstall), `${rel}: the whole command: ${uninstall}`);
    const wrong = code.filter((line) => /\bplugin (?:uninstall|remove)\b/.test(line) && line !== uninstall);
    assert.deepEqual(wrong, [], `${rel}: no other command to copy that removes a plugin: it could hit the copy to keep`);
    assert.deepEqual(code.filter((line) => /\bplugin (?:marketplace add|install)\b.*npm root/.test(line)), [], `${rel}: no command that installs the second copy`);
  });

  test(`${harness} page: that part says how it is updated, that both versions should be the same, and what happens when they differ`, () => {
    const { part, rel } = directoryPart(harness);
    const sentences = sentencesOf(part);
    assert.ok(sentences.some((s) => /\bupdat/i.test(s)), `${rel}: how it is updated`);
    assert.ok(sentences.some((s) => /\bsame\b.*\bversions?\b|\bversions?\b.*\bsame\b/i.test(s)), `${rel}: the same version`);
    assert.ok(sentences.some((s) => /\bdiffer|\bolder\b|\bnewer\b|\bnot the same\b/i.test(s)), `${rel}: what happens when they differ`);
  });

  test(`${harness} page: the links of that part are whole addresses, because the directory shows it outside the repo`, () => {
    const { part, rel } = directoryPart(harness);
    const prose = proseOf(part);
    const targets = [...prose.matchAll(/\]\(\s*<?([^)\s>]*)/g), ...prose.matchAll(/^ {0,3}\[[^\]]+\]:\s*(\S+)/gm), ...prose.matchAll(/\b(?:href|src)="([^"]*)"/g)].map((m) => m[1]);
    assert.deepEqual(targets.filter((target) => !/^https:\/\//.test(target)), [], `${rel}: links that work only inside the repo`);
    assert.ok(targets.some((target) => target.startsWith(`${REPO_URL}/`)), `${rel}: at least one link leads on into the repo`);
  });
}

test('copilot page: that part says, above its first command, that the plugin approves whoami, send and inbox by itself', () => {
  const { part, rel } = directoryPart('copilot');
  const top = part.slice(0, part.search(/^[ \t]*```/m));
  assert.ok(blocksOf(top).some((block) => ['whoami', 'send', 'inbox'].every((tool) => new RegExp(`\\b${tool}\\b`).test(block))
    && /\bapprov|\bwithout asking\b/i.test(block)), `${rel}: above the first code block`);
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
