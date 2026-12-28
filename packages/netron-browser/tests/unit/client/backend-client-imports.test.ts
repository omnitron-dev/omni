// @vitest-environment node
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import { BackendClient } from '../../../src/client/backend-client.js';
import { MultiBackendClient } from '../../../src/client/multi-backend-client.js';
import { BackendClient as SharedBackend, MultiBackendClient as SharedRouter, HttpClient, WebSocketClient } from '../../../src/client/index.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('keeps both transport implementations out of the static backend module graph', () => {
  const visited = new Set<string>();
  const visit = (file: string) => {
    if (visited.has(file)) return;
    visited.add(file);
    const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    const source = ts.createSourceFile(file, outputText, ts.ScriptTarget.ES2022);
    for (const node of source.statements) {
      if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue;
      const specifier = node.moduleSpecifier;
      if (!specifier || !ts.isStringLiteral(specifier)) continue;
      if (specifier.text.startsWith('.')) visit(resolve(dirname(file), specifier.text.replace(/\.js$/, '.ts')));
    }
  };
  const root = resolve(import.meta.dirname, '../../../src/client');
  visit(resolve(root, 'backend-client.ts'));
  visit(resolve(root, 'multi-backend-client.ts'));
  expect(visited.has(resolve(root, 'http-client.ts'))).toBe(false);
  expect(visited.has(resolve(root, 'ws-client.ts'))).toBe(false);
  expect(BackendClient).toBe(SharedBackend);
  expect(MultiBackendClient).toBe(SharedRouter);
});

it.each(['http', 'websocket'] as const)('shares one %s transport across concurrent first calls', async (transport) => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected network request')));
  const http = vi.spyOn(HttpClient.prototype, 'invoke').mockResolvedValue(undefined);
  const ws = vi.spyOn(WebSocketClient.prototype, 'invoke').mockResolvedValue(undefined);
  const backend = new BackendClient({
    name: 'test',
    config: { path: '/rpc', transport },
    baseUrl: 'https://example.invalid',
  });
  expect(backend.getClient()).toBeNull();
  await Promise.all(Array.from({ length: 8 }, () => backend.invoke('items', 'list')));
  expect(backend.getClient()).toBeInstanceOf(transport === 'http' ? HttpClient : WebSocketClient);
  const clients = transport === 'http' ? http.mock.contexts : ws.mock.contexts;
  expect(clients).toHaveLength(8);
  expect(new Set(clients).size).toBe(1);
  expect(clients[0]).toBe(backend.getClient());
});
