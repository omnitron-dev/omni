import type { build } from 'vite';

/** Serve an in-memory build to Chromium with no HTTP server or network fallback. */
export function browserAssets(origin: string, result: Awaited<ReturnType<typeof build>>) {
  const files = new Map<string, { body: string | Buffer; contentType: string }>();
  if (Array.isArray(result) || !('output' in result)) throw Error('Expected one in-memory browser build');
  let html = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><main></main>';
  for (const file of result.output) {
    if (file.type === 'chunk') {
      files.set(origin + file.fileName, { body: file.code, contentType: 'text/javascript' });
      if (file.isEntry) html += `<script type="module" src="/${file.fileName}"></script>`;
    } else if (file.fileName.endsWith('.css')) {
      files.set(origin + file.fileName, { body: Buffer.from(file.source), contentType: 'text/css' });
      html += `<link rel="stylesheet" href="/${file.fileName}">`;
    } else if (/\.(woff2?|ttf)$/.test(file.fileName)) {
      const extension = file.fileName.split('.').pop();
      files.set(origin + file.fileName, { body: Buffer.from(file.source), contentType: 'font/' + extension });
    }
  }
  files.set(origin, { body: html, contentType: 'text/html' });
  return files;
}
