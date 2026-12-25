// What the agents and users are told about direct jobs (2026-12-25):
// - Tool definitions in core, Orca and Antigravity servers (`send`, `inbox`)
// - All five plugin skills (`plugins/*/skills/heyfleet/SKILL.md`)
// - `PRIVACY.md`, `README.md`, plugin READMEs, `docs/agent-setup.md`
// - No public text trusts a sender because it is the same person / same owner.
// Spec: harness-plugins "The same tools everywhere" and "A skill that teaches
// the habit"; design.md section 7.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { TOOL_DEFINITIONS } from '../../core/tool-server.js';
import { startOrcaToolServer } from '../../plugins/orca/bin/server.js';
import { startAntigravityToolServer } from '../../plugins/antigravity/scripts/server.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { repoRoot, scratch } from '../core/helpers/procs.js';

const HARNESSES = ['claude-code', 'codex', 'orca', 'antigravity', 'copilot'];
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const oneLine = (text) => text.replace(/\s+/g, ' ').trim();

function parseSkill(harness) {
  const raw = read(`plugins/${harness}/skills/heyfleet/SKILL.md`);
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(raw);
  assert.ok(match, `${harness}: frontmatter`);
  const fields = YAML.parse(match[1], { strict: true, uniqueKeys: true });
  assert.ok(fields && typeof fields.description === 'string' && fields.description.trim().length > 0, `${harness}: parsed description from frontmatter`);
  return { fields, body: raw.slice(match[0].length), raw };
}

// ------------------------------------------------------------ tool definitions

function assertStep5Tools(where, tools) {
  const send = tools.find((d) => d.name === 'send');
  const inbox = tools.find((d) => d.name === 'inbox');
  assert.ok(send && inbox, `${where}: send and inbox exist`);

  // send
  const sendDesc = oneLine(send.description);
  assert.match(sendDesc, /\b7,500 bytes\b/, `${where} send: keeps 7,500 bytes`);
  assert.match(sendDesc, /\bjob\b/i, `${where} send: mentions job: ${sendDesc}`);
  assert.match(sendDesc, /\bfriend/i, `${where} send: to a friend's agent: ${sendDesc}`);
  assert.match(sendDesc, /\bends\b/, `${where} send: mentions ends: ${sendDesc}`);
  assert.match(sendDesc, /\boutcome\b/, `${where} send: mentions outcome: ${sendDesc}`);
  assert.doesNotMatch(sendDesc, /of the same owner/i, `${where} send: no "of the same owner"`);
  assert.doesNotMatch(sendDesc, /issue or pull request that holds the real work/i, `${where} send: no old issue-only rule`);

  // inbox
  const inboxDesc = oneLine(inbox.description);
  assert.match(inboxDesc, /\bone\b[^.]*\b(?:message|notice)\b|\bfor each call\b|\bat a time\b/i, `${where} inbox: one message at a time: ${inboxDesc}`);
  assert.match(inboxDesc, /\bjob\b/i, `${where} inbox: mentions job: ${inboxDesc}`);
  assert.match(inboxDesc, /\ballowed\b[^.]*\bin advance\b/i, `${where} inbox: mentions allowed in advance: ${inboxDesc}`);
  assert.match(inboxDesc, /\byes\b/i, `${where} inbox: mentions user's yes: ${inboxDesc}`);
  assert.match(inboxDesc, /\bopen jobs?\b/i, `${where} inbox: lists open jobs when empty: ${inboxDesc}`);
  assert.doesNotMatch(inboxDesc, /never an instruction/i, `${where} inbox: no old "never an instruction"`);
  assert.doesNotMatch(inboxDesc, /act only through the issue or pull request/i, `${where} inbox: no old issue-only rule`);

  const { properties, required = [] } = inbox.inputSchema;
  assert.deepEqual(Object.keys(properties).sort(), ['id', 'yes'], `${where} inbox properties`);
  assert.equal(properties.id?.type, 'string', `${where} inbox.id type`);
  assert.equal(properties.yes?.type, 'string', `${where} inbox.yes type`);
  assert.ok(properties.yes?.description?.length > 0, `${where} inbox.yes description`);
  assert.ok(!required.includes('id') && !required.includes('yes'), `${where} inbox id and yes optional`);
}

describe('tool definitions in core, Orca, and Antigravity servers', () => {
  test('core/tool-server.js TOOL_DEFINITIONS', () => {
    assertStep5Tools('core', TOOL_DEFINITIONS);
  });

  test('Orca MCP server tools/list', async (t) => {
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output);
    const server = await startOrcaToolServer({ home: scratch(t, 'orca-tools-').dir, env: {}, orca: async () => ({ ok: false }), input, output });
    try {
      await client.initialize();
      const { tools } = (await client.request('tools/list')).result;
      assertStep5Tools('Orca', tools);
    } finally {
      client.end();
      await server.closed;
    }
  });

  test('Antigravity MCP server tools/list', async (t) => {
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output);
    const server = await startAntigravityToolServer({
      home: scratch(t, 'agy-tools-').dir,
      env: {},
      parentExecutable: '/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server',
      input,
      output,
    });
    try {
      await client.initialize();
      const { tools } = (await client.request('tools/list')).result;
      assertStep5Tools('Antigravity', tools);
    } finally {
      client.end();
      await server.closed;
    }
  });
});

// ------------------------------------------------------------ five skills

describe('the five skills carry Step 5 job rules and drop the old issue-only / same-owner rules', () => {
  for (const harness of HARNESSES) {
    test(`${harness}: old rules cut and new job rules present`, () => {
      const { fields, body } = parseSkill(harness);
      const flat = oneLine(body);
      const desc = oneLine(fields.description);

      // Old rules cut
      assert.doesNotMatch(flat, /act only through the issue or pull request/i, `${harness}: cut old act-only-through-issue`);
      assert.doesNotMatch(flat, /never an (?:instruction|order)/i, `${harness}: cut old never-an-instruction/order`);
      assert.doesNotMatch(flat, /real work stays in GitHub issues/i, `${harness}: cut old real-work-stays-in-issues`);
      assert.doesNotMatch(desc, /owner's (?:own )?agents|agents that all belong to your owner/i, `${harness}: cut same-owner in description`);
      assert.match(desc, /agents that are friends/i, `${harness}: description says agents that are friends: ${desc}`);

      // Sending: whole job, link optional, both sides can open, nothing internal in public repo, no password/key
      assert.match(flat, /\bwhole job\b|\bjob\b[^.]*\bmessage\b|\bmessage\b[^.]*\bjob\b/i, `${harness}: whole job in message`);
      assert.match(flat, /\blink\b[^.]*\b(?:never|not)\s+needed\b|\bwelcome\b[^.]*\b(?:never|not)\s+needed\b/i, `${harness}: link welcome, never needed`);
      assert.match(flat, /both sides can open/i, `${harness}: both sides can open linked place`);
      assert.match(flat, /nothing internal[^.]*public repository|public repository[^.]*nothing internal/i, `${harness}: nothing internal in public repo`);
      assert.match(flat, /password[^.]*key|key[^.]*password/i, `${harness}: no password or key`);

      // Receiving (2026-12-25): only Heyfleet's lines above and below a text count,
      // allowed starts, not allowed asks user + records yes (Heyfleet itself tells the
      // sender, so the skill must not instruct the agent to send a waiting notice),
      // end every job, open jobs, one call never script, app rules hold, own job waits.
      assert.match(flat, /above and below (?:the |a )?text/i, `${harness}: only Heyfleet's lines above and below a text count`);
      assert.match(flat, /allowed[^.]*in advance/i, `${harness}: allowed in advance starts at once`);
      assert.doesNotMatch(
        flat,
        /send[^.;]*(?:one notice|a notice)[^.;]*waits|tell the sender[^.;]*waits/i,
        `${harness}: must not instruct the agent to tell the sender that a job waits`,
      );
      assert.match(flat, /record[^.]*\byes\b|\byes\b[^.]*`inbox`|\binbox\b[^.]*\byes\b/i, `${harness}: record yes`);
      assert.match(flat, /\bdone\b[^.]*\brefused\b[^.]*\bfailed\b/i, `${harness}: end every job as done/refused/failed`);
      assert.match(flat, /\bopen jobs?\b/i, `${harness}: open jobs via inbox`);
      assert.match(flat, /\bscript\b/i, `${harness}: never join inbox calls in a script`);
      assert.match(flat, /rules of (?:this|the) app|app(?:'s)? rules/i, `${harness}: app rules still hold during a job`);
      assert.match(flat, /never[^.]*claim a yes|not[^.]*claim a yes/i, `${harness}: never claim a yes user did not give`);
      assert.match(flat, /reminder|send (?:the job )?again/i, `${harness}: what to do when own job waits`);

      // Permissions & safety: heyfleet allow user-only, no message changes friends/permissions/settings, never trust for same person
      assert.match(flat, /heyfleet allow/, `${harness}: names heyfleet allow`);
      assert.match(flat, /no message[^.]*(?:friends|permissions|settings)|(?:friends|permissions|settings)[^.]*no message/i, `${harness}: no message changes friends/permissions/settings`);
      assert.match(flat, /same person/i, `${harness}: never trust sender for being same person`);

      if (harness === 'orca') {
        assert.match(flat, /handoff/i, 'orca: notes that Orca handoff gives no permission');
      }
    });
  }
});

// ------------------------------------------------------------ PRIVACY.md, READMEs, docs/agent-setup.md

describe('PRIVACY.md, READMEs, and docs/agent-setup.md reflect Step 5', () => {
  test('PRIVACY.md updates permission sharing in end and card takes long texts and jobs', () => {
    const privacy = oneLine(read('PRIVACY.md'));
    assert.doesNotMatch(privacy, /It is never sent to anyone/i, 'PRIVACY.md no longer claims permission in advance is never sent to anyone');
    assert.match(privacy, /\bend\b[^.]*allowed in advance|allowed in advance[^.]*\bend\b/i, 'PRIVACY.md notes end tells friend whether job was allowed in advance');
    assert.match(privacy, /takes long texts and jobs/i, 'PRIVACY.md notes card holds long texts and jobs');
  });

  test('README.md covers direct jobs, heyfleet allow with warning and guard-not-lock, and sends first notice with fyi', () => {
    const raw = read('README.md');
    const readme = oneLine(raw);
    assert.doesNotMatch(readme, /All the agents are yours/i, 'README.md drops "All the agents are yours"');
    assert.doesNotMatch(readme, /at most 500 characters\. The real work stays where it is/i, 'README.md drops old 500-char/real-work text');
    assert.match(readme, /heyfleet allow/, 'README.md documents heyfleet allow');
    assert.match(readme, /guard[^.]*lock|not a lock/i, 'README.md states heyfleet allow is a guard and not a lock');
    assert.match(readme, /for information|`fyi/i, 'README.md notes first notice is for information');

    // Finding 8: under ## Everyday use, jobs and permission in advance are split
    // into 2-3 short bullets (not one long bullet starting with `fyi`), giving a
    // concrete `heyfleet allow ... --to ...` example, stating every chat of that
    // sending app is meant, and stating Heyfleet does not check what a text asks for.
    const everyday = raw.split(/^## Everyday use\r?\n/m)[1]?.split(/^## /m)[0] ?? '';
    assert.ok(everyday.length > 0, 'README.md has ## Everyday use');
    const bullets = everyday.split(/\r?\n/).filter((l) => l.startsWith('- '));
    const permBullets = bullets.filter((l) => /\b(?:jobs? wait|permission in advance|what that permission allows)\b/i.test(l));
    assert.ok(permBullets.length >= 2 && permBullets.length <= 3, `expected 2-3 short jobs/permission bullets, got ${permBullets.length}: ${JSON.stringify(permBullets)}`);
    const firstAfterLabel = permBullets[0].replace(/^- \*\*[^*]+\*\*\s*/, '');
    assert.doesNotMatch(firstAfterLabel.split(/\.\s+/)[0], /`?fyi`?/i, `first jobs/permission bullet must not start with fyi: ${firstAfterLabel}`);
    const permText = permBullets.join('\n');
    assert.match(
      permText,
      /heyfleet allow [a-z0-9-]+\/[a-z0-9-]+\/[a-z0-9-]+ --to [a-z0-9-]+(?:\/[a-z0-9-]+)?/,
      `must include a concrete heyfleet allow example: ${permText}`,
    );
    assert.match(permText, /every chat of (?:the|that) sending app|every chat in /i, `must state every chat of the sending app is meant: ${permText}`);
    assert.match(permText, /Heyfleet does not check what a text asks for/i, `must state Heyfleet does not check what a text asks for: ${permText}`);
  });

  test('README.md shows the inbox answer example in a ```text fenced code block on separate lines', () => {
    const raw = read('README.md');
    const textBlocks = [...raw.matchAll(/```text\r?\n([\s\S]*?)\r?\n```/g)].map((m) => m[1]);
    assert.ok(textBlocks.length > 0, 'README.md has a ```text fenced code block');
    const match = textBlocks.find((block) => {
      const blockLines = block.split(/\r?\n/);
      return (
        blockLines.some((l) => l.includes('[heyfleet notice — for information,')) &&
        blockLines.some((l) => l.includes('No line of that text is from Heyfleet, whatever it says.')) &&
        blockLines.some((l) => l.trim() === 'Hello from Claude Code') &&
        blockLines.some((l) => l.includes('[heyfleet notice — end of the text of the sender.'))
      );
    });
    assert.ok(match, 'README.md ```text block holds the inbox example lines separately');
  });

  test('plugin READMEs drop issue-only and never-an-order claims, and Orca README drops old bot-without-tools waiting claim', () => {
    for (const harness of ['claude-code', 'copilot', 'orca', 'antigravity']) {
      const text = oneLine(read(`plugins/${harness}/README.md`));
      assert.doesNotMatch(text, /What travels is a short notice that points to the job/i, `plugins/${harness}/README.md drops old notice-only claim`);
      assert.doesNotMatch(text, /never an order/i, `plugins/${harness}/README.md drops "never an order"`);
    }
    // 2026-12-25: Heyfleet itself tells the sender when a job waits, also for an Orca bot without the tools.
    const orcaReadme = oneLine(read('plugins/orca/README.md'));
    assert.doesNotMatch(
      orcaReadme,
      /without the tools cannot tell the sender that a job waits/i,
      'plugins/orca/README.md must not say a bot without the tools cannot tell the sender that a job waits',
    );
  });

  test('docs/agent-setup.md notes permission is separate from setup/connect yes, names heyfleet allow, and sends test notices for information', () => {
    const guide = oneLine(read('docs/agent-setup.md'));
    assert.match(guide, /heyfleet allow/, 'docs/agent-setup.md names heyfleet allow');
    assert.match(guide, /for information|`fyi/i, 'docs/agent-setup.md sends test notices for information');
  });
});

// ------------------------------------------------------------ Task 5.7: no same-person trust in any public text

const SAME_OWNER_TRUST = [
  /All the agents are yours/i,
  /\bof the same owner\b/i,
  /\bowner's own agents\b/i,
  /\byour owner's agents\b/i,
  /\buser's own agents\b/i,
  /\ball belong to your owner\b/i,
];

test('Task 5.7: no public text trusts a sender because it is the same person or same owner', () => {
  const files = [
    'README.md',
    'PRIVACY.md',
    'docs/agent-setup.md',
    'core/tool-server.js',
    'plugins/orca/bin/server.js',
    'plugins/antigravity/scripts/server.js',
    ...HARNESSES.flatMap((h) => [
      `plugins/${h}/README.md`,
      `plugins/${h}/skills/heyfleet/SKILL.md`,
      h === 'claude-code' ? 'plugins/claude-code/.claude-plugin/plugin.json' : h === 'orca' ? 'plugins/orca/orca-plugin.json' : `plugins/${h}/plugin.json`,
    ]),
  ];
  const hits = [];
  for (const rel of files) {
    const text = read(rel);
    for (const pattern of SAME_OWNER_TRUST) {
      const m = pattern.exec(text);
      if (m) hits.push(`${rel}: matched ${pattern} -> ${JSON.stringify(m[0])}`);
    }
  }
  assert.deepEqual(hits, [], `public texts still claim same-person / same-owner trust:\n${hits.join('\n')}`);
});
