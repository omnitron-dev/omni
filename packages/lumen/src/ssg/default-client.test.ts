import { JSDOM } from 'jsdom';
import { expect, it, vi } from 'vitest';

const render = vi.hoisted(() => vi.fn());
vi.mock('react-dom/client', () => ({ createRoot: () => ({ render }) }));
vi.mock('@omnitron-dev/lumen-ui/runtime', () => ({ LumenShell: () => null }));

it.each([['pt-BR', 'pt-BR'], ['', 'en']])('passes the document language "%s" to the browser shell', async (lang, locale) => {
  const { window } = new JSDOM('<body data-theme="light">', { url: 'https://example.test/guide/' });
  try {
    window.document.documentElement.lang = lang;
    vi.stubGlobal('document', window.document);
    vi.stubGlobal('location', window.location);
    vi.resetModules();
    await import('./default-client.js');
    expect(render).toHaveBeenCalledWith(expect.objectContaining({
      props: expect.objectContaining({ locale, currentPath: '/guide/', theme: 'light' }),
    }));
  } finally {
    vi.unstubAllGlobals();
    window.close();
  }
});
