// @vitest-environment node
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ResearchDraft, ResearchDraftStore } from './drafts.js';

// All requests are intercepted. Only the local draft modules and range validation are served.
declare const drafts: typeof import('./drafts.js');
declare const slot: ResearchDraftStore;

const origin = 'https://drafts.invalid/';
const scope = { userId: 'Ada', corpusId: 'notes', docId: 'part/one.md', slotId: 'tab A' };
const content = 'Before 😀\r\n';
const hash = createHash('sha256').update(content).digest('hex');
const draft: ResearchDraft = {
  base: { revision: 3, content, hash },
  draft: 'After 😀\r\n',
  queue: [{ from: 0, to: 6, patch: 'After', operationId: 'op.1' }],
  sent: 'op.1',
  review: 'conflict',
  merged: 'In progress…',
};

function restore(page: Page, key = scope) {
  return page.evaluate(async (key) => {
    const store = await drafts.openResearchDraft(key);
    Object.assign(globalThis, { slot: store });
    return store.load();
  }, key);
}

describe.runIf(process.env.PRISM_CHROMIUM_PATH)('native research draft transactions', () => {
  let browser: Browser;
  let context: BrowserContext;
  let first: Page;
  const files = new Map<string, string>();

  beforeAll(async () => {
    const { chromium } = await import('@playwright/test');
    for (const name of ['drafts', 'draft-snapshot', 'formula-source', '../research/changes']) {
      files.set(
        new URL(name + '.js', origin).href,
        stripTypeScriptTypes(await readFile(new URL('./' + name + '.ts', import.meta.url), 'utf8'))
      );
    }
    browser = await chromium.launch({ executablePath: process.env.PRISM_CHROMIUM_PATH });
  });

  beforeEach(async () => {
    context = await browser.newContext({ serviceWorkers: 'block' });
    await context.route('**/*', (route) => {
      const url = route.request().url();
      if (url === origin)
        return route.fulfill({
          contentType: 'text/html',
          body: '<script type="module">import * as drafts from "./drafts.js"; globalThis.drafts = drafts;</script>',
        });
      const body = files.get(url);
      return body ? route.fulfill({ contentType: 'text/javascript', body }) : route.abort();
    });
    first = await context.newPage();
    await first.goto(origin);
    expect(await restore(first)).toBeUndefined();
    await first.evaluate((draft) => slot.save(draft), draft);
  });

  afterEach(async () => {
    await context?.close();
  });
  afterAll(async () => {
    await browser?.close();
  });

  it('recovers a lost acknowledgement and human merge after reload in write order', async () => {
    await first.evaluate(async (draft) => {
      const writes = Promise.all([slot.save({ ...draft, merged: 'old' }), slot.save(draft)]);
      slot.close();
      await writes;
    }, draft);
    await first.reload();
    expect(await restore(first)).toEqual(draft);
    await first.evaluate(() => slot.clear());
    expect(await first.evaluate(() => slot.load())).toBeUndefined();
  });

  it('discovers a formula-only slot without returning the expression or a document edit', async () => {
    const value = {
      base: draft.base,
      draft: content,
      queue: [],
      formula: { editing: false, display: true, value: '\\frac{123}', range: { from: 9, to: 9, initial: '' } },
    };
    await first.evaluate((value) => slot.save(value), value);
    const entries = await first.evaluate((scope) => drafts.listResearchDrafts(scope), scope);
    expect(entries).toMatchObject([{ slotId: scope.slotId, pending: 0, hasFormula: true }]);
    expect(JSON.stringify(entries)).not.toContain('frac');
    await first.reload();
    expect(await restore(first)).toEqual(value);
  });

  it('preserves the last complete version on bad hashes and quota failure between stores', async () => {
    await expect(
      first.evaluate(
        (draft) =>
          slot.save({
            ...draft,
            base: { ...draft.base, hash: '0'.repeat(64) },
          }),
        draft
      )
    ).rejects.toThrow('Invalid research draft');

    const quota = await first.evaluate(async (draft) => {
      const original = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function simulateQuota(this: IDBObjectStore, value, key) {
        if (this.name === 'metadata') throw new DOMException('Out of space', 'QuotaExceededError');
        return original.call(this, value, key);
      };
      try {
        await slot.save({ ...draft, merged: 'Discarded' });
        return false;
      } catch (error) {
        return error instanceof DOMException && error.name === 'QuotaExceededError';
      } finally {
        IDBObjectStore.prototype.put = original;
      }
    }, draft);
    expect(quota).toBe(true);
    expect(await first.evaluate(() => slot.load())).toEqual(draft);
  });

  it('rejects stale overwrites and clears if a slot was duplicated across tabs', async () => {
    const duplicate = await context.newPage();
    await duplicate.goto(origin);
    expect(await restore(duplicate)).toEqual(draft);
    await first.evaluate((draft) => slot.save({ ...draft, merged: 'Latest' }), draft);
    const conflicts = await duplicate.evaluate(async (draft) => {
      const conflict = (e: unknown) => e instanceof drafts.ResearchDraftConflictError;
      return Promise.all([slot.save(draft).catch(conflict), slot.clear().catch(conflict)]);
    }, draft);
    expect(conflicts).toEqual([true, true]);
    expect(await first.evaluate(async () => (await slot.load())?.merged)).toBe('Latest');
  });

  it('revokes all sibling slots, preserving other users, documents, corpora and later grants', async () => {
    const other = await context.newPage();
    await other.goto(origin);
    expect(await restore(other, { ...scope, slotId: 'tab B' })).toBeUndefined();
    const neighbors = [
      { ...scope, userId: 'Bob' },
      { ...scope, corpusId: 'another' },
      { ...scope, docId: 'part/two.md' },
    ];
    const entries = await other.evaluate(
      async ({ draft, scope, neighbors }) => {
        await slot.save({ ...draft, merged: 'B' });
        for (const key of neighbors) {
          const store = await drafts.openResearchDraft(key);
          await store.save(draft);
          store.close();
        }
        Object.assign(globalThis, { noticed: new Promise<void>((resolve) => slot.onRevoke(resolve)) });
        return drafts.listResearchDrafts(scope);
      },
      { draft, scope, neighbors }
    );
    expect(entries.map((info) => info.slotId).sort()).toEqual(['tab A', 'tab B']);
    expect(JSON.stringify(entries)).not.toContain('In progress');
    await first.evaluate(() => slot.revoke());
    await other.evaluate(() => (globalThis as typeof globalThis & { noticed: Promise<void> }).noticed);
    expect(
      await other.evaluate(
        async (draft) => slot.save(draft).catch((e) => e instanceof drafts.ResearchDraftRevokedError),
        draft
      )
    ).toBe(true);
    expect(await first.evaluate((scope) => drafts.listResearchDrafts(scope), scope)).toEqual([]);
    const remaining = await first.evaluate(
      async ({ scope, draft, neighbors }) => {
        const fresh = await drafts.openResearchDraft(scope);
        await fresh.save(draft);
        await slot.revoke();
        const preserved = await fresh.load();
        fresh.close();
        return {
          preserved,
          neighbors: await Promise.all(
            neighbors.map((key) => drafts.listResearchDrafts(key).then((list) => list.length))
          ),
        };
      },
      { scope, draft, neighbors }
    );
    expect(remaining).toEqual({ preserved: draft, neighbors: [1, 1, 1] });
  });

  it('fences an in-flight save in another tab without BroadcastChannel', async () => {
    const stale = await context.newPage();
    await stale.addInitScript(() => Object.defineProperty(globalThis, 'BroadcastChannel', { value: undefined }));
    await stale.goto(origin);
    await restore(stale, { ...scope, slotId: 'suspended' });
    // Suspend between capturing the input and starting the IndexedDB transaction.
    await stale.evaluate(async (draft) => {
      const digest = crypto.subtle.digest.bind(crypto.subtle);
      const resume = new Promise<void>((resolve) => Object.assign(globalThis, { continueDigest: resolve }));
      crypto.subtle.digest = async (algorithm, input) => {
        await resume;
        return digest(algorithm, input);
      };
      Object.assign(globalThis, { late: slot.save(draft).catch((e) => e instanceof drafts.ResearchDraftRevokedError) });
    }, draft);
    await first.evaluate(() => slot.revoke());
    expect(
      await stale.evaluate(() => {
        const tab = globalThis as typeof globalThis & { continueDigest(): void; late: Promise<boolean> };
        tab.continueDigest();
        return tab.late;
      })
    ).toBe(true);
    expect(await first.evaluate((scope) => drafts.listResearchDrafts(scope), scope)).toEqual([]);
  });
});
