// @vitest-environment node
import { createHash } from 'node:crypto';
import { field, insert, launchResearchBrowser, mount } from '../../../tests/fixtures/research-editor-browser.js';
import type { BrowserContext, Page } from '@playwright/test';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ResearchEditCursor, ResearchEditEvent, ResearchEditRequest, ResearchSignal } from './index.js';

const docId = 'paper.md';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

declare const notifyEditor: (signal: ResearchSignal) => void;

describe.runIf(process.env.PRISM_CHROMIUM_PATH)('visual collaboration in Chromium', () => {
  let browser: Awaited<ReturnType<typeof launchResearchBrowser>>;
  let context: BrowserContext;
  let first: Page;
  let second: Page;
  let content: string;
  const changes: ResearchEditEvent[] = [];
  const errors: string[] = [];

  beforeAll(async () => {
    browser = await launchResearchBrowser();
  }, 30_000);

  beforeEach(async () => {
    changes.length = errors.length = 0;
    content = 'Alpha Beta';
    context = await browser.newContext();
    first = await context.newPage();
    second = await context.newPage();
    const authors = new Map<number, Page>();
    for (const page of [first, second]) {
      page.on('pageerror', (error) => errors.push(error.message));
      await page.exposeFunction('getEditableDocument', () => ({
        docId,
        content,
        revision: changes.length,
        hash: hash(content),
      }));
      await page.exposeFunction('readLiveEdits', (cursor: ResearchEditCursor) => ({
        docId,
        more: false,
        changes: changes.slice(cursor.afterRevision).map((event) => ({
          ...event,
          operationId: authors.get(event.revision) === page ? event.operationId : null,
        })),
      }));
      await page.exposeFunction('saveLiveEdit', async (input: ResearchEditRequest) => {
        if (input.baseRevision !== changes.length || input.baseHash !== hash(content))
          return { success: false, conflict: true, revision: changes.length };
        const { from, to, patch, operationId } = input;
        content = content.slice(0, from) + patch + content.slice(to);
        const revision = changes.length + 1;
        const result = { success: true, content, revision, hash: hash(content) };
        changes.push({ from, to, patch, operationId, revision, hash: result.hash });
        authors.set(revision, page);
        const peer = page === first ? second : first;
        await peer.evaluate(() => notifyEditor('changed'));
        return result;
      });
      await page.emulateMedia({ colorScheme: page === second ? 'dark' : 'light' });
      await mount(page, { docId, userId: page === first ? 'Ada' : 'Lin' });
    }
  }, 15_000);

  afterEach(async () => {
    await context?.close();
    expect(errors).toEqual([]);
  });

  afterAll(async () => {
    await browser?.close();
  });

  it('keeps another author’s insertion when the first author uses keyboard undo', async () => {
    await insert(first, 'start', 'New ');
    await expect.poll(() => field(second).textContent()).toBe('New Alpha Beta');
    await insert(second, 'end', '!');
    await expect.poll(() => field(first).textContent()).toBe('New Alpha Beta!');
    await field(first).press('ControlOrMeta+z');
    await expect.poll(() => field(second).textContent()).toBe('Alpha Beta!');
    expect(await field(first).textContent()).toBe('Alpha Beta!');
    expect(content).toBe('Alpha Beta!');
    expect(changes.map((change) => change.patch)).toEqual(['New ', '!', '']);
  }, 15_000);

  it('announces live revisions in dark mode across views and removes a revoked preview', async () => {
    await second.setViewportSize({ width: 360, height: 780 });
    const status = second.getByRole('status');
    await expect.poll(() => status.textContent()).toBe('Live · Revision 0 · Saved');
    const theme = await status.evaluate((element) => ({
      background: getComputedStyle(document.body).backgroundColor,
      foreground: getComputedStyle(element).color,
    }));
    const { blend, decomposeColor, getLuminance, getContrastRatio } = await import('@mui/system/colorManipulator');
    const alpha = decomposeColor(theme.foreground).values[3] ?? 1;
    const label = blend(theme.background, theme.foreground, alpha);
    expect(getLuminance(theme.background)).toBeLessThan(getLuminance(label));
    expect(getContrastRatio(label, theme.background)).toBeGreaterThanOrEqual(4.5);
    await second.getByRole('button', { name: 'Edit source' }).click();
    const source = second.getByRole('textbox', { name: 'Markdown source' });
    await insert(first, 'start', 'Live ');
    await expect.poll(() => source.inputValue()).toBe('Live Alpha Beta');
    await expect.poll(() => status.textContent()).toBe('Live · Revision 1 · Saved');
    await source.fill('Live Alpha Beta!');
    await expect.poll(() => field(first).textContent()).toBe('Live Alpha Beta!');
    await expect.poll(() => status.textContent()).toBe('Live · Revision 2 · Saved');
    expect(await status.isVisible()).toBe(true);
    await second.getByRole('button', { name: 'Preview' }).click();
    await second.getByText('Live Alpha Beta!', { exact: true }).waitFor();
    await second.evaluate(() => notifyEditor('denied'));
    await expect.poll(() => second.getByRole('alert').textContent()).toBe('Access to this document has ended.');
    expect(await second.getByText('Live Alpha Beta!', { exact: true }).count()).toBe(0);
    expect(await field(first).textContent()).toBe('Live Alpha Beta!');
  }, 15_000);

  it('restores a disconnected IndexedDB draft after reload and merges a disjoint live change once', async () => {
    await first.evaluate(() => notifyEditor('disconnected'));
    await insert(first, 'end', ' 😀');
    await first.getByText(/Draft saved on this device/).waitFor();
    expect(changes).toHaveLength(0);
    await insert(second, 'start', 'Live ');
    await expect.poll(() => second.getByRole('status').textContent()).toBe('Live · Revision 1 · Saved');
    expect(content).toBe('Live Alpha Beta');
    first.once('dialog', (dialog) => void dialog.accept());
    await first.reload();
    await mount(first, { docId, userId: 'Ada', offline: true });
    expect(await field(first).textContent()).toBe('Alpha Beta 😀');
    await first.getByRole('button', { name: 'Sync now' }).click();
    await expect.poll(() => field(second).textContent()).toBe('Live Alpha Beta 😀');
    expect(await field(first).textContent()).toBe('Live Alpha Beta 😀');
    expect(changes.map((change) => change.patch)).toEqual(['Live ', ' 😀']);
  }, 15_000);
});
