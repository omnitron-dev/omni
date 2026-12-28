import { InMemoryTransport, LATEST_PROTOCOL_VERSION, McpServer, ResourceTemplate } from '@modelcontextprotocol/server';
import { expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { createLumenMcpServer, registerLumenMcp, type LumenMcpCorpus } from '../src/mcp/index.js';

const identity = { name: 'reference-library', version: '1.0.0' };
const path = 'guides/Том 1.md';
const markdown = '# Introduction\n\nSelected edition.';
const uri = 'lumen://corpus/guides/' + encodeURIComponent('Том 1.md');

function projection() {
  return {
    resourcePaths: [path, 'unavailable.md'],
    getDocument: vi.fn(async (key: string) => key === path ? markdown : null),
    search: vi.fn(async () => []),
  } satisfies LumenMcpCorpus;
}

// Exercise the SDK's dispatch and schema conversion without a socket or a client dependency.
async function connect(server: McpServer) {
  const [client, transport] = InMemoryTransport.createLinkedPair();
  onTestFinished(() => server.close());
  await server.connect(transport);
  await client.start();
  let sequence = 0;
  function request(method: string, params: Record<string, unknown> = {}) {
    const id = ++sequence;
    return new Promise<unknown>((resolve, reject) => {
      client.onmessage = message => {
        if (!('id' in message) || message.id !== id) return;
        if ('result' in message) resolve(message.result);
        if ('error' in message) reject(new Error(message.error.message));
      };
      void client.send({ jsonrpc: '2.0', id, method, params }).catch(reject);
    });
  }
  const initialization = await request('initialize', {
    protocolVersion: LATEST_PROTOCOL_VERSION, clientInfo: { name: 'reader', version: '1' }, capabilities: {},
  });
  expect(initialization).toMatchObject({ serverInfo: identity });
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return {
    request,
    call: (name: string, args: Record<string, unknown>) => request('tools/call', { name, arguments: args }),
  };
}

function addTableTool(server: McpServer) {
  server.registerTool('row_count', {
    inputSchema: z.strictObject({ rows: z.array(z.strictObject({ id: z.string(), left: z.string(), right: z.string() })) }),
  }, ({ rows }) => ({ content: [{ type: 'text', text: String(rows.length) }] }));
}

const objectSchemas = {
  search_corpus: z.object({
    query: z.string().trim().min(1).max(4096), limit: z.number().int().min(1).max(100).optional(),
  }).strict(),
  get_document: z.object({ path: z.string().min(1).max(4096) }).strict(),
  lumen_inspect_ast: z.object({ docId: z.string().min(1).max(4096) }).strict(),
};

it('preserves application handlers and the original tool schemas, projected paths and AST', async () => {
  const corpus = projection();
  const host = new McpServer(identity, { maxToolInputElements: 2049 });
  addTableTool(host);
  host.registerResource('about', 'app://library/about', {}, url => ({
    contents: [{ uri: url.href, text: 'About this edition' }],
  }));
  expect(registerLumenMcp(host, corpus)).toBe(host);
  host.registerTool('status', {}, () => ({ content: [{ type: 'text', text: 'ok' }] }));
  const { request, call } = await connect(host);
  const listed = z.object({ tools: z.array(z.object({ name: z.string(), inputSchema: z.unknown() })) })
    .parse(await request('tools/list'));
  expect(listed.tools.map(t => t.name)).toEqual(['row_count', ...Object.keys(objectSchemas), 'status']);
  for (const [name, schema] of Object.entries(objectSchemas)) {
    expect(listed.tools.find(t => t.name === name)?.inputSchema).toEqual(z.toJSONSchema(schema, { io: 'input' }));
  }
  const rows = Array.from({ length: 512 }, (_, i) => ({ id: String(i), left: 'x', right: 'y' }));
  // One object member + 512 array items + 3 members per row = 2049.
  expect(await call('row_count', { rows })).toMatchObject({ content: [{ text: '512' }] });
  expect(await call('row_count', { rows: [...rows, rows[0]] })).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining('maximum of 2049 elements') }],
  });
  expect(await call('status', {})).toMatchObject({ content: [{ text: 'ok' }] });
  expect(await call('search_corpus', { query: '  topic  ', limit: 100 })).toMatchObject({ structuredContent: { results: [] } });
  expect(corpus.search).toHaveBeenCalledWith('topic', { limit: 100 });
  expect(await call('get_document', { path })).toMatchObject({ structuredContent: { path, content: markdown } });
  expect(await call('lumen_inspect_ast', { docId: path })).toMatchObject({ structuredContent: { type: 'doc', docId: path } });
  expect(await request('resources/list')).toMatchObject({ resources: [{ name: 'about' }, { name: path, uri }] });
  expect(await request('resources/read', { uri })).toMatchObject({ contents: [{ text: markdown }] });
  expect(await request('resources/read', { uri: 'app://library/about' })).toMatchObject({ contents: [{ text: 'About this edition' }] });
  await expect(request('resources/read', { uri: 'lumen://corpus/unavailable.md' })).rejects.toThrow(/Document not found/);
});

it.each([4096, Infinity, undefined])('checks every built-in before parsing when the host budget is %s', async maximum => {
  const corpus = projection();
  const host = new McpServer(identity, { maxToolInputElements: maximum });
  const { call } = await connect(registerLumenMcp(host, corpus));
  const error = 'maximum of 128 elements';
  const branches = Array.from({ length: 42 }, () => ({ x: null, y: 1 }));
  for (const [name, field] of [['search_corpus', 'query'], ['get_document', 'path'], ['lumen_inspect_ast', 'docId']] as const) {
    // Two top-level members, 42 array items and 84 members = 128.
    const atLimit = { [field]: 'text', extra: branches };
    expect(await call(name, atLimit)).toMatchObject({
      isError: true, content: [{ text: expect.stringMatching(/Unrecognized key/) }],
    });
    expect(await call(name, { ...atLimit, more: 0 })).toMatchObject({
      isError: true, content: [{ text: expect.stringContaining(error) }],
    });
    for (const invalid of ['', 'x'.repeat(4097)]) {
      expect(await call(name, { [field]: invalid })).toMatchObject({ isError: true });
    }
    expect(await call(name, { [field]: 'x', roles: ['reader'] })).toMatchObject({ isError: true });
  }
  let nested: unknown = 0;
  for (let i = 0; i < 127; i++) nested = i % 2 ? [nested] : { nested };
  expect(await call('search_corpus', { query: nested })).toMatchObject({
    isError: true, content: [{ text: expect.not.stringContaining(error) }],
  });
  expect(await call('search_corpus', { query: [nested] })).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining(error) }],
  });
  for (const limit of [0, 1.5, 101]) expect(await call('search_corpus', { query: 'a', limit })).toMatchObject({ isError: true });
  expect(await call('search_corpus', { query: '   ' })).toMatchObject({ isError: true });
  expect(corpus.search).not.toHaveBeenCalled();
  expect(corpus.getDocument).not.toHaveBeenCalled();
});

it('respects a lower host limit and keeps the standalone server limit for later tools', async () => {
  const corpus = projection();
  const host = new McpServer(identity, { maxToolInputElements: 1 });
  const { call } = await connect(registerLumenMcp(host, corpus));
  expect(await call('search_corpus', { query: 'one', limit: 1 })).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining('maximum of 1 elements') }],
  });
  expect(corpus.search).not.toHaveBeenCalled();
  expect(await call('search_corpus', { query: 'one' })).toMatchObject({ structuredContent: { results: [] } });
  const standalone = createLumenMcpServer(corpus, identity);
  addTableTool(standalone);
  const client = await connect(standalone);
  const rows = Array.from({ length: 32 }, () => ({ id: '1', left: 'x', right: 'y' }));
  expect(await client.call('row_count', { rows })).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining('maximum of 128 elements') }],
  });
});

it.each(Object.keys(objectSchemas))('restores application tools after a name conflict on %s', async name => {
  const host = new McpServer(identity);
  host.registerTool(name, {}, () => ({ content: [{ type: 'text', text: 'application' }] }));
  const before = structuredClone(host.server.getCapabilities());
  expect(() => registerLumenMcp(host, projection())).toThrow(/already registered/);
  expect(host.server.getCapabilities()).toEqual(before);
  const { request, call } = await connect(host);
  expect(await request('tools/list')).toMatchObject({ tools: [{ name }] });
  expect(await call(name, {})).toMatchObject({ content: [{ text: 'application' }] });
});

it.each([true, false])('restores existing resource templates on conflict, existing tools: %s', async withTools => {
  const host = new McpServer(identity);
  if (withTools) addTableTool(host);
  host.registerResource('corpus', new ResourceTemplate('app://library/{section}', { list: undefined }), {}, url => ({
    contents: [{ uri: url.href, text: 'application' }],
  }));
  const before = structuredClone(host.server.getCapabilities());
  expect(() => registerLumenMcp(host, projection())).toThrow(/already registered/);
  expect(host.server.getCapabilities()).toEqual(before);
  const { request } = await connect(host);
  if (withTools) expect(await request('tools/list')).toMatchObject({ tools: [{ name: 'row_count' }] });
  expect(await request('resources/read', { uri: 'app://library/preface' })).toMatchObject({ contents: [{ text: 'application' }] });
});

it('rejects replacement of the admitted corpus or registration after connect', async () => {
  const original = projection();
  const second = projection();
  const host = createLumenMcpServer(original, identity);
  expect(() => registerLumenMcp(host, second)).toThrow(/already registered/);
  const { call } = await connect(host);
  expect(() => registerLumenMcp(host, second)).toThrow(/before connecting/);
  await call('get_document', { path });
  expect(original.getDocument).toHaveBeenCalledOnce();
  expect(second.getDocument).not.toHaveBeenCalled();
});
