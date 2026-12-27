import { describe, it, expect } from 'vitest';
import { validateKnowledgeGraph, projectKnowledgeGraph, incidenceGraph, type KnowledgeGraphData } from './model.js';
describe('Knowledge graph projection contract', () => {
  it('charges every repeated port and can still fit a smaller complete relation', () => {
    const port = { entity: 'a', role: 'input' };
    const link = { id: 'link', label: 'Step', kind: 'proof', inputs: [port], outputs: [port] };
    const data = {
      entities: [{ id: 'a', label: 'A', kind: 'claim' }],
      relations: [{ ...link, id: 'huge', inputs: Array(10_000).fill(port) }, link],
    };
    for (const selection of [undefined, { type: 'entity' as const, id: 'a' }]) {
      const view = projectKnowledgeGraph(data, selection, 3);
      expect(view).toMatchObject({ limited: true, omittedRelations: 1, relations: [link] });
      expect(incidenceGraph(view).edges).toHaveLength(2);
    }
    const selected = projectKnowledgeGraph(data, { type: 'relation', id: 'huge' }, 3);
    expect(selected).toMatchObject({ limited: true, omittedRelations: 1, relations: [] });
    expect(data.relations[0]!.inputs).toHaveLength(10_000);
  });

  it('applies the edge limit across relations, including the exact boundary', () => {
    const port = { entity: 'a', role: 'reference' };
    const data = {
      entities: [{ id: 'a', label: 'A', kind: 'claim' }],
      relations: ['one', 'two', 'three'].map((id) => ({
        id, label: id, kind: 'proof', inputs: [port, port, port], outputs: [port],
      })),
    };
    const graph = projectKnowledgeGraph(data, { type: 'entity', id: 'a' }, 4);
    expect(graph.omittedRelations).toBe(1);
    expect(incidenceGraph(graph).edges).toHaveLength(8);
  });

  it('does not turn a joint justification into separate pairwise justifications', () => {
    const data: KnowledgeGraphData = {
      entities: ['a', 'b', 'c'].map((id) => ({ id, label: id, kind: 'claim' })),
      relations: [
        {
          id: 'r',
          label: 'joint support',
          kind: 'support',
          inputs: [
            { entity: 'a', role: 'premise' },
            { entity: 'b', role: 'assumption' },
            { entity: 'a', role: 'repeated argument' },
          ],
          outputs: [{ entity: 'c', role: 'conclusion' }],
        },
      ],
    };
    validateKnowledgeGraph(data);
    const p = projectKnowledgeGraph(data, undefined),
      g = incidenceGraph(p);
    expect(g.nodes).toHaveLength(4);
    expect(g.edges).toHaveLength(4);
    expect(new Set(g.edges.map((e) => e.id)).size).toBe(4);
    expect(g.edges.every((e) => e.source.includes('relation') || e.target.includes('relation'))).toBe(true);
    const limited = projectKnowledgeGraph(data, { type: 'entity', id: 'a' }, 3);
    expect(limited.entities.map((e) => e.id)).toEqual(['a']);
    expect(limited.relations).toEqual([]);
    expect(limited.omittedRelations).toBe(1);
  });
  it('requires explicit identities and complete references', () => {
    const a = { id: 'a', kind: 'source', label: 'A' };
    expect(() => validateKnowledgeGraph({ entities: [a, a], relations: [] })).toThrow();
    expect(() =>
      validateKnowledgeGraph({
        entities: [a],
        relations: [
          {
            id: 'r',
            kind: 'citation',
            label: 'R',
            inputs: [{ entity: 'a', role: 'source' }],
            outputs: [{ entity: 'absent', role: 'target' }],
          },
        ],
      })
    ).toThrow('dangling_port');
    expect(() => projectKnowledgeGraph({ entities: [], relations: [] }, undefined, 0)).toThrow();
  });
  it('validates subgraph destinations and preserves unresolved occurrences within the atomic budget', () => {
    const stub = { id: 'x', kind: 'source', label: 'X', unresolved: true };
    const data = {
      entities: [stub, { id: 'y', kind: 'claim', label: 'Y' }],
      relations: [
        {
          id: 'x',
          label: 'Joint',
          kind: 'joint',
          inputs: [
            { entity: 'x', role: '1' },
            { entity: 'x', role: '2' },
          ],
          outputs: [{ entity: 'y', role: '3' }],
          subgraph: { graphId: 'detail' },
        },
      ],
    };
    validateKnowledgeGraph(data);
    const focus = { type: 'relation', id: 'x' } as const;
    const graph = incidenceGraph(projectKnowledgeGraph(data, focus, 3));
    expect(graph.nodes[0]).toMatchObject({ unresolved: true });
    expect(graph.edges.map((edge) => edge.label)).toEqual(['1', '2', '3']);
    expect(projectKnowledgeGraph(data, focus, 2)).toMatchObject({ relations: [], omittedRelations: 1 });
    expect(() => validateKnowledgeGraph({ ...data, entities: [stub] })).toThrow('dangling_port');
    expect(() =>
      validateKnowledgeGraph({
        ...data,
        relations: [{ ...data.relations[0], subgraph: { graphId: '' } }],
      })
    ).toThrow('invalid_graph_location');
  });
  it('preserves cycles, repeated ports and endpoint closure over generated graphs', () => {
    for (let n = 2; n < 120; n++) {
      const data: KnowledgeGraphData = {
        entities: Array.from({ length: n }, (_, i) => ({ id: `e${i}`, kind: 'concept', label: `E${i}` })),
        relations: Array.from({ length: n }, (_, i) => ({
          id: `r${i}`,
          kind: 'relation',
          label: `R${i}`,
          inputs: [
            { entity: `e${i}`, role: 'input' },
            { entity: `e${(i + 1) % n}`, role: 'context' },
          ],
          outputs: [{ entity: `e${(i * 7) % n}`, role: 'output' }],
        })),
      };
      validateKnowledgeGraph(data);
      const p = projectKnowledgeGraph(data, { type: 'entity', id: 'e0' }, 9),
        g = incidenceGraph(p),
        ids = new Set(g.nodes.map((x) => x.id));
      expect(g.nodes.length).toBeLessThanOrEqual(9);
      expect(g.edges.every((e) => ids.has(e.source) && ids.has(e.target))).toBe(true);
      for (const r of p.relations)
        expect(g.edges.filter((e) => e.relationId === r.id)).toHaveLength(r.inputs.length + r.outputs.length);
      expect(data.relations).toHaveLength(n);
    }
  });
});
