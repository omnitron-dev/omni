import { describe, expect, it } from 'vitest';
import { CorpusGraph } from './graph.js';
import { projectCorpus } from './projection.js';
import type { CorpusDocument, CorpusMathClaim, CorpusMathObject, CorpusMathProof } from '../index.js';

function claim(objectId: string, fingerprint = 'v1', scope = 'real'): CorpusMathClaim {
  return { objectId, scope, fingerprint };
}

function proof(id: string, ...premises: CorpusMathClaim[]): CorpusMathProof {
  return { id, premises };
}

function entry(id: string, target: CorpusMathClaim, proofs: CorpusMathProof[], from = 0): CorpusMathObject {
  return {
    id, type: 'theorem', number: '1',
    publication: { claim: target, edition: 'first', span: { from, to: from + 8 }, proofs },
  };
}

function page(id: string, ...mathObjects: CorpusMathObject[]): CorpusDocument {
  return { id, path: id + '.md', title: id, locale: 'en', hash: id, anchors: [], mathObjects, backlinks: [] };
}

describe('published math objects', () => {
  it('scopes local anchors by chapter and keeps distinct positions on one line stable across edits', () => {
    const graph = new CorpusGraph();
    const a = claim('geometry'), b = claim('arithmetic');
    const chapter = (shift: number) => page('one', entry('t1', a, [], shift), entry('again', a, [], shift + 12));
    graph.addDocument(chapter(0));
    graph.addDocument(page('two', entry('t1', b, [])));
    const initial = graph.getMathOccurrences(a);
    expect(initial.map(o => o.span)).toEqual([{ from: 0, to: 8 }, { from: 12, to: 20 }]);
    expect(new Set(initial.map(o => o.id)).size).toBe(2);
    expect(graph.resolveMathRef('t1')).toBeUndefined();
    expect(graph.resolveMathRef('t1', 'two')?.publication?.claim).toEqual(b);
    expect(graph.resolveAnchor('one#again')).toEqual({ resolved: true, targetDocId: 'one', anchor: 'again' });

    graph.addDocument({ ...chapter(36), hash: 'new revision' });
    expect(graph.getMathOccurrences(a).map(o => o.id)).toEqual(initial.map(o => o.id));
    expect(graph.getMathOccurrences(a).map(o => o.span.from)).toEqual([36, 48]);
    expect(graph.getMathOccurrences(b)[0]?.id).not.toBe(initial[0]?.id);
    graph.removeDocument('one');
    expect(graph.resolveMathRef('t1')?.docId).toBe('two');
    expect(graph.getMathOccurrences(a)).toEqual([]);
  });

  it('shares evidence across matching editions and keeps distinct hypotheses and foundations separate', () => {
    const graph = new CorpusGraph();
    const general = claim('bound', 'continuous'), stronger = claim('bound', 'differentiable');
    const other = claim('bound', 'continuous', 'complex');
    graph.addDocument(page('original', entry('bound', general, [proof('given')])));
    const translation = entry('bound', general, []);
    graph.addDocument({ ...page('translation', {
      ...translation, publication: { ...translation.publication!, edition: 'second' },
    }), locale: 'de' });
    graph.addDocument({ ...page('adaptation', entry('bound', stronger, [])), locale: 'fr' });
    graph.addDocument(page('other', entry('bound', other, [])));
    expect(graph.getMathOccurrences('bound')).toHaveLength(4);
    expect(graph.getMathOccurrences(general).map(o => [o.locale, o.edition])).toEqual([
      ['en', 'first'], ['de', 'second'],
    ]);
    expect(graph.getMathSupport(general).supported).toBe(true);
    expect(graph.getMathSupport(stronger).supported).toBe(false);
    expect(graph.getMathSupport(other).supported).toBe(false);
    graph.removeDocument('original');
    expect(graph.getMathOccurrences(general).map(o => o.docId)).toEqual(['translation']);
    expect(graph.getMathSupport(general).supported).toBe(false);
  });

  it('retracts just the alternatives using a changed premise and preserves independent proof chains', () => {
    const graph = new CorpusGraph();
    const a = claim('a'), b = claim('b'), c = claim('c'), d = claim('d'), e = claim('e');
    const result = entry('d', d, [proof('joint', a, b), proof('direct', c)]);
    graph.addDocument(page('result', result, entry('e', e, [proof('uses', d)])));
    expect(graph.getMathSupport(d).alternatives.map(p => p.missing)).toEqual([[a, b], [c]]);
    graph.addDocument(page('given', entry('a', a, [proof('given')]), entry('c', c, [proof('given')])));
    graph.addDocument(page('input', entry('b', b, [proof('given')])));
    expect(graph.getMathSupport(d).alternatives.map(p => p.missing)).toEqual([[], []]);
    const revised = claim('b', 'v2');
    graph.addDocument(page('input', entry('b', revised, [proof('given')])));
    expect(graph.getMathDependents(b).map(o => o.claim)).toEqual([d]);
    expect(graph.getMathDependents(revised)).toEqual([]);
    const state = graph.getMathSupport(d);
    expect(state.supported).toBe(true);
    expect(state.alternatives.map(p => [p.proofId, p.missing])).toEqual([['joint', [b]], ['direct', []]]);
    expect(graph.getMathSupport(e).supported).toBe(true);
    graph.removeDocument('given');
    expect(graph.getMathSupport(e).supported).toBe(false);
    graph.removeDocument('result');
    expect(graph.getMathDependents(b)).toEqual([]);
  });

  it('withdraws an unsupported cycle and recovers its independent exit after a source returns', () => {
    const graph = new CorpusGraph();
    const a = claim('a'), b = claim('b'), base = claim('base');
    graph.addDocument(page('cycle', entry('a', a, [proof('back', b)]), entry('b', b, [proof('forward', a)])));
    graph.addDocument(page('exit', entry('a', a, [proof('independent', base)])));
    const source = page('source', entry('base', base, [proof('given')]));
    expect(graph.getMathSupport(a).supported).toBe(false);
    graph.addDocument(source);
    expect(graph.getMathSupport(b).supported).toBe(true);
    graph.removeDocument('source');
    expect(graph.getMathSupport(a).supported).toBe(false);
    expect(graph.getMathSupport(b).supported).toBe(false);
    graph.addDocument(source);
    expect(graph.getMathSupport(b).supported).toBe(true);
    graph.removeDocument('exit');
    expect(graph.getMathSupport(a).supported).toBe(false);
    expect(graph.getMathDependents(base)).toEqual([]);
  });

  it('rejects malformed replacements before changing any index or accepting implicit support', () => {
    const graph = new CorpusGraph(), target = claim('t');
    const valid = entry('t', target, [proof('given')]);
    const original = page('chapter', valid);
    graph.addDocument(original);
    const accepted = graph.getDocument('chapter');
    const revision = graph.getMathOccurrences(target)[0];
    expect(graph.getMathSupport(target).supported).toBe(true);
    const reject = (...entries: CorpusMathObject[]) => {
      expect(() => graph.addDocument(page('chapter', ...entries))).toThrow();
      expect(graph.getDocument('chapter')).toBe(accepted);
      expect(graph.getMathOccurrences(target)[0]).toBe(revision);
      expect(graph.getMathSupport(target).supported).toBe(true);
    };
    const missingScope = { objectId: 't', fingerprint: 'v1' } as CorpusMathClaim;
    reject(valid, valid);
    reject(entry('t', claim('t', ''), []));
    reject(entry('t', missingScope, [proof('given')]));
    reject(entry('t', target, [proof('missing', missingScope)]));
    reject({ ...valid, docId: 'other' });
    reject(entry('t', target, [], -1));
    reject(entry('t', target, [proof('mixed', claim('p', 'v1', 'complex'))]));
    reject(entry('t', target, [proof('a'), proof('a')]));
    reject(entry('t', target, [proof('a', target, target)]));
    expect(() => graph.addMathObject({ id: 't', type: 'lemma', docId: 'chapter' })).toThrow(/addDocument/);
    graph.addDocument(page('chapter', { ...entry('t', target, []), status: 'verified' }));
    expect(graph.getMathSupport(target)).toEqual({ supported: false, alternatives: [] });
  });

  it('projects the registered evidence until an explicit document replacement', () => {
    const graph = new CorpusGraph();
    const ordinary = page('other', { id: 'legacy', type: 'lemma' });
    const a = claim('a'), b = claim('b');
    const given = [proof('given')], empty: CorpusMathProof[] = [];
    const source = page('chapter', entry('first', a, given), entry('second', b, empty));
    graph.addDocument(ordinary);
    graph.addDocument(source);
    expect(graph.getDocument('other')).toBe(ordinary);
    const registered = graph.getDocument('chapter')!;
    expect(() => { registered.mathObjects = []; }).toThrow();
    expect(() => registered.mathObjects.pop()).toThrow();

    // A caller may prepare the next edition using the same mutable arrays.
    empty.push(...given.splice(0));
    const check = (first: boolean) => {
      for (const view of [graph, projectCorpus(graph)]) {
        expect(view.getMathSupport(a).supported).toBe(first);
        expect(view.getMathSupport(b).supported).toBe(!first);
      }
    };
    check(true);
    graph.addDocument(source);
    source.mathObjects.length = 0;
    check(false);
  });

  it('uses only declarations in the audience projection, including within a shared chapter', () => {
    const graph = new CorpusGraph();
    const base = claim('base'), target = claim('target');
    graph.addDocument({
      ...page('chapter', entry('assumption', base, [proof('given')]), entry('result', target, [proof('uses', base)])),
      ast: {
        frontmatter: {}, diagnostics: [], toc: [],
        children: [
          { type: 'mathEnvironment', envKind: 'axiom', id: 'assumption', children: [], access: 'internal' },
          { type: 'mathEnvironment', envKind: 'theorem', id: 'result', children: [] },
        ],
      },
    });
    const anonymous = projectCorpus(graph);
    expect(anonymous.getMathOccurrences(base)).toEqual([]);
    expect(anonymous.getMathSupport(target).alternatives[0]?.missing).toEqual([base]);
    expect(projectCorpus(graph, { roles: ['staff'] }).getMathSupport(target).supported).toBe(true);
  });

  it('recomputes deep transitive support without recursion', () => {
    const graph = new CorpusGraph();
    const entries = Array.from({ length: 10_000 }, (_, i) =>
      entry(String(i + 1), claim(String(i + 1)), [proof('step', claim(String(i)))], i * 8)
    );
    graph.addDocument(page('chain', ...entries));
    graph.addDocument(page('base', entry('0', claim('0'), [proof('given')])));
    expect(graph.getMathSupport(claim('10000')).supported).toBe(true);
    graph.removeDocument('base');
    expect(graph.getMathSupport(claim('10000')).supported).toBe(false);
  });

  it('drops obsolete route and translation entries, preserving surviving owners and incoming references', () => {
    const graph = new CorpusGraph();
    const legacy = { id: 'shared', type: 'lemma' };
    graph.addDocument({ ...page('source', legacy), routePath: '/manual' });
    graph.addDocument({ ...page('de/source', legacy), locale: 'de', relations: { dependsOn: ['source'] } });
    expect(() => graph.addDocument({ ...page('de/other', legacy), locale: 'de' })).toThrow(/Duplicate/);
    expect(graph.getOutdatedTranslations()).toEqual([{ locale: 'de', canonicalId: 'source' }]);
    expect(graph.resolveLink('', '/manual').resolved).toBe(true);
    expect(graph.removeDocument('source')).toBe(true);
    expect(graph.removeDocument('source')).toBe(false);
    expect(graph.resolveMathRef('shared')?.docId).toBe('de/source');
    expect(graph.getBacklinks('source')).toEqual(['de/source']);
    expect(graph.resolveLink('', '/manual').resolved).toBe(false);
    graph.addDocument(page('source', legacy));
    graph.removeDocument('de/source');
    expect(graph.getOutdatedTranslations()).toEqual([]);
    expect(graph.getBacklinks('source')).toEqual([]);
    graph.addDocument(page('pub', entry('x', claim('x'), [proof('given')])));
    expect(graph.resolveLink('', '/pub').resolved).toBe(true);
    expect(graph.getMathSupport(claim('x')).supported).toBe(true);
    graph.clear();
    expect(graph.getMathSupport(claim('x')).supported).toBe(false);
    expect(graph.resolveLink('', '/pub').resolved).toBe(false);
  });
});
