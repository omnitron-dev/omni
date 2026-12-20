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

it.each([false, true])('confirms one literal URL among inflections (quoted=%s)', async quoted => {
  const text = 'Les cafés';
  const results = [
    fragment('stem', 'Le café'),
    fragment('inside', 'Elles cafés, les cafésverts, 𐐀les cafés, les cafés_2'),
    fragment('accent', 'Les cafes'),
    fragment('match', '« LES\n  CAFE\u0301S »'),
    fragment('unknown'),
  ];
  search.mockResolvedValueOnce({ results });
  const hits = await new PagefindAdapter(url, 'fr').search(quoted ? '"' + text + '"' : text);
  expect(hits.map(hit => hit.id)).toEqual(['match', 'stem', 'inside', 'accent', 'unknown']);
  expect(search).toHaveBeenCalledOnce();
});

it('retains native order for multiple literal URLs and promotes duplicate evidence only once', async () => {
  const text = 'bunte Blumen';
  const a = fragment('a', 'bunten Blumen');
  const b = fragment('b', text);
  const c = fragment('c', 'Auch bunte Blumen.');
  const adapter = new PagefindAdapter(url, 'de');
  search.mockResolvedValueOnce({ results: [a, b, c] }).mockResolvedValueOnce({ results: [a, b, b] });
  expect((await adapter.search(text)).map(hit => hit.id)).toEqual(['a', 'b', 'c']);
  expect((await adapter.search(text)).map(hit => hit.id)).toEqual(['b', 'a']);
});

it.each([false, true])('chooses among crowded phrases using only original IDs (quoted=%s)', async quoted => {
  const text = 'storing warm water';
  const exact = '"' + text + '"';
  const results = [
    fragment('first', 'water stored warm'),
    fragment('second', 'stored warm water'),
    fragment('third', 'stores warm water'),
    { ...fragment('late', text), words: [4, 5, 5, 6] },
  ];
  const metadata = [fragment('other'), fragment('late'), fragment('late'), fragment('second')];
  search.mockResolvedValueOnce({ results }).mockResolvedValueOnce({ results: metadata });
  const hits = await new PagefindAdapter(url, 'en').search(quoted ? exact : text, 3);
  expect(hits.map(hit => hit.id)).toEqual(['late', 'first', 'second']);
  const options = { filters: { language: 'en' } };
  expect(search.mock.calls).toEqual(quoted ? [[exact, options], [text, options]] : [[text, options], [exact, options]]);
  expect(results.map(hit => hit.data.mock.calls.length)).toEqual([1, 1, 0, 1]);
  for (const hit of metadata) expect(hit.data).not.toHaveBeenCalled();
});

it.each([false, true])('uses ordinary relevance to resolve tied inflections (quoted=%s)', async quoted => {
  const results = ['a', 'b', 'c', 'd'].map(id => ({ ...fragment(id, 'shining stars'), words: [0, 1] }));
  search.mockResolvedValueOnce({ results }).mockResolvedValueOnce({ results: [...results].reverse() });
  const text = quoted ? '"shining star"' : 'shining star';
  const hits = await new PagefindAdapter(url).search(text, 3);
  expect(hits.map(hit => hit.id)).toEqual(quoted ? ['a', 'b', 'd'] : ['a', 'b', 'c']);
});

it('fills a quoted window from its original results when ordinary IDs are unrelated', async () => {
  const results = ['a', 'b', 'c'].map(id => fragment(id));
  search.mockResolvedValueOnce({ results }).mockResolvedValueOnce({ results: [fragment('elsewhere')] });
  expect((await new PagefindAdapter(url).search('"morning rain"', 2)).map(hit => hit.id)).toEqual(['a', 'b']);
  expect(results[2].data).not.toHaveBeenCalled();
});

it.each(['autumn maple leaves', 'maple "tree"', 'maple +tree', '"maple" "tree"'])(
  'skips the extra lookup for incomplete runs or query syntax in %s', async text => {
    const late = { ...fragment('late'), words: [3, 3, 4, 7] };
    search.mockResolvedValueOnce({ results: [fragment('first'), fragment('second'), late] });
    expect((await new PagefindAdapter(url).search(text, 2)).map(hit => hit.id)).toEqual(['first', 'second']);
    expect(search).toHaveBeenCalledOnce();
    expect(late.data).not.toHaveBeenCalled();
  },
);

it('abandons an interrupted phrase lookup before data and propagates an invalid response', async () => {
  const adapter = new PagefindAdapter(url);
  const results = ['a', 'b', 'c'].map(id => ({ ...fragment(id), words: [0, 1] }));
  search.mockResolvedValueOnce({ results }).mockImplementationOnce(async () => {
    adapter.cancelPending();
    return { results };
  });
  expect(await adapter.search('зимний лес', 2)).toEqual([]);
  search.mockResolvedValueOnce({ results }).mockResolvedValueOnce({});
  await expect(adapter.search('зимний лес', 2)).rejects.toThrow('Local search failed');
  for (const hit of results) expect(hit.data).not.toHaveBeenCalled();
});

it('resolves competing runs with filtered IDs before reading one window of original fragments', async () => {
  const text = '東京 大阪';
  const results = Array.from({ length: 8 }, (_, i) => ({
    ...fragment(String(i), i === 6 ? text : '大阪 東京'), words: [1, 2, 3, 4],
  }));
  const exact = [fragment('3'), fragment('6'), fragment('outside'), fragment('6')];
  search.mockResolvedValueOnce({ results }).mockResolvedValueOnce({ results: exact });
  const hits = await new PagefindAdapter(url, 'ja').search(text, 3);
  const options = { filters: { language: 'ja' } };
  expect(search.mock.calls).toEqual([[text, options], ['"' + text + '"', options]]);
  expect(hits.map(hit => hit.id)).toEqual(['6', '0', '3']);
  expect(results.map(row => row.data.mock.calls.length)).toEqual([1, 0, 0, 1, 0, 0, 1, 0]);
  for (const row of exact) expect(row.data).not.toHaveBeenCalled();
});

it('keeps a complete window even when more documents match than fit', async () => {
  const text = '明日 東京';
  const results = Array.from({ length: 6 }, (_, i) => ({
    ...fragment(String(i), text), words: i === 5 ? [1, 2, 3, 4, 5] : [1, 2, 3, 4],
  }));
  search.mockResolvedValueOnce({ results }).mockResolvedValueOnce({ results: [...results].reverse() });
  expect((await new PagefindAdapter(url, 'ja').search(text, 3)).map(hit => hit.id)).toEqual(['0', '1', '5']);
  expect(search).toHaveBeenCalledTimes(2);
  expect(results.map(hit => hit.data.mock.calls.length)).toEqual([1, 1, 0, 0, 0, 1]);
});

it('keeps the previous window for an empty tie-break and checks cancellation before data()', async () => {
  const adapter = new PagefindAdapter(url, 'zh');
  const text = '早晨 公园';
  const results = Array.from({ length: 6 }, (_, i) => ({
    ...fragment(String(i), text), words: [1, 2, 3, 4],
  }));
  search.mockResolvedValueOnce({ results }).mockImplementationOnce(async () => {
    adapter.cancelPending();
    return { results };
  });
  expect(await adapter.search(text, 3)).toEqual([]);
  for (const hit of results) expect(hit.data).not.toHaveBeenCalled();
  search.mockResolvedValueOnce({ results }).mockResolvedValueOnce({ results: [] });
  expect((await adapter.search(text, 3)).map(hit => hit.id)).toEqual(['0', '1', '2']);
  expect(search).toHaveBeenCalledTimes(4);
});

it('surfaces an unavailable tie-break instead of caching a partial result', async () => {
  const results = ['a', 'b', 'c'].map(id => ({ ...fragment(id), words: [1, 2, 3, 4] }));
  search.mockResolvedValueOnce({ results }).mockRejectedValueOnce(new Error('shard unavailable'));
  await expect(new PagefindAdapter(url, 'ja').search('東京 大阪', 2)).rejects.toThrow('Local search failed');
  for (const hit of results) expect(hit.data).not.toHaveBeenCalled();
});

it('ranks a continuous mixed phrase beyond the first window using one filtered search', async () => {
  const text = 'Alpha 旅の記録';
  const rows = [
    { ...fragment('native', 'Alpha の旅'), words: [2] },
    { ...fragment('also-native', 'Alpha 旅\u200bの記録'), words: [5, 10] },
    { ...fragment('repeated', text), words: [1, 1, 1, 1] },
    { ...fragment('unsorted', text), words: [2, 3, 4, 5, 1] },
    { ...fragment('different-space', 'Alpha旅の記録'), words: [3, 4, 5, 6, 7] },
    { ...fragment('match', '本のAlpha 旅の記\u200b録から'), words: [1, 2, 2, 3, 20] },
    { ...fragment('tie', text), words: [7, 8, 9] },
  ];
  search.mockResolvedValueOnce({ results: rows });
  const hits = await new PagefindAdapter(url, 'ja').search(text, 4);
  expect(hits.map(hit => hit.id)).toEqual(['also-native', 'match', 'native', 'different-space']);
  expect(search.mock.calls).toEqual([[text, { filters: { language: 'ja' } }]]);
  expect(rows.map(row => row.data.mock.calls.length)).toEqual([1, 1, 0, 0, 1, 1, 0]);
  expect(hits[0]).not.toHaveProperty('exact');
});

it('promotes only literal matches after NFC normalization and keeps other matches in order', async () => {
  const results = [
    fragment('title-only'),
    fragment('space', '雨上がりの 公園'),
    fragment('before', '雨上か\u3099り\u200bの公園です'),
    fragment('after', phrase),
  ];
  search.mockResolvedValueOnce({ results });
  const hits = await new PagefindAdapter(url, false).search(phrase);
  expect(hits.map(hit => hit.id)).toEqual(['before', 'after', 'title-only', 'space']);
  expect(search.mock.calls).toEqual([[phrase]]);
});

it('allows a single Chinese result from anywhere without loading the other fragments', async () => {
  const text = '清晨公园散步';
  const results = Array.from({ length: 30 }, (_, index) => ({
    ...fragment(String(index), index === 20 ? '清晨公\u200b园散步' : '公园散步'),
    words: index === 20 ? [0, 1, 2] : [1, 3],
  }));
  search.mockResolvedValueOnce({ results });
  const hits = await new PagefindAdapter(url, 'zh').search(text, 1);
  expect(hits.map(hit => hit.id)).toEqual(['20']);
  expect(results.filter(row => row.data.mock.calls.length)).toEqual([results[20]]);
  expect(search.mock.calls).toEqual([[text, { filters: { language: 'zh' } }]]);
});

it.each(['湖畔散步zqx9098zzz', '駅の時刻表zqx9098zzz'])(
  'requires evidence for long tokens touching CJK text in %s', async text => {
    const row = fragment('unrelated', 'z だけ');
    search.mockResolvedValueOnce({ results: [row] });
    expect(await new PagefindAdapter(url).search(text)).toEqual([]);
    expect(search).toHaveBeenCalledOnce();
  },
);

it('retains accents and stems outside the highlighted part of mixed text', async () => {
  const results = [
    fragment('match', '公園の RÉFÉRENCE と читатель'),
    fragment('unrelated', '公園の référence'),
  ];
  search.mockResolvedValueOnce({ results });
  const hits = await new PagefindAdapter(url).search('公園 referen читателя');
  expect(hits.map(hit => hit.id)).toEqual(['match']);
});

it.each(['city park', '公園 "雨"', '"公園" 雨', '"公園"'])(
  'keeps native ranking for %s', async text => {
    const late = { ...fragment('outside', text), words: [1, 2, 3] };
    search.mockResolvedValueOnce({ results: [fragment('leading'), late] });
    const hits = await new PagefindAdapter(url).search(text, 1);
    expect(hits.map(hit => hit.id)).toEqual(['leading']);
    expect(late.data).not.toHaveBeenCalled();
  },
);

it('honors cancellation before loading a promoted fragment and on completion', async () => {
  const adapter = new PagefindAdapter(url, 'ja');
  const chosen = { ...fragment('chosen', phrase), words: [1, 2, 3] };
  const results = [fragment('skipped'), chosen];
  search.mockImplementationOnce(async () => {
    adapter.cancelPending();
    return { results };
  }).mockResolvedValueOnce({ results });
  expect(await adapter.search(phrase, 1)).toEqual([]);
  expect(chosen.data).not.toHaveBeenCalled();
  const load = chosen.data.getMockImplementation()!;
  chosen.data.mockImplementationOnce(async () => {
    adapter.cancelPending();
    return load();
  });
  expect(await adapter.search(phrase, 1)).toEqual([]);
  expect(chosen.data).toHaveBeenCalledOnce();
  expect(results[0].data).not.toHaveBeenCalled();
});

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

it.each([
  ['continuous', '雨\u200b上がりの公園', ['31']],
  ['separated', '雨上がりの\u200b 公園', []],
] as const)('checks the literal text of distant candidates for a quoted phrase (%s)', async (_kind, raw, expected) => {
  const rows = Array.from({ length: 36 }, (_, index) => ({
    ...fragment(String(index), index === 31 ? raw : '雨上がりの静かな公園'),
    words: index === 24 ? [2, 3, 4, 5] : index === 31 ? [4, 5, 6] : [1, 10],
  }));
  search.mockResolvedValueOnce({ results: [] }).mockResolvedValueOnce({ results: rows });
  const hits = await new PagefindAdapter(url, 'ja').search(quoted, 4);
  const options = { filters: { language: 'ja' } };
  expect(search.mock.calls).toEqual([[quoted, options], [phrase, options]]);
  expect(hits.map(hit => hit.id)).toEqual(expected);
  expect(rows.map(row => row.data.mock.calls.length)).toEqual(
    rows.map((_, index) => [0, 1, 24, 31].includes(index) ? 1 : 0),
  );
});

it('preserves a nonempty exact search even when a later candidate has more adjacent positions', async () => {
  const later = { ...fragment('later', phrase), words: [1, 2, 3] };
  search.mockResolvedValueOnce({ results: [fragment('first'), later] });
  const hits = await new PagefindAdapter(url, 'ja').search(quoted, 1);
  expect(hits.map(hit => hit.id)).toEqual(['first']);
  expect(search).toHaveBeenCalledOnce();
  expect(later.data).not.toHaveBeenCalled();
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
