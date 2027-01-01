// Tests of the stdio MCP server, core/mcp.js.
// Interface: newline-delimited JSON-RPC 2.0 over the input and output
// streams, one JSON object per line;
// initialize, notifications (no reply), ping, tools/list, tools/call (ok,
// isError, a throwing call), unknown tool -32602, unknown method -32601, a
// line that is not JSON -32700 with id null; `closed` resolves when input
// ends; nothing but JSON lines on output.
// Streams are in-process PassThrough streams.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serveMcp } from '../../core/mcp.js';
import { mcpStreams, mcpClient } from './helpers/mcp-client.js';

const T = { timeout: 15_000 };
const SERVER = { name: 'heyfleet-test', version: '9.9.9' };

const TOOLS = [
  {
    name: 'echo',
    description: 'Says back what it got.',
    inputSchema: { type: 'object', properties: { say: { type: 'string' } }, required: ['say'] },
    call: async (args) => ({ text: `you said: ${args.say}` }),
  },
  {
    name: 'refuse',
    description: 'Answers with an error result.',
    inputSchema: { type: 'object', properties: {} },
    call: async () => ({ text: 'not sent: not friends yet', isError: true }),
  },
  {
    name: 'boom',
    description: 'Throws.',
    inputSchema: { type: 'object', properties: {} },
    call: async () => {
      throw new Error('the store is busy');
    },
  },
  {
    name: 'args',
    description: 'Shows its arguments.',
    inputSchema: { type: 'object', properties: {} },
    call: async (args) => ({ text: JSON.stringify(args ?? null) }),
  },
];

// No result here depends on a clock (2027-01-01). The server and its client run
// in this process over streams in memory, with no socket, file or child, so what
// the server is going to do about what was written to it, it does within a few
// turns of the event loop, however busy the machine is. The timers are on a
// clock of the test, and each turn runs them, so that something put off by a
// timer happens too.
async function settle(t) {
  for (let turn = 0; turn < 20; turn += 1) {
    t.mock.timers.runAll();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

// The reply, or a failed assertion for one that never comes.
async function replied(t, reply, what) {
  let outcome;
  reply.then((value) => { outcome = { value }; }, (error) => { outcome = { error }; });
  await settle(t);
  assert.ok(outcome, `no reply to ${what}`);
  if (outcome.error) throw outcome.error;
  return outcome.value;
}

// Ends the input. `closed` must then resolve, and by then every reply that
// there will be is here.
async function endInput(t, served, client) {
  let closed = false;
  served.closed.then(() => { closed = true; });
  client.end();
  await settle(t);
  assert.ok(closed, 'closed did not happen once the input ended');
}

const held = new WeakSet(); // the tests whose timers are on their own clock

function serve(t, tools = TOOLS) {
  if (!held.has(t)) t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  held.add(t);
  const { input, output } = mcpStreams();
  const served = serveMcp({ input, output, server: SERVER, tools });
  // The client times no reply: replied() ends each wait.
  const client = mcpClient(input, output, { timeoutMs: null });
  const { request, waitReply } = client;
  client.request = (method, params, options) => replied(t, request(method, params, options), method);
  client.waitReply = (id, what) => replied(t, waitReply(id, what), what);
  t.after(() => {
    if (!input.writableEnded) input.end();
  });
  return { served, client, input, output };
}

test('initialize answers with the client protocol version, the tools capability and the server info', T, async (t) => {
  const { client } = serve(t);
  const reply = await client.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'c', version: '1' } });
  assert.deepEqual(reply, {
    jsonrpc: '2.0',
    id: reply.id,
    result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: SERVER },
  });
  assert.equal(reply.id, 1);
});

test('initialize without a protocol version answers 2025-06-18', T, async (t) => {
  const { client } = serve(t);
  const reply = await client.request('initialize', { capabilities: {} });
  assert.equal(reply.result.protocolVersion, '2025-06-18');
  assert.deepEqual(reply.result.serverInfo, SERVER);
});

test('a notification gets no reply', T, async (t) => {
  const { client } = serve(t);
  await client.initialize(); // also sends notifications/initialized
  client.notify('notifications/cancelled', { requestId: 99 });
  client.notify('some/unknown-notification');
  const before = client.messages.length;
  const pong = await client.request('ping', undefined, { id: 'after-notifications' });
  assert.deepEqual(pong, { jsonrpc: '2.0', id: 'after-notifications', result: {} });
  assert.equal(client.messages.length, before + 1, 'only the ping was answered');
  assert.equal(client.messages.filter((m) => m.id === undefined || m.id === null).length, 0, 'nothing without an id');
});

test('ping answers an empty result, with the request id as given (0 and strings too)', T, async (t) => {
  const { client } = serve(t);
  assert.deepEqual(await client.request('ping', undefined, { id: 0 }), { jsonrpc: '2.0', id: 0, result: {} });
  assert.deepEqual(await client.request('ping', {}, { id: 'p-1' }), { jsonrpc: '2.0', id: 'p-1', result: {} });
});

test('tools/list gives name, description and input schema of each tool, and nothing else', T, async (t) => {
  const { client } = serve(t);
  await client.initialize();
  const reply = await client.request('tools/list', {});
  assert.deepEqual(reply.result, {
    tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
  });
});

test('tools/call returns the text as content and isError false', T, async (t) => {
  const { client } = serve(t);
  await client.initialize();
  const reply = await client.request('tools/call', { name: 'echo', arguments: { say: 'checked, all good' } });
  assert.deepEqual(reply.result, { content: [{ type: 'text', text: 'you said: checked, all good' }], isError: false });
});

test('tools/call passes the arguments object to the tool', T, async (t) => {
  const { client } = serve(t);
  const result = await client.call('args', { to: 'owner/mac-b/codex/kq', wake: true, lifetime: 60 });
  assert.equal(result.content[0].text, JSON.stringify({ to: 'owner/mac-b/codex/kq', wake: true, lifetime: 60 }));
});

test('tools/call of a tool that answers isError passes it on', T, async (t) => {
  const { client } = serve(t);
  const reply = await client.request('tools/call', { name: 'refuse', arguments: {} });
  assert.deepEqual(reply.result, { content: [{ type: 'text', text: 'not sent: not friends yet' }], isError: true });
});

test('tools/call of a tool that throws answers isError with error: <message>', T, async (t) => {
  const { client } = serve(t);
  const reply = await client.request('tools/call', { name: 'boom', arguments: {} });
  assert.equal(reply.error, undefined, 'a result, not a JSON-RPC error');
  assert.deepEqual(reply.result, { content: [{ type: 'text', text: 'error: the store is busy' }], isError: true });
  const after = await client.request('ping');
  assert.deepEqual(after.result, {}, 'the server goes on');
});

test('tools/call of an unknown tool is JSON-RPC error -32602', T, async (t) => {
  const { client } = serve(t);
  const reply = await client.request('tools/call', { name: 'nope', arguments: {} }, { id: 7 });
  assert.equal(reply.jsonrpc, '2.0');
  assert.equal(reply.id, 7);
  assert.equal(reply.result, undefined);
  assert.equal(reply.error.code, -32602);
  assert.equal(typeof reply.error.message, 'string');
});

test('an unknown method with an id is JSON-RPC error -32601', T, async (t) => {
  const { client } = serve(t);
  const reply = await client.request('resources/list', {}, { id: 'r1' });
  assert.equal(reply.id, 'r1');
  assert.equal(reply.error.code, -32601);
  assert.equal(typeof reply.error.message, 'string');
});

test('a line that is not JSON is error -32700 with id null, and the server goes on', T, async (t) => {
  const { client } = serve(t);
  client.writeLine('this is not json {');
  const reply = await client.waitReply(null, 'the parse error');
  assert.equal(reply.jsonrpc, '2.0');
  assert.equal(reply.id, null);
  assert.equal(reply.error.code, -32700);
  assert.deepEqual((await client.request('ping')).result, {});
});

test('requests split across writes, and several in one write, are each answered once', T, async (t) => {
  const { served, client, input } = serve(t);
  let read; // the last chunk that reached the server's reader
  input.on('data', (chunk) => { read = chunk; });
  const one = JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' });
  input.write(one.slice(0, 10));
  await settle(t);
  assert.equal(String(read), one.slice(0, 10), 'set-up: the first part was read on its own');
  assert.deepEqual(client.messages, [], 'half a line is not answered');
  input.write(one.slice(10) + '\n' + JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'ping' }) + '\n');
  assert.deepEqual((await client.waitReply(11, 'ping 11')).result, {});
  assert.deepEqual((await client.waitReply(12, 'ping 12')).result, {});
  const s = '{"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"echo","arguments":{"say":"é漢😀"}}}\n';
  const bytes = Buffer.from(s, 'utf8');
  const cut = bytes.indexOf(Buffer.from('漢')) + 1; // inside a multi-byte character
  input.write(bytes.subarray(0, cut));
  await settle(t);
  assert.deepEqual(read, bytes.subarray(0, cut), 'set-up: the part that ends inside a character was read on its own');
  input.write(bytes.subarray(cut));
  const reply = await client.waitReply(13, 'the call split inside a character');
  assert.equal(reply.result.content[0].text, 'you said: é漢😀');
  await endInput(t, served, client);
  for (const id of [11, 12, 13]) assert.equal(client.messages.filter((m) => m.id === id).length, 1, `one reply to ${id}`);
});

test('closed resolves when input ends', T, async (t) => {
  const { served, client } = serve(t);
  assert.ok(served && typeof served.closed?.then === 'function', 'closed is a promise');
  await client.initialize();
  let done = false;
  served.closed.then(() => { done = true; });
  await settle(t);
  assert.equal(done, false, 'not closed while input is open');
  await endInput(t, served, client);
});

test('nothing but JSON-RPC lines is written to output', T, async (t) => {
  const { served, client } = serve(t);
  await client.initialize();
  await client.request('tools/list');
  await client.request('tools/call', { name: 'echo', arguments: { say: 'line one\nline two' } });
  await client.request('tools/call', { name: 'boom', arguments: {} });
  await client.request('tools/call', { name: 'nope', arguments: {} });
  await client.request('nope/method');
  client.writeLine('not json');
  await client.waitReply(null, 'the parse error');
  await endInput(t, served, client);
  assert.deepEqual(client.checkOnlyJsonLines(), []);
  assert.deepEqual(client.badLines, []);
  assert.equal(client.messages.length, 7, 'one reply per request, none for the notification');
});

// ============================================================ requests that are not valid
// A request missing jsonrpc or with a null id must not run the tool. An
// object-valued tool name with a non-callable toString must still get a
// reply. Initialize must not echo a version that is not supported.
// The checks: -32600 for a bad envelope, -32602 for
// bad params, arguments or arguments against the tool's inputSchema, -32603
// for any other failure; valid notifications stay silent; a request with a
// valid id always gets exactly one reply; no error quotes an argument value.

// A tool with one property of each checked type; it counts its calls.
function typed() {
  const calls = [];
  const tools = [
    {
      name: 'typed',
      description: 'Has a property of each type.',
      inputSchema: {
        type: 'object',
        properties: {
          s: { type: 'string' },
          b: { type: 'boolean' },
          i: { type: 'integer' },
          n: { type: 'number' },
          e: { type: 'string', enum: ['list', 'add'] },
        },
        required: ['s'],
      },
      call: async (args) => {
        calls.push(args);
        return { text: 'ran' };
      },
    },
    {
      name: 'free',
      description: 'Takes anything.',
      inputSchema: { type: 'object', properties: {} },
      call: async (args) => {
        calls.push(args);
        return { text: 'ran free' };
      },
    },
  ];
  return { tools, calls };
}

const callTyped = (args, id = 5) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'typed', arguments: args } });

// Sends one raw message (an object, or a line of text) to a fresh server,
// then a ping; returns every message but the ping's reply, and the tool calls.
async function exchange(t, message, tools = typed()) {
  const { client } = serve(t, tools.tools);
  if (typeof message === 'string') client.writeLine(message);
  else client.send(message);
  // The reply to the ping shows that the server read past the message. Then
  // whatever it still does about the message runs.
  await client.request('ping', undefined, { id: 'after' });
  await settle(t);
  return { replies: client.messages.filter((m) => m.id !== 'after'), calls: tools.calls, client };
}

function oneError(replies, id, code, what) {
  assert.equal(replies.length, 1, `${what}: exactly one reply, got ${JSON.stringify(replies)}`);
  const [reply] = replies;
  assert.equal(reply.jsonrpc, '2.0', what);
  assert.ok(Object.hasOwn(reply, 'id'), `${what}: the reply has an id member`);
  assert.equal(reply.id, id, `${what}: reply id`);
  assert.equal(reply.result, undefined, `${what}: no result`);
  assert.equal(reply.error?.code, code, `${what}: error code`);
  assert.equal(typeof reply.error.message, 'string');
  return reply;
}

for (const [what, message, id] of [
  ['no jsonrpc', (() => { const m = callTyped({ s: 'x' }); delete m.jsonrpc; return m; })(), 5],
  ['jsonrpc "1.0"', { ...callTyped({ s: 'x' }), jsonrpc: '1.0' }, 5],
  ['jsonrpc 2 as a number', { ...callTyped({ s: 'x' }), jsonrpc: 2 }, 5],
  ['a null id', callTyped({ s: 'x' }, null), null],
  ['id 1.5', callTyped({ s: 'x' }, 1.5), null],
  ['an object id', callTyped({ s: 'x' }, { n: 1 }), null],
  ['a boolean id', callTyped({ s: 'x' }, true), null],
  ['an array id', callTyped({ s: 'x' }, [1]), null],
  ['an invalid id and no jsonrpc', (() => { const m = callTyped({ s: 'x' }, null); delete m.jsonrpc; return m; })(), null],
  ['method a number, with a valid id', { jsonrpc: '2.0', id: 6, method: 5 }, 6],
  ['no method, with a valid id', { jsonrpc: '2.0', id: 'm-1' }, 'm-1'],
  ['no id and no jsonrpc (not a valid notification)', (() => { const m = callTyped({ s: 'x' }); delete m.jsonrpc; delete m.id; return m; })(), null],
  ['no id and method a number', { jsonrpc: '2.0', method: 5 }, null],
]) {
  test(`a request with ${what} is -32600 with id ${JSON.stringify(id)}, and no tool runs`, T, async (t) => {
    const { replies, calls } = await exchange(t, message);
    oneError(replies, id, -32600, what);
    assert.equal(calls.length, 0, 'the tool did not run');
  });
}

for (const line of ['[]', '5', '"x"', 'null', 'true', '[{"jsonrpc":"2.0","id":1,"method":"ping"}]']) {
  test(`a message that is not a JSON object (${line}) is -32600 with id null`, T, async (t) => {
    const { replies } = await exchange(t, line);
    oneError(replies, null, -32600, line);
  });
}

test('a valid notification gets no reply, whatever the method', T, async (t) => {
  for (const message of [
    { jsonrpc: '2.0', method: 'tools/call', params: { name: 'typed', arguments: { s: 'x' } } },
    { jsonrpc: '2.0', method: 'tools/call', params: { name: 'typed', arguments: { s: 5 } } },
    { jsonrpc: '2.0', method: 'initialize', params: { protocolVersion: 'unsupported' } },
    { jsonrpc: '2.0', method: 'ping' },
    { jsonrpc: '2.0', method: 'nope/unknown' },
  ]) {
    const { replies } = await exchange(t, message);
    assert.deepEqual(replies, [], `no reply to ${JSON.stringify(message)}`);
  }
});

for (const [what, message] of [
  ['ping with params an array', { jsonrpc: '2.0', id: 7, method: 'ping', params: [] }],
  ['ping with params a string', { jsonrpc: '2.0', id: 7, method: 'ping', params: 'x' }],
  ['tools/list with params null', { jsonrpc: '2.0', id: 7, method: 'tools/list', params: null }],
  ['tools/call with params an array', { jsonrpc: '2.0', id: 7, method: 'tools/call', params: [{ name: 'typed' }] }],
  ['tools/call with params null', { jsonrpc: '2.0', id: 7, method: 'tools/call', params: null }],
]) {
  test(`${what} is -32602`, T, async (t) => {
    const { replies, calls } = await exchange(t, message);
    oneError(replies, 7, -32602, what);
    assert.equal(calls.length, 0);
  });
}

for (const [what, name] of [
  ['a number', 5],
  ['null', null],
  ['an object with a non-callable toString', { toString: 1 }],
  ['an object', { name: 'typed' }],
]) {
  test(`tools/call with a name that is ${what} is -32602, and the server goes on`, T, async (t) => {
    const { replies, calls, client } = await exchange(t, { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name, arguments: { s: 'x' } } });
    oneError(replies, 8, -32602, what);
    assert.equal(calls.length, 0);
    assert.deepEqual((await client.request('ping', undefined, { id: 'later' })).result, {});
  });
}

test('tools/call with no name is -32602', T, async (t) => {
  const { replies } = await exchange(t, { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { arguments: {} } });
  oneError(replies, 8, -32602, 'no name');
});

for (const args of [[], ['x'], 'x', 5, true, null]) {
  test(`tools/call with arguments ${JSON.stringify(args)} (not an object) is -32602, and the tool does not run`, T, async (t) => {
    for (const name of ['typed', 'free']) {
      const { replies, calls } = await exchange(t, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } });
      oneError(replies, 9, -32602, `${name} ${JSON.stringify(args)}`);
      assert.equal(calls.length, 0, name);
    }
  });
}

for (const [what, args] of [
  ['a missing required property', {}],
  ['a string property given a number', { s: 5 }],
  ['a string property given an array', { s: ['ARG-SECRET-1'] }],
  ['a boolean property given a string', { s: 'x', b: 'ARG-SECRET-3' }],
  ['a boolean property given 0', { s: 'x', b: 0 }],
  ['an integer property given 1.5', { s: 'x', i: 1.5 }],
  ['an integer property given a string', { s: 'x', i: '1' }],
  ['a number property given a string', { s: 'x', n: '2.5' }],
  ['a number property given null', { s: 'x', n: null }],
  ['a value outside the enum', { s: 'x', e: 'ARG-SECRET-2' }],
  ['an enum property given a number', { s: 'x', e: 5 }],
]) {
  test(`tools/call with ${what} is -32602, the tool does not run, and the error quotes no value`, T, async (t) => {
    const { replies, calls } = await exchange(t, callTyped(args, 10));
    const reply = oneError(replies, 10, -32602, what);
    assert.equal(calls.length, 0, 'the tool did not run');
    assert.ok(!JSON.stringify(reply.error).includes('ARG-SECRET'), `no argument value in the error: ${JSON.stringify(reply.error)}`);
  });
}

test('arguments that fit the schema run the tool; undeclared properties are allowed', T, async (t) => {
  const tools = typed();
  const { client } = serve(t, tools.tools);
  const args = { s: 'x', b: false, i: 3, n: 2.5, e: 'add', extra: { any: ['thing'] } };
  const reply = await client.request('tools/call', { name: 'typed', arguments: args });
  assert.deepEqual(reply.result, { content: [{ type: 'text', text: 'ran' }], isError: false });
  const whole = await client.request('tools/call', { name: 'typed', arguments: { s: 'y', i: 4, n: 7 } });
  assert.equal(whole.result?.content?.[0]?.text, 'ran', 'whole numbers are numbers and integers');
  const none = await client.request('tools/call', { name: 'free' });
  assert.equal(none.result?.content?.[0]?.text, 'ran free', 'arguments may be absent');
  assert.equal(tools.calls.length, 3);
  assert.deepEqual(tools.calls[0], args);
});

for (const [what, call] of [
  ['returns a text that cannot be made a string', async () => ({ text: Object.create(null) })],
  ['throws a value whose message cannot be read', async () => {
    throw Object.defineProperty({}, 'message', { get() { throw new Error('no message'); } });
  }],
]) {
  test(`a request with a valid id whose tool ${what} still gets exactly one reply (-32603 if an error)`, T, async (t) => {
    const tools = { calls: [], tools: [{ name: 'odd', description: 'Fails oddly.', inputSchema: { type: 'object', properties: {} }, call }] };
    const { replies } = await exchange(t, { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'odd', arguments: {} } }, tools);
    assert.equal(replies.length, 1, `exactly one reply, got ${JSON.stringify(replies)}`);
    assert.equal(replies[0].id, 11);
    if (replies[0].error) assert.equal(replies[0].error.code, -32603);
    else assert.equal(replies[0].result?.isError, true, 'a result says it is an error');
  });
}

for (const version of ['2025-06-18', '2025-03-26', '2024-11-05']) {
  test(`initialize with the supported version ${version} answers it as is`, T, async (t) => {
    const { client } = serve(t);
    const reply = await client.request('initialize', { protocolVersion: version, capabilities: {} });
    assert.equal(reply.result.protocolVersion, version);
  });
}

for (const version of ['unsupported', '2099-01-01', '2024-10-07', 5, null]) {
  test(`initialize with ${JSON.stringify(version)} answers 2025-06-18`, T, async (t) => {
    const { client } = serve(t);
    const reply = await client.request('initialize', { protocolVersion: version, capabilities: {} });
    assert.equal(reply.result.protocolVersion, '2025-06-18');
  });
}

// ============================================================ the test client

test('a timeout error of the test client names the method and id, never the output so far', T, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] }); // the client's reply timeout runs on the test's clock
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 100 });
  output.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'earlier', result: { content: [{ type: 'text', text: 'NOTICE-BODY-zebra-41' }] } })}\n`);
  await settle(t);
  assert.equal(client.messages.length, 1, 'set-up: the earlier output is at the client');
  const pending = client.request('tools/call', { name: 'inbox' }, { id: 3 });
  let failed = false;
  pending.catch(() => { failed = true; });
  await settle(t); // runs the client's timer
  assert.ok(failed, 'the request timed out');
  await assert.rejects(pending, (e) => {
    assert.ok(!e.message.includes('NOTICE-BODY'), `no output text in the error: ${e.message}`);
    assert.match(e.message, /tools\/call/);
    assert.match(e.message, /\b3\b/);
    return true;
  });
  input.end();
  output.end();
});
