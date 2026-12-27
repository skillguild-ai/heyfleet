// The page of the choice and its tools as definitions (step 7 of the change
// hand-over-jobs-with-trust-per-friend): core/views.js, and what core/mcp.js
// serves of them (resources, and a tool's title, annotations, _meta and
// structuredContent).
// Written from the requirement and the public interface, not from the code:
// spec chat-views "The choice in the chat that got a job", "A press is checked
//   against the record" (the page text is the same on every read; the state
//   comes only from the program), "No card, no window and no web page";
// design.md of the change, decisions 3, 18 (one MCP App resource
//   ui://heyfleet/choice.html of type text/html;profile=mcp-app, drawn below
//   show_choice; choice_state and choice_press marked for the page alone).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as views from '../../core/views.js';
import { serveMcp } from '../../core/mcp.js';
import { TOOL_DEFINITIONS } from '../../core/tool-server.js';
import { mcpStreams, mcpClient } from './helpers/mcp-client.js';
import {
  CHOICE_URI_TEXT, PAGE_MIME_TEXT, CHOICE_TOOL_NAMES, PAGE_IDS, scriptsOf,
} from './helpers/choice-page.js';

const T = { timeout: 15_000 };
const HARNESSES = ['claude-code', 'codex', 'copilot', 'orca', 'antigravity'];
const byName = (name) => views.CHOICE_TOOLS.find((tool) => tool.name === name);

// ============================================================ core/views.js

test('CHOICE_URI and PAGE_MIME are the resource of design.md decision 18', () => {
  assert.equal(views.CHOICE_URI, CHOICE_URI_TEXT);
  assert.equal(views.PAGE_MIME, PAGE_MIME_TEXT);
});

// On for Codex, GitHub Copilot and Orca after the first round of live checks,
// for Antigravity after the second, and for Claude Code after a later round saw
// its mod draw the choice and its Start start the job (all 2026-12-26): every
// plugin has the choice on.
test('CHOICE_SWITCH: one switch for each of the five plugins, on for all five (claude-code too, after its live check), and frozen', () => {
  assert.deepEqual({ ...views.CHOICE_SWITCH }, { 'claude-code': true, codex: true, copilot: true, orca: true, antigravity: true });
  assert.deepEqual(Object.keys(views.CHOICE_SWITCH).sort(), [...HARNESSES].sort());
  assert.ok(Object.isFrozen(views.CHOICE_SWITCH), 'frozen');
});

test('choiceOn: defaults to CHOICE_SWITCH when override is omitted, and respects explicit boolean overrides', () => {
  for (const harness of ['orca', 'codex', 'copilot', 'antigravity', 'claude-code']) {
    assert.equal(views.choiceOn(harness), true, `${harness}: on by default`);
    assert.equal(views.choiceOn(harness, undefined), true, `${harness}: undefined uses default`);
    assert.equal(views.choiceOn(harness, false), false, `${harness}: false overrides default`);
    assert.equal(views.choiceOn(harness, true), true, `${harness}: true stays on`);
  }
  assert.equal(views.choiceOn('unknown-harness'), false, 'unknown harness is off');
  assert.equal(views.choiceOn('unknown-harness', true), true, 'unknown harness: true overrides');
});

test('CHOICE_TOOLS has the three tools, each with a name, a title, a description, an input schema, annotations and _meta', () => {
  assert.ok(Array.isArray(views.CHOICE_TOOLS));
  assert.deepEqual(views.CHOICE_TOOLS.map((tool) => tool.name).sort(), [...CHOICE_TOOL_NAMES].sort());
  for (const tool of views.CHOICE_TOOLS) {
    for (const key of ['name', 'title', 'description', 'inputSchema', 'annotations', '_meta']) {
      assert.ok(Object.hasOwn(tool, key), `${tool.name} has ${key}`);
    }
    assert.equal(typeof tool.title, 'string', tool.name);
    assert.ok(tool.title.length > 0, tool.name);
    assert.equal(typeof tool.description, 'string', tool.name);
    assert.ok(tool.description.length > 0, tool.name);
    assert.equal(tool.inputSchema.type, 'object', tool.name);
    assert.equal(tool.inputSchema.properties.id.type, 'string', `${tool.name}: id is a string`);
    assert.ok(tool.inputSchema.required.includes('id'), `${tool.name}: id is required`);
  }
});

test('show_choice is offered to the agent and is drawn with the page of the choice', () => {
  const tool = byName('show_choice');
  assert.deepEqual(tool.inputSchema.required, ['id']);
  assert.equal(tool._meta.ui.resourceUri, CHOICE_URI_TEXT);
  const visibility = tool._meta.ui.visibility;
  assert.ok(visibility === undefined || visibility.includes('model'), `the agent sees show_choice: ${JSON.stringify(visibility)}`);
});

test('choice_state is for the page alone, and takes the id', () => {
  const tool = byName('choice_state');
  assert.deepEqual(tool.inputSchema.required, ['id']);
  assert.deepEqual(tool._meta.ui.visibility, ['app']);
});

test('choice_press is for the page alone, takes the id and a choice of start, do-not or always, and is not marked as read only', () => {
  const tool = byName('choice_press');
  assert.deepEqual([...tool.inputSchema.required].sort(), ['choice', 'id']);
  assert.deepEqual(tool.inputSchema.properties.choice.enum, ['start', 'do-not', 'always']);
  assert.deepEqual(tool._meta.ui.visibility, ['app']);
  assert.equal(tool.annotations.readOnlyHint, false);
});

test('no definition of the three tools names a lock or a protection', () => {
  for (const tool of views.CHOICE_TOOLS) {
    assert.doesNotMatch(`${tool.title}\n${tool.description}`, /\block\b|protect/i, tool.name);
  }
});

test('TOOL_DEFINITIONS, the five tools of today, are unchanged: none of the three tools is among them', () => {
  assert.deepEqual(TOOL_DEFINITIONS.map((tool) => tool.name).sort(), ['friends', 'inbox', 'log', 'send', 'whoami']);
});

test('CHOICE_PAGE is HTML with one inline script and every element the page uses', () => {
  const page = views.CHOICE_PAGE;
  assert.equal(typeof page, 'string');
  assert.match(page, /<html[\s>]/i);
  const scripts = scriptsOf(page);
  assert.equal(scripts.length, 1, 'one script');
  assert.doesNotMatch(scripts[0].attrs, /\bsrc\s*=/i, 'inline');
  for (const id of PAGE_IDS) assert.match(page, new RegExp(`\\bid\\s*=\\s*["']${id}["']`), `the element ${id}`);
});

test('CHOICE_PAGE holds no job id, no address and no data, and loads nothing from the web', () => {
  const page = views.CHOICE_PAGE;
  assert.doesNotMatch(page, /[0-9a-f]{32}/, 'no job id');
  assert.doesNotMatch(page, /owner\/|mac-[a-z]|\/codex\/|@example|gserviceaccount/, 'no address and no account');
  assert.doesNotMatch(page, /\b(src|href)\s*=\s*["']?https?:/i, 'nothing from the web');
  assert.doesNotMatch(page, /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource/, 'no network call from the page');
  assert.doesNotMatch(page, /\block\b|protect/i, 'the page calls the choice no lock or protection');
});

test('CHOICE_PAGE is one fixed string: the same on every read of the module', async () => {
  const again = await import(`../../core/views.js?again=${Date.now()}`);
  assert.equal(again.CHOICE_PAGE, views.CHOICE_PAGE);
});

// The line that a page shows when the app answers that Heyfleet's server is
// not connected (GitHub Copilot, 2026-12-27): send any message in this chat,
// never open a new chat. Exported for core/panel.js; spelled out here.
test('SERVER_LOST_LINE: says to send any message in this chat to start Heyfleet again, and never to open a new chat', () => {
  assert.equal(
    views.SERVER_LOST_LINE,
    'Heyfleet is not running in this chat at the moment. Send any message in this chat to start it again, then try once more.',
  );
  assert.doesNotMatch(String(views.SERVER_LOST_LINE), /new chat/i);
});

// Each app's server serves its own fixed page (review of 2026-12-27): only
// GitHub Copilot's page gives the advice of SERVER_LOST_LINE, so the pages of
// the other apps are CHOICE_PAGE, and Copilot's is another fixed text.
test('SERVER_LOST_HARNESSES is GitHub Copilot alone', () => {
  assert.deepEqual([...(views.SERVER_LOST_HARNESSES ?? [])], ['copilot']);
});

test('choicePageFor(harness): each app has one fixed page, HTML with one inline script, every element and no data; CHOICE_PAGE for every app but Copilot, another text for Copilot', async () => {
  assert.equal(typeof views.choicePageFor, 'function', 'core/views.js exports choicePageFor');
  const again = await import(`../../core/views.js?pages=${Date.now()}`);
  for (const harness of HARNESSES) {
    const page = views.choicePageFor(harness);
    assert.equal(typeof page, 'string', harness);
    assert.equal(views.choicePageFor(harness), page, `${harness}: the same on every call`);
    assert.equal(again.choicePageFor(harness), page, `${harness}: the same on every read of the module`);
    const scripts = scriptsOf(page);
    assert.equal(scripts.length, 1, `${harness}: one script`);
    assert.doesNotMatch(scripts[0].attrs, /\bsrc\s*=/i, `${harness}: inline`);
    for (const id of PAGE_IDS) assert.match(page, new RegExp(`\\bid\\s*=\\s*["']${id}["']`), `${harness}: the element ${id}`);
    assert.doesNotMatch(page, /[0-9a-f]{32}/, `${harness}: no job id`);
    assert.doesNotMatch(page, /\b(src|href)\s*=\s*["']?https?:/i, `${harness}: nothing from the web`);
    assert.doesNotMatch(page, /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource/, `${harness}: no network call`);
    assert.doesNotMatch(page, /new chat/i, `${harness}: never says to open a new chat`);
  }
  for (const harness of HARNESSES.filter((h) => h !== 'copilot')) {
    assert.equal(views.choicePageFor(harness), views.CHOICE_PAGE, `${harness}: CHOICE_PAGE`);
  }
  assert.notEqual(views.choicePageFor('copilot'), views.CHOICE_PAGE, 'copilot: its own page, with the advice');
  assert.match(views.choicePageFor('copilot'), /\bid\s*=\s*["']retry["']/, 'copilot: the page has the button retry');
});

test('choiceResources(harness) gives the one resource of the choice, whose text is the page of that app, the same on every call', () => {
  for (const harness of HARNESSES) {
    const first = views.choiceResources(harness);
    assert.equal(first.length, 1, harness);
    const [resource] = first;
    assert.equal(resource.uri, CHOICE_URI_TEXT);
    assert.equal(resource.mimeType, PAGE_MIME_TEXT);
    assert.equal(typeof resource.name, 'string');
    assert.ok(resource.name.length > 0);
    assert.equal(typeof views.choicePageFor, 'function', 'core/views.js exports choicePageFor');
    assert.equal(resource.text, views.choicePageFor(harness), `${harness}: the page of that app`);
    assert.equal(views.choiceResources(harness)[0].text, resource.text, `${harness}: the same on every call`);
  }
  assert.equal(views.choiceResources('codex')[0].text, views.CHOICE_PAGE, 'codex: CHOICE_PAGE');
});

// ============================================================ core/mcp.js

const SERVER = { name: 'heyfleet-test', version: '9.9.9' };
const PLAIN = {
  name: 'echo',
  description: 'Says back what it got.',
  inputSchema: { type: 'object', properties: { say: { type: 'string' } }, required: ['say'] },
  call: async (args) => ({ text: `you said: ${args.say}` }),
};
const DRAWN = {
  name: 'drawn',
  title: 'Drawn',
  description: 'Answers with structured content.',
  inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  annotations: { readOnlyHint: false },
  _meta: { ui: { resourceUri: 'ui://heyfleet/choice.html', visibility: ['app'] } },
  call: async (args) => ({ text: JSON.stringify({ id: args.id }), structuredContent: { id: args.id, state: 'waits' } }),
};
const RESOURCES = [{ uri: 'ui://heyfleet/choice.html', name: 'choice', mimeType: 'text/html;profile=mcp-app', text: '<html><body>fixed</body></html>' }];

function serve(t, { tools = [PLAIN], resources } = {}) {
  const { input, output } = mcpStreams();
  serveMcp({ input, output, server: SERVER, tools, ...(resources === undefined ? {} : { resources }) });
  const client = mcpClient(input, output, { timeoutMs: 5000 });
  t.after(() => {
    if (!input.writableEnded) input.end();
  });
  return client;
}

test('serveMcp without resources: initialize names no resources, and resources/list and resources/read are unknown methods', T, async (t) => {
  for (const resources of [undefined, []]) {
    const client = serve(t, { resources });
    const init = await client.initialize();
    assert.deepEqual(init.result.capabilities, { tools: {} }, JSON.stringify(resources));
    for (const method of ['resources/list', 'resources/read']) {
      const reply = await client.request(method, method === 'resources/read' ? { uri: 'ui://heyfleet/choice.html' } : {});
      assert.equal(reply.error?.code, -32601, `${method} (${JSON.stringify(resources)}): unknown method`);
    }
  }
});

test('serveMcp with resources: initialize names resources, resources/list lists uri, name and type, resources/read gives the text, the same on every read', T, async (t) => {
  const client = serve(t, { resources: RESOURCES });
  const init = await client.initialize();
  assert.equal(typeof init.result.capabilities.resources, 'object');
  assert.ok(init.result.capabilities.resources !== null);
  assert.ok(init.result.capabilities.tools, 'tools stay');
  const list = await client.request('resources/list', {});
  assert.equal(list.error, undefined, JSON.stringify(list.error));
  assert.deepEqual(
    list.result.resources.map(({ uri, name, mimeType }) => ({ uri, name, mimeType })),
    [{ uri: 'ui://heyfleet/choice.html', name: 'choice', mimeType: 'text/html;profile=mcp-app' }],
  );
  const reads = [];
  for (let i = 0; i < 2; i += 1) {
    const read = await client.request('resources/read', { uri: 'ui://heyfleet/choice.html' });
    assert.equal(read.error, undefined, JSON.stringify(read.error));
    assert.equal(read.result.contents.length, 1);
    const [content] = read.result.contents;
    assert.deepEqual({ uri: content.uri, mimeType: content.mimeType, text: content.text }, {
      uri: 'ui://heyfleet/choice.html', mimeType: 'text/html;profile=mcp-app', text: '<html><body>fixed</body></html>',
    });
    reads.push(JSON.stringify(read.result));
  }
  assert.equal(reads[0], reads[1], 'the same on every read');
});

test('serveMcp: resources/read of an unknown uri is a JSON-RPC error', T, async (t) => {
  const client = serve(t, { resources: RESOURCES });
  await client.initialize();
  for (const params of [{ uri: 'ui://heyfleet/panel.html' }, { uri: 'ui://heyfleet/choice.html?id=1' }, {}]) {
    const reply = await client.request('resources/read', params);
    assert.ok(reply.error, `${JSON.stringify(params)}: an error`);
    assert.equal(typeof reply.error.code, 'number');
    assert.equal(reply.result, undefined);
  }
});

test('serveMcp: tools/list passes on title, annotations and _meta when a tool has them, and adds none to a tool without', T, async (t) => {
  const client = serve(t, { tools: [PLAIN, DRAWN] });
  await client.initialize();
  const { tools } = (await client.request('tools/list')).result;
  const drawn = tools.find((tool) => tool.name === 'drawn');
  assert.equal(drawn.title, 'Drawn');
  assert.deepEqual(drawn.annotations, { readOnlyHint: false });
  assert.deepEqual(drawn._meta, { ui: { resourceUri: 'ui://heyfleet/choice.html', visibility: ['app'] } });
  const plain = tools.find((tool) => tool.name === 'echo');
  for (const key of ['title', 'annotations', '_meta']) assert.equal(Object.hasOwn(plain, key), false, `echo has no ${key}`);
  assert.equal(Object.hasOwn(drawn, 'call'), false, 'the function stays inside');
});

test('serveMcp: a tool that answers structuredContent gets it passed on in the tools/call result, beside its text', T, async (t) => {
  const client = serve(t, { tools: [PLAIN, DRAWN] });
  await client.initialize();
  const result = await client.call('drawn', { id: 'abc' });
  assert.deepEqual(result.structuredContent, { id: 'abc', state: 'waits' });
  assert.deepEqual(result.content, [{ type: 'text', text: '{"id":"abc"}' }]);
  const plain = await client.call('echo', { say: 'hi' });
  assert.equal(Object.hasOwn(plain, 'structuredContent'), false, 'none for a tool that gives none');
});

test('serveMcp sends no request to the client, also with resources (no elicitation, no card)', T, async (t) => {
  const client = serve(t, { tools: [PLAIN, DRAWN], resources: RESOURCES });
  await client.initialize();
  await client.request('resources/list', {});
  await client.request('resources/read', { uri: 'ui://heyfleet/choice.html' });
  await client.call('drawn', { id: 'abc' });
  const requests = client.messages.filter((m) => typeof m.method === 'string');
  assert.deepEqual(requests, [], 'the server asks the client nothing');
  assert.deepEqual(client.checkOnlyJsonLines(), []);
});
