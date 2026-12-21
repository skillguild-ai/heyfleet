// A stdio MCP server with tools only (issue 14): newline-delimited JSON-RPC
// 2.0, one JSON object per line, over an input and an output stream. Node
// built-ins only. Nothing but JSON-RPC replies is written to the output, so
// stdout stays clean for the harness.

import readline from 'node:readline';

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL = SUPPORTED_PROTOCOLS[0];
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = (id) => typeof id === 'string' || Number.isInteger(id);

const TYPE_CHECKS = {
  string: (value) => typeof value === 'string',
  boolean: (value) => typeof value === 'boolean',
  integer: (value) => Number.isInteger(value),
  number: (value) => typeof value === 'number' && Number.isFinite(value),
  object: isObject,
  array: Array.isArray,
};

// Checks arguments against a tool's inputSchema: declared property types,
// enums and required properties. Undeclared properties are allowed. The
// answer names the property, never its value.
function argumentProblem(schema, args) {
  const properties = isObject(schema?.properties) ? schema.properties : {};
  for (const name of Array.isArray(schema?.required) ? schema.required : []) {
    if (!Object.hasOwn(args, name)) return `missing required argument ${name}`;
  }
  for (const [name, rule] of Object.entries(properties)) {
    if (!Object.hasOwn(args, name) || !isObject(rule)) continue;
    const value = args[name];
    const check = TYPE_CHECKS[rule.type];
    if (check && !check(value)) return `argument ${name} must be of type ${rule.type}`;
    if (Array.isArray(rule.enum) && !rule.enum.includes(value)) return `argument ${name} is not one of the allowed values`;
  }
  return null;
}

export function serveMcp({ input, output, server, tools = [], onInputEnd } = {}) {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const send = (message) => output.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const fail = (id, code, message) => send({ id, error: { code, message } });

  async function callTool(id, params) {
    const tool = typeof params.name === 'string' && byName.has(params.name) ? byName.get(params.name) : null;
    if (!tool) return fail(id, INVALID_PARAMS, 'unknown tool');
    if (Object.hasOwn(params, 'arguments') && !isObject(params.arguments)) {
      return fail(id, INVALID_PARAMS, 'arguments must be an object');
    }
    const args = params.arguments ?? {};
    const problem = argumentProblem(tool.inputSchema, args);
    if (problem) return fail(id, INVALID_PARAMS, `invalid arguments: ${problem}`);
    let text;
    let isError;
    try {
      ({ text, isError = false } = await tool.call(args));
    } catch (error) {
      text = `error: ${error?.message ?? String(error)}`;
      isError = true;
    }
    return send({ id, result: { content: [{ type: 'text', text: String(text) }], isError: Boolean(isError) } });
  }

  async function answer(id, method, params) {
    switch (method) {
      case 'initialize': {
        const asked = params.protocolVersion;
        return send({
          id,
          result: {
            protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : DEFAULT_PROTOCOL,
            capabilities: { tools: {} },
            serverInfo: server,
          },
        });
      }
      case 'ping':
        return send({ id, result: {} });
      case 'tools/list':
        return send({
          id,
          result: { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) },
        });
      case 'tools/call':
        return callTool(id, params);
      default:
        return fail(id, METHOD_NOT_FOUND, 'unknown method');
    }
  }

  async function handle(request) {
    const hasId = Object.hasOwn(request, 'id');
    const id = hasId && validId(request.id) ? request.id : null;
    if ((hasId && id === null) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return fail(id, INVALID_REQUEST, 'invalid request');
    }
    if (!hasId) return; // a valid notification (notifications/initialized and the like): no reply
    if (Object.hasOwn(request, 'params') && !isObject(request.params)) {
      return fail(id, INVALID_PARAMS, 'params must be an object');
    }
    try {
      await answer(id, request.method, request.params ?? {});
    } catch {
      // A request with a valid id always gets exactly one reply.
      fail(id, INTERNAL_ERROR, 'internal error');
    }
  }

  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  const busy = new Set();
  lines.on('line', (line) => {
    if (line.trim() === '') return;
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      fail(null, PARSE_ERROR, 'parse error');
      return;
    }
    if (request === null || typeof request !== 'object' || Array.isArray(request)) {
      fail(null, INVALID_REQUEST, 'invalid request');
      return;
    }
    const work = handle(request).catch(() => {});
    busy.add(work);
    work.finally(() => busy.delete(work));
  });
  const closed = new Promise((resolve) => {
    lines.on('close', async () => {
      try {
        onInputEnd?.();
      } catch {
        // a failing callback stops nothing
      }
      await Promise.allSettled([...busy]);
      resolve();
    });
  });
  return { closed };
}
