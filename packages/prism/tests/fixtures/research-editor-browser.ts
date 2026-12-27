import { resolve } from 'node:path';
import type { Page } from '@playwright/test';
import type { ResearchEditTransport, ResearchNotificationLink } from '../../src/components/research-editor/index.js';

// Intercept HTTP assets inside Playwright. The loopback origin provides a secure
// context for WebCrypto and permits the optional, local Netron WebSocket.
const editorOrigin = (port?: number) => (port ? `http://127.0.0.1:${port}/` : 'https://editor.invalid/');

// These globals are supplied by the in-memory entry and Playwright's page bindings.
declare const ui: Pick<
  typeof import('../../src/components/research-editor/index.js'),
  'CollaborativeResearchEditor' | 'ResearchCollaboration' | 'openResearchDraft' | 'createNetronResearchTransport'
> & {
  TestWrapper: typeof import('./test-utils.js').TestWrapper;
  WebSocketClient: typeof import('@omnitron-dev/netron-browser/client/websocket').WebSocketClient;
  createRoot: typeof import('react-dom/client').createRoot;
  createElement: typeof import('react').createElement;
};
declare const getEditableDocument: ResearchEditTransport['getEditableDocument'];
declare const readLiveEdits: ResearchEditTransport['readLiveEdits'];
declare const saveLiveEdit: ResearchEditTransport['saveLiveEdit'];

// Use the real component, styles, TipTap and IndexedDB. No dev server,
// writes to dist or external requests. The optional diagram and formula editors stay lazy.
async function editorFiles(origin: string) {
  const { build } = await import('vite');
  const entry = resolve(import.meta.dirname, 'visual-entry.ts');
  const files = new Map<string, { body: string | Buffer; contentType: string }>();
  const result = await build({
    configFile: false,
    publicDir: false,
    logLevel: 'error',
    resolve: {
      alias: {
        '@omnitron-dev/netron-browser/middleware': resolve(
          import.meta.dirname,
          '../../../netron-browser/src/middleware/index.ts'
        ),
        '@omnitron-dev/netron-browser/client/websocket': resolve(
          import.meta.dirname,
          '../../../netron-browser/src/client/ws-client.ts'
        ),
        '@omnitron-dev/common': resolve(import.meta.dirname, '../../../common/src/index.ts'),
      },
    },
    plugins: [
      {
        name: 'visual-editor-test',
        resolveId(id) {
          if (id === entry) return id;
        },
        load(id) {
          if (id !== entry) return;
          return `
          import { createElement } from 'react';
          import { TestWrapper } from './test-utils.js';
          import { createRoot } from 'react-dom/client';
          import { WebSocketClient } from '@omnitron-dev/netron-browser/client/websocket';
          import { CollaborativeResearchEditor, ResearchCollaboration, openResearchDraft, createNetronResearchTransport } from '../../src/components/research-editor/index.js';
          globalThis.ui = { WebSocketClient, createNetronResearchTransport, TestWrapper, createElement, createRoot, CollaborativeResearchEditor, ResearchCollaboration, openResearchDraft };
        `;
        },
      },
    ],
    build: {
      write: false,
      emptyOutDir: false,
      minify: false,
      cssCodeSplit: false,
      target: 'esnext',
      rolldownOptions: { input: entry, external: ['mermaid'] },
    },
  });
  if (Array.isArray(result) || !('output' in result)) throw Error('Expected one in-memory browser build');
  let html = '<!doctype html><meta charset="utf-8"><main></main>';
  for (const file of result.output) {
    if (file.type === 'chunk') {
      files.set(origin + file.fileName, { body: file.code, contentType: 'text/javascript' });
      if (file.isEntry) html += `<script type="module" src="/${file.fileName}"></script>`;
    } else if (file.fileName.endsWith('.css')) {
      files.set(origin + file.fileName, { body: Buffer.from(file.source), contentType: 'text/css' });
      html += `<link rel="stylesheet" href="/${file.fileName}">`;
    }
  }
  files.set(origin, { body: html, contentType: 'text/html' });
  return files;
}

export async function launchResearchBrowser(port?: number) {
  const { chromium } = await import('@playwright/test');
  const files = await editorFiles(editorOrigin(port));
  const browser = await chromium.launch({ executablePath: process.env.PRISM_CHROMIUM_PATH });
  return {
    close: () => browser.close(),
    async newContext(options?: { colorScheme?: 'light' | 'dark' }) {
      const context = await browser.newContext({ ...options, serviceWorkers: 'block' });
      // Playwright fulfills the HTML without a network hop, so Chromium
      // cannot infer its address space. Grant only this temporary origin.
      if (port !== undefined) await context.grantPermissions(['local-network-access'], { origin: editorOrigin(port) });
      context.setDefaultTimeout(4_000);
      await context.route('**/*', (route) => {
        const file = files.get(route.request().url());
        return file ? route.fulfill(file) : route.abort();
      });
      return context;
    },
  };
}

type EditorOptions = { docId: string; userId: string; routeNotifications?: boolean } & (
  { port: number; corpusId: string; offline?: never } | { port?: never; corpusId?: never; offline?: boolean }
);

export async function mount(page: Page, editor: EditorOptions, surface = field(page)) {
  if (page.url() === 'about:blank') await page.goto(editorOrigin(editor.port));
  await page.evaluate(async ({ docId, userId, corpusId = 'library', port, offline, routeNotifications }) => {
    const draftStore = await ui.openResearchDraft({ userId, corpusId, docId, slotId: 'editor' });
    const transport: ResearchEditTransport =
      port === undefined
        ? {
            getEditableDocument,
            readLiveEdits,
            saveLiveEdit,
            watch(_doc, signal) {
              Object.assign(globalThis, { notifyEditor: signal });
              signal(offline ? 'disconnected' : 'ready');
              return {
                close() {
                  Object.assign(globalThis, { notifyEditor: undefined });
                },
                reconnect: () => signal('ready'),
              };
            },
          }
        : ui.createNetronResearchTransport(
            new ui.WebSocketClient({
              url: 'ws://127.0.0.1:' + port,
              enableServiceDiscovery: true,
              reconnect: false,
              timeout: 3_000,
            }),
            {
              authorize: async (socket) => {
                const auth = await socket.runTask<{ success: boolean }>('authenticate', { token: userId });
                if (!auth.success) throw Object.assign(Error('Access ended'), { status: 401 });
              },
            }
          );
    const session = new ui.ResearchCollaboration({ docId, draftStore, transport });
    const mode = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    const root = ui.createRoot(document.querySelector('main')!);
    function route(notification?: ResearchNotificationLink) {
      const children = ui.createElement(ui.CollaborativeResearchEditor, {
        session: notification ? new ui.ResearchCollaboration({ docId: notification.docId, transport }) : session,
        onOpenDocument: routeNotifications ? route : undefined,
        notification,
      });
      root.render(ui.createElement(ui.TestWrapper, { mode, children }));
    }
    route();
  }, editor);
  await surface.waitFor();
}

export const field = (page: Page) => page.getByRole('textbox', { name: 'Research document' });
export async function insert(page: Page, side: 'start' | 'end', text: string) {
  const editor = field(page);
  await editor.press('ControlOrMeta+a');
  await editor.press(side === 'start' ? 'ArrowLeft' : 'ArrowRight');
  await page.keyboard.insertText(text);
}
