import { it, expect } from 'vitest';
import { CorpusGraph } from '../src/corpus/graph.js';

function page(id: string, path: string, routePath = '/' + id) {
  return { id, path, routePath, hash: id, title: id, anchors: [id], mathObjects: [], backlinks: [] };
}

it('indexes absolute routes and mirrors once per revision, including ambiguous aliases', () => {
  const graph = new CorpusGraph();
  let reads = 0;
  for (let i = 0; i < 1000; i++) {
    const doc = page('ref-' + i, 'api/' + i + '.md');
    graph.addDocument({ ...doc, get routePath() { reads++; return '/manual/' + i; } });
  }
  graph.addDocument(page('later', 'late.md', '/manual/999.md'));
  for (let i = 0; i < 5000; i++) {
    expect(graph.resolveLink('ref-0', '/manual/' + (i % 1000) + (i % 2 ? '.md' : '/')).targetDocId).toBe('ref-' + i % 1000);
  }
  expect(reads).toBeLessThan(5000);
  graph.addDocument(page('ref-999', 'api/new.mdx', '/updated'));
  expect(graph.resolveLink('ref-0', '/manual/999.md').targetDocId).toBe('later');
  expect(graph.resolveLink('ref-0', '/manual/999').resolved).toBe(false);
  expect(graph.resolveAnchor('/updated.md#ref-999').resolved).toBe(true);
});

it('preserves order for index files and raw paths, ID priority and suffix ambiguity', () => {
  const graph = new CorpusGraph();
  graph.addDocument(page('start', 'api/start.md'));
  graph.addDocument(page('landing', 'api/topic/index.mdx'));
  graph.addDocument(page('topic', 'api/topic.pdx'));
  graph.addDocument(page('first', 'docs/record.md', '/x'));
  graph.addDocument(page('second', 'docs/record', '/y'));
  graph.addDocument(page('other', 'guide/a/ref.md'));
  const resolve = (href: string) => graph.resolveLink('start', href).targetDocId;
  expect(resolve('topic')).toBe('landing');
  expect(resolve('./topic/')).toBe('landing');
  expect(resolve('..\\docs\\record')).toBe('first');
  expect(resolve('docs/record')).toBe('first');
  expect(resolve('a/ref')).toBe('other');
  expect(resolve('./a/ref')).toBeUndefined();
  graph.addDocument(page('another', 'book/a/ref.md'));
  expect(resolve('a/ref')).toBeUndefined();
  graph.addDocument(page('another', 'book/b/new.md'));
  expect(resolve('a/ref')).toBe('other');
  graph.addDocument(page('docs/record', 'elsewhere/index.md'));
  expect(resolve('docs/record')).toBe('docs/record');
  graph.addDocument(page('landing', 'new/index.md'));
  expect(resolve('topic')).toBe('topic');
});
