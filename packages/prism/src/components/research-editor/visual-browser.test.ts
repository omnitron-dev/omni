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

  it('edits a repeated equation across remote typing and protects the draft on a conflicting change', async () => {
    const peer = second.getByRole('textbox', { name: 'Markdown source' });
    await second.getByRole('button', { name: 'Edit source' }).click();
    await peer.fill('Before $x$ and $x$ after.');
    const equation = first.getByRole('button', { name: /^Equation:/ }).nth(1);
    const dialog = first.getByRole('dialog');
    const latex = dialog.getByRole('textbox', { name: 'LaTeX source' });
    const apply = dialog.getByRole('button', { name: 'Apply' });
    const edit = async () => {
      await equation.click();
      await first.getByRole('button', { name: 'Edit equation' }).click();
      await dialog.locator('math-field').waitFor();
    };
    await edit();
    await latex.fill('z^{2}');
    await peer.press('ControlOrMeta+a');
    await peer.press('ArrowLeft');
    await second.keyboard.insertText('😀 ');
    await first.getByText('Live · Revision 2 · Saved').waitFor();
    expect(changes[1]).toMatchObject({ from: 0, to: 0, patch: '😀 ' });
    await apply.click();
    await expect.poll(() => peer.inputValue()).toBe('😀 Before $x$ and $z^{2}$ after.');
    expect(changes[2]).toMatchObject({
      from: '😀 Before $x$ and $'.length,
      to: '😀 Before $x$ and $x'.length,
      patch: 'z^{2}',
    });
    await edit();
    await latex.fill('w+1');
    const start = '😀 Before $x$ and $'.length;
    await peer.evaluate((el: HTMLTextAreaElement, at) => el.setSelectionRange(at, at + 5), start);
    await second.keyboard.insertText('q');
    await dialog.getByRole('alert').waitFor();
    expect(await latex.inputValue()).toBe('w+1');
    expect(await apply.isDisabled()).toBe(true);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    expect(content).toBe('😀 Before $x$ and $q$ after.');
    expect(changes).toHaveLength(4);
  }, 20000);

  it('composes inline and display equations with MathLive and a narrow dark viewport', async () => {
    await second.setViewportSize({ width: 360, height: 780 });
    await field(second).press('Home');
    await second.getByRole('button', { name: 'Inline equation' }).click();
    const dialog = second.getByRole('dialog');
    const latex = dialog.getByRole('textbox', { name: 'LaTeX source' });
    const math = dialog.locator('math-field');
    await math.click();
    const templates = dialog.getByRole('toolbar', { name: 'Templates' }).getByRole('button');
    const symbols = dialog.getByRole('toolbar', { name: 'Symbols' }).getByRole('button');
    expect(await templates.count()).toBe(10);
    expect(await symbols.count()).toBe(16);
    for (const token of [...(await templates.all()), ...(await symbols.all())]) {
      await latex.fill('');
      await math.click();
      await token.click();
      await expect
        .poll(() => dialog.getByRole('button', { name: 'Apply' }).isEnabled(), {
          message: (await token.getAttribute('aria-label')) ?? 'template',
        })
        .toBe(true);
      await dialog.locator('[aria-label="Equation preview"] .katex').waitFor();
    }
    await latex.fill('');
    await math.click();
    await dialog.getByRole('button', { name: 'Fraction' }).click();
    await expect.poll(() => latex.inputValue()).toContain('\\frac');
    await dialog.locator('[aria-label="Equation preview"] .katex').waitFor();
    await latex.fill('x^{2}');
    await latex.press('ControlOrMeta+Enter');
    await expect.poll(() => content).toBe('$x^{2}$Alpha Beta');
    await second.getByRole('button', { name: 'Display equation' }).click();
    await math.waitFor();
    await dialog.getByRole('button', { name: 'Matrix' }).click();
    await dialog.locator('[aria-label="Equation preview"] .katex').waitFor();
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    const matrix = await latex.inputValue();
    expect(matrix).toContain('pmatrix');
    await dialog.getByRole('button', { name: 'Apply' }).click();
    await expect.poll(() => content).toBe('$x^{2}$Alpha Beta\n\n$$\n' + matrix + '\n$$');
    await second.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(() => content).toBe('$x^{2}$Alpha Beta');
  }, 20000);

  it.each(['document', 'article'])(
    'restores a private equation draft in a %s after reload without queuing it',
    async (kind) => {
      const large = kind === 'article';
      const prefix = large ? '# Start\n\n' + ('x'.repeat(1200) + '\n\n').repeat(225) + '## End\n\n' : '';
      const original = prefix + 'Same $x$, then $x$.';
      const source = second.getByRole('textbox', { name: 'Markdown source' });
      await second.getByRole('button', { name: 'Edit source' }).click();
      await source.fill(original);
      if (large) {
        await first.getByText(/Article sections/).click({ timeout: 9000 });
        await first.getByRole('link', { name: 'End' }).click();
      }
      await first
        .getByRole('button', { name: /^Equation:/ })
        .nth(1)
        .click();
      await first.getByRole('button', { name: 'Edit equation' }).click();
      const dialog = first.getByRole('dialog');
      const latex = dialog.getByRole('textbox', { name: 'LaTeX source' });
      const apply = dialog.getByRole('button', { name: 'Apply' });
      const saved = dialog.getByText('Equation draft saved on this device.');
      await latex.fill('x^{17}');
      await saved.waitFor();
      expect(changes).toHaveLength(1);
      expect(content === original).toBe(true);
      await first.evaluate(() => notifyEditor('disconnected'));
      // The peer edits the same equation in the short paper, or inserts
      // before a different page in the article, while Ada is offline.
      const at = large ? 2 : original.lastIndexOf('$x$') + 1;
      await source.evaluate((el: HTMLTextAreaElement, at) => el.setSelectionRange(at, at), at);
      await second.keyboard.insertText(large ? '😀 ' : 'q');
      await expect.poll(() => changes.length).toBe(2);
      await first.reload();
      if (!large) {
        await mount(first, { docId, userId: 'Grace' });
        expect(await dialog.count()).toBe(0);
        await first.reload();
      }
      await mount(first, { docId, userId: 'Ada' }, dialog);
      await first.getByText(/Live · Revision 2/).waitFor();
      await saved.waitFor();
      expect(await latex.inputValue()).toBe('x^{17}');
      expect(changes).toHaveLength(2);
      if (large) {
        await apply.click({ timeout: 9000 });
        await expect.poll(() => changes.length).toBe(3);
        const shifted = original.replace('# Start', '# 😀 Start');
        expect(content === shifted.replace('then $x$', 'then $x^{17}$')).toBe(true);
        const expected = shifted.lastIndexOf('$x$') + 1;
        expect(changes[2]).toMatchObject({ from: expected, to: expected + 1, patch: 'x^{17}' });
      } else {
        expect(await apply.isDisabled()).toBe(true);
        expect(await dialog.getByRole('alert').textContent()).toContain('Copy your input');
        await first.evaluate(() => notifyEditor('denied'));
        await dialog.waitFor({ state: 'detached' });
        expect(changes).toHaveLength(2);
      }
      await first.getByText(/Saving.*device/).waitFor({ state: 'detached' });
      await first.reload();
      await mount(first, { docId, userId: 'Ada' });
      expect(await dialog.count()).toBe(0);
    },
    30000
  );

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
