import { McpServer, ResourceTemplate, ResourceNotFoundError, type CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { parseDocument } from '../compiler/parser.js';

export const MCP_RESOURCE_URI_PREFIX = 'lumen://corpus/';
const maxToolInputElements = 128;

export interface LumenMcpSearchResult {
  documentId: string;
  title: string;
  path: string;
  snippet: string;
  score: number;
}

/** Callers supply an already admitted projection; this adapter grants no access. */
export interface LumenMcpCorpus {
  search(query: string, options: { limit?: number }): Promise<LumenMcpSearchResult[]>;
  getDocument(path: string): Promise<string | null>;
  /** Candidate corpus-relative paths. Every listed resource is checked by getDocument. */
  resourcePaths: readonly string[];
}

function toolResult(result: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
}

// Match the SDK's combined count of object members and array items. Bound
// the work queue as well as the walk, even for deeply nested invalid inputs.
function withinInputLimit(input: unknown): boolean {
  let remaining = maxToolInputElements;
  const pending = [input];
  while (pending.length) {
    const value = pending.pop();
    if (value === null || typeof value !== 'object') continue;
    if (Array.isArray(value)) {
      if (value.length > remaining) return false;
      remaining -= value.length;
      for (const item of value) pending.push(item);
    } else {
      const record = value as Record<string, unknown>;
      for (const key in record) {
        if (!Object.hasOwn(record, key)) continue;
        if (--remaining < 0) return false;
        pending.push(record[key]);
      }
    }
  }
  return true;
}

// The host SDK checks its own limit first. Check the Lumen limit before
// strict object parsing, retaining each tool's original discovery schema.
function bounded<S extends z.ZodObject>(schema: S) {
  return z.preprocess((input, context) => {
    if (withinInputLimit(input)) return input;
    context.addIssue({ code: 'custom', message: `arguments contain more than the maximum of ${maxToolInputElements} elements` });
    return z.NEVER;
  }, schema);
}

type Registrations = Array<{ remove(): void }>;

function registerTools(server: McpServer, corpus: LumenMcpCorpus, registrations: Registrations) {
  registrations.push(server.registerTool('search_corpus', {
    description: 'Search the documents available in this corpus projection.',
    inputSchema: bounded(z.object({ query: z.string().trim().min(1).max(4096), limit: z.number().int().min(1).max(100).optional() }).strict()),
  }, async ({ query, limit }) => toolResult({ results: await corpus.search(query, { limit }) })));
  registrations.push(server.registerTool('get_document', {
    description: 'Read a projected document by corpus-relative path.',
    inputSchema: bounded(z.object({ path: z.string().min(1).max(4096) }).strict()),
  }, async ({ path }) => toolResult({ path, content: await corpus.getDocument(path) })));
  registrations.push(server.registerTool('lumen_inspect_ast', {
    description: 'Inspect the parsed document projection. docId is its corpus-relative path.',
    inputSchema: bounded(z.object({ docId: z.string().min(1).max(4096) }).strict()),
  }, async ({ docId }) => {
    const content = await corpus.getDocument(docId);
    if (content === null) throw new ResourceNotFoundError('Document not found');
    const ast = await parseDocument(content, docId);
    return toolResult({ type: 'doc', docId, frontmatter: ast.frontmatter, content: ast.children, toc: ast.toc });
  }));
}

function registerCorpus(server: McpServer, corpus: LumenMcpCorpus) {
  return server.registerResource('corpus', new ResourceTemplate(`${MCP_RESOURCE_URI_PREFIX}{+path}`, {
    list: async () => {
      const resources: Array<{ uri: string; name: string; mimeType: string }> = [];
      for (const path of corpus.resourcePaths) {
        if (await corpus.getDocument(path) !== null) {
          resources.push({ uri: MCP_RESOURCE_URI_PREFIX + path.split('/').map(encodeURIComponent).join('/'),
            name: path, mimeType: 'text/markdown' });
        }
      }
      return { resources };
    },
  }), { mimeType: 'text/markdown' }, async (uri) => {
    const path = decodeURIComponent(uri.href.slice(MCP_RESOURCE_URI_PREFIX.length));
    const text = await corpus.getDocument(path);
    if (text === null) throw new ResourceNotFoundError('Document not found');
    return { contents: [{ uri: uri.href, mimeType: 'text/markdown', text }] };
  });
}

/** Compose one admitted projection with an application-owned McpServer before connect(). */
export function registerLumenMcp(server: McpServer, corpus: LumenMcpCorpus): McpServer {
  if (server.isConnected()) throw new Error('Register Lumen before connecting the MCP server');
  const { tools, resources } = server.server.getCapabilities();
  // The SDK retains advertised capabilities after removing the last entry.
  // Resolve names in existing groups before introducing a new capability.
  const resourceFirst = resources && !tools;
  const registrations: Registrations = [];
  try {
    if (resourceFirst) registrations.push(registerCorpus(server, corpus));
    registerTools(server, corpus, registrations);
    if (!resourceFirst) registrations.push(registerCorpus(server, corpus));
    return server;
  } catch (error) {
    for (const entry of registrations.reverse()) entry.remove();
    throw error;
  }
}

/** Node-only external protocol adapter, isolated from the AST root and browser entry. */
export function createLumenMcpServer(corpus: LumenMcpCorpus, identity: { name: string; version: string }): McpServer {
  return registerLumenMcp(new McpServer(identity, { maxToolInputElements }), corpus);
}
