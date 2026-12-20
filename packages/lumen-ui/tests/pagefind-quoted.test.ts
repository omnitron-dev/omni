import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeEach, expect, it, vi } from 'vitest';
import { PagefindAdapter } from '../src/search/pagefind-adapter.js';

const url = pathToFileURL(resolve(import.meta.dirname, 'fixtures/pagefind-quoted.js')).href;
const { search } = await import(/* @vite-ignore */ url);
const phrase = '雨上がりの公園';
const quoted = '"' + phrase + '"';

function fragment(id: string, raw?: string) {
  return {
    id,
    data: vi.fn(async () => ({
      url: '/ja/' + id,
      meta: { title: phrase },
      excerpt: '<mark>' + phrase + '</mark>',
      raw_content: raw,
    })),
  };
}

beforeEach(() => { search.mockReset(); });

it('recovers a contiguous quoted phrase across different token boundaries in one bounded window', async () => {
  const results = [
    fragment('words', '雨上がりの静かな公園'),
    fragment('space', '雨上がりの\u200b 公園'),
    fragment('match', '昨日の\u200b雨\u200b上か\u3099り\u200bの公\u200b園で'),
    fragment('reversed', '公園の雨上がり'),
    fragment('title-only'),
    fragment('break', '雨上がりの\n公園'),
    fragment('beyond-limit', phrase),
  ];
  search.mockResolvedValueOnce({ results: [] }).mockResolvedValueOnce({ results });
  const hits = await new PagefindAdapter(url, 'ja').search(quoted, 6);
  const options = { filters: { language: 'ja' } };
  expect(search.mock.calls).toEqual([[quoted, options], [phrase, options]]);
  expect(hits.map(hit => hit.id)).toEqual(['match']);
  expect(results.map(row => row.data.mock.calls.length)).toEqual([1, 1, 1, 1, 1, 1, 0]);
});

it('keeps exact matches in their original order without requiring raw text', async () => {
  search.mockResolvedValueOnce({ results: [fragment('second'), fragment('first')] });
  const hits = await new PagefindAdapter(url, 'ja').search(quoted);
  expect(hits.map(hit => hit.id)).toEqual(['second', 'first']);
  expect(search).toHaveBeenCalledOnce();
});

it.each([phrase, '"city park"', '"公園" "雨"', '街 "公園"', '"公園" 街', '"公園'])(
  'leaves an empty search for %s alone', async query => {
    search.mockResolvedValueOnce({ results: [] });
    expect(await new PagefindAdapter(url, 'ja').search(query)).toEqual([]);
    expect(search).toHaveBeenCalledOnce();
  },
);

it('keeps literal spaces and case when language filtering is disabled', async () => {
  const text = '公園 A';
  search.mockResolvedValueOnce({ results: [] }).mockResolvedValueOnce({
    results: [fragment('space', text), fragment('lower', '公園 a'), fragment('joined', '公園A')],
  });
  const hits = await new PagefindAdapter(url, false).search('"公園 A"');
  expect(hits.map(hit => hit.id)).toEqual(['space']);
  expect(search.mock.calls).toEqual([['"公園 A"'], [text]]);
});

it.each(['exact', 'candidates', 'fragment'])('honors cancellation during %s loading', async stage => {
  const adapter = new PagefindAdapter(url, 'ja');
  const hit = fragment('cancelled', phrase);
  search.mockImplementationOnce(async () => {
    if (stage === 'exact') adapter.cancelPending();
    return { results: [] };
  }).mockImplementationOnce(async () => {
    if (stage === 'candidates') adapter.cancelPending();
    return { results: [hit] };
  });
  if (stage === 'fragment') {
    const load = hit.data.getMockImplementation()!;
    hit.data.mockImplementationOnce(async () => {
      adapter.cancelPending();
      return load();
    });
  }
  expect(await adapter.search(quoted)).toEqual([]);
  expect(search).toHaveBeenCalledTimes(stage === 'exact' ? 1 : 2);
  expect(hit.data).toHaveBeenCalledTimes(stage === 'fragment' ? 1 : 0);
});

it('propagates unavailable or malformed responses instead of treating them as empty', async () => {
  const adapter = new PagefindAdapter(url, 'ja');
  search.mockRejectedValueOnce(new Error('index unavailable'));
  await expect(adapter.search(quoted)).rejects.toThrow('Local search failed');
  expect(search).toHaveBeenCalledOnce();
  search.mockResolvedValueOnce({ results: [] }).mockResolvedValueOnce({});
  await expect(adapter.search(quoted)).rejects.toThrow('Local search failed');
  const hit = fragment('broken');
  hit.data.mockRejectedValueOnce(new Error('fragment unavailable'));
  search.mockResolvedValueOnce({ results: [] }).mockResolvedValueOnce({ results: [hit] });
  await expect(adapter.search(quoted)).rejects.toThrow('Local search failed');
  expect(hit.data).toHaveBeenCalledOnce();
});
