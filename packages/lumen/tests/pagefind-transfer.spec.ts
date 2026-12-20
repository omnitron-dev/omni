import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { parseDocumentSync } from '@omnitron-dev/lumen-ast';
import { CorpusGraph } from '../src/corpus/graph.js';
import { buildSearchIndex, type SearchIndexResult } from '../src/search/index-builder.js';

let site: SearchIndexResult;
let destroy: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const graph = new CorpusGraph();
  graph.addDocument({
    id: 'guide', title: 'Guide', path: 'guide.md', hash: 'guide', locale: 'en',
    anchors: [], mathObjects: [], backlinks: [], ast: parseDocumentSync('# Guide\n\nAlpine forests'),
  });
  site = await buildSearchIndex(graph);
});

afterEach(async () => {
  vi.useRealTimers();
  try { await destroy?.(); } finally {
    destroy = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});

async function loadClient(replace: (path: string, bytes: BodyInit) => Response | undefined) {
  const location = new URL('https://docs.example/');
  vi.stubGlobal('location', location);
  vi.stubGlobal('window', { location });
  vi.stubGlobal('document', { querySelector: () => ({ getAttribute: () => 'en' }) });
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (input: string) => {
    const { pathname } = new URL(input, location);
    requests.push(pathname);
    const asset = site.files[pathname.slice(1).replace(/^second\//, 'pagefind/')];
    if (!asset) throw Error('Unexpected request ' + pathname);
    return replace(pathname, asset as BodyInit) ?? new Response(asset as BodyInit);
  });
  const source = String(site.files['pagefind/pagefind.js']);
  const url = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
  const runtime = await import(/* @vite-ignore */ url);
  const client = await runtime.createInstance({ basePath: '/pagefind/', noWorker: true });
  destroy = () => client.destroy();
  return { client, requests };
}

it.each(['empty', 'partial', 'marker'])('releases %s metadata without losing the completed WASM download', async kind => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  let broken = true;
  const { client, requests } = await loadClient((path, bytes) => {
    if (!broken || !path.endsWith('.pf_meta')) return undefined;
    if (kind === 'empty') return new Response(null, { status: 204 });
    if (kind === 'partial') return new Response(bytes, { status: 206 });
    return new Response('pagefind_dcd');
  });
  const outcomes = await Promise.allSettled([client.search('Guide'), client.search('Alpine')]);
  expect(outcomes.map(x => x.status)).toEqual(['rejected', 'rejected']);
  expect(error).toHaveBeenCalled();
  expect(requests.filter(x => x.endsWith('.pf_meta'))).toHaveLength(1);
  broken = false;
  expect((await client.search('Alpine')).results).toHaveLength(1);
  expect(requests.filter(x => x.endsWith('.pf_meta'))).toHaveLength(2);
  expect(requests.filter(x => x.endsWith('.pagefind'))).toHaveLength(1);
});

it.each(['/pagefind/', '/second/'])('discards a failed merge on %s and permits a later retry', async prefix => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let broken = true;
  const { client } = await loadClient(path => broken && path.startsWith(prefix) && path.endsWith('.pf_meta')
    ? new Response(null, { status: 404 }) : undefined);
  await expect(client.mergeIndex('/second/')).rejects.toThrow();
  broken = false;
  expect((await client.search('Alpine')).results).toHaveLength(1);
  await client.mergeIndex('/second/');
  expect((await client.search('Alpine')).results).toHaveLength(2);
});

// The generated inline client resolves a real hit before the clock is frozen.
// Control only the transfer of that hit's compressed document fragment.
async function transfer(...steps: ('headers' | 'body' | 'unavailable')[]) {
  const location = new URL('https://docs.example/');
  vi.stubGlobal('location', location);
  vi.stubGlobal('window', { location });
  vi.stubGlobal('document', { querySelector: () => ({ getAttribute: () => 'en' }) });
  const attempts: { signal: AbortSignal; cache?: RequestCache }[] = [];
  let stream: ReadableStreamDefaultController<Uint8Array>;
  let bytes: Uint8Array;
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    const path = new URL(input, location).pathname.slice(1);
    const asset = site.files[path];
    if (!asset) throw Error('Unexpected request ' + path);
    if (!path.endsWith('.pf_fragment')) return new Response(asset as BodyInit);
    const signal = init.signal;
    if (!signal || typeof asset === 'string') throw Error('Missing fragment bytes or cancellation signal');
    bytes = asset;
    const step = steps[attempts.length];
    attempts.push({ signal, cache: init.cache });
    if (step === 'headers') {
      return new Promise<Response>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    if (step === 'unavailable') return new Response(null, { status: 503, headers: { 'Retry-After': '0' } });
    if (step !== 'body') return new Response(asset as BodyInit);
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        controller.enqueue(bytes.slice(0, 1));
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      },
    }));
  });
  const source = String(site.files['pagefind/pagefind.js']);
  const url = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
  const runtime = await import(/* @vite-ignore */ url);
  const client = await runtime.createInstance({ basePath: '/pagefind/', noWorker: true });
  destroy = () => client.destroy();
  const { results } = await client.search('Alpine');
  expect(results).toHaveLength(1);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  return {
    attempts,
    read: (): Promise<{ raw_content: string }> => results[0].data(),
    chunk: (start: number, end?: number) => stream.enqueue(bytes.slice(start, end)),
    finish: () => stream.close(),
    interrupt: () => stream.error(new TypeError('Interrupted transfer')),
  };
}

it.each(['headers', 'body'] as const)('aborts a stalled transfer at 15 seconds waiting for %s and retries once', async step => {
  const { read, attempts } = await transfer(step);
  const result = read();
  await vi.advanceTimersByTimeAsync(14_999);
  expect(attempts).toHaveLength(1);
  expect(attempts[0]!.signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(attempts[0]!.signal.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(120);
  expect((await result).raw_content).toContain('Alpine');
  expect(attempts).toHaveLength(2);
  expect(attempts[1]!.cache).toBe('reload');
  expect(vi.getTimerCount()).toBe(0);
});

it('lets slow, active transfers complete even when the total time exceeds the idle budget', async () => {
  const { read, attempts, chunk, finish } = await transfer('body');
  const result = read();
  await vi.advanceTimersByTimeAsync(12_000);
  chunk(1, 2);
  await vi.advanceTimersByTimeAsync(12_000);
  chunk(2);
  finish();
  expect((await result).raw_content).toContain('Alpine');
  expect(attempts).toHaveLength(1);
  expect(attempts[0]!.signal.aborted).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it('caps an active transfer at 90 seconds and cancels a stalled second attempt without a third', async () => {
  const { read, attempts, chunk } = await transfer('body', 'body');
  const failed = expect(read()).rejects.toThrow();
  for (let i = 1; i <= 8; i++) {
    await vi.advanceTimersByTimeAsync(10_000);
    chunk(i, i + 1);
  }
  await vi.advanceTimersByTimeAsync(9_999);
  expect(attempts[0]!.signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(attempts[0]!.signal.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(120 + 15_000);
  await failed;
  expect(attempts).toHaveLength(2);
  expect(attempts[1]!.signal.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('shares one retry between HTTP 503 and an interrupted body, then releases the failed hit', async () => {
  const { read, attempts, interrupt } = await transfer('unavailable', 'body');
  const failed = expect(read()).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(0);
  expect(attempts).toHaveLength(2);
  interrupt();
  await vi.advanceTimersByTimeAsync(120);
  await failed;
  expect(attempts).toHaveLength(2);
  expect(vi.getTimerCount()).toBe(0);
  expect((await read()).raw_content).toContain('Alpine');
  expect(attempts).toHaveLength(3);
});
