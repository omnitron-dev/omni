import type { KnowledgeViewport } from './viewport.js';

/** A graph-local identity and optional starting position for a nested view. */
export interface KnowledgeLocation {
  graphId: string;
  focus?: KnowledgeSelection;
  viewport?: KnowledgeViewport;
}

export function validateKnowledgeViewport(view: KnowledgeViewport): void {
  if (![view.x, view.y, view.zoom].every(Number.isFinite) || view.zoom <= 0) throw Error('invalid_graph_viewport');
}

export function validateKnowledgeLocation({ graphId, focus, viewport }: KnowledgeLocation): void {
  if (typeof graphId !== 'string' || !graphId) throw Error('invalid_graph_location');
  if (
    focus !== undefined &&
    (!focus?.id || typeof focus.id !== 'string' || !['entity', 'relation'].includes(focus.type))
  )
    throw Error('invalid_graph_location');
  if (viewport !== undefined) validateKnowledgeViewport(viewport);
}

/** Host-supplied observations; badges do not change graph semantics or entailment. */
export interface KnowledgeBadge {
  label: string;
  tone?: 'default' | 'info' | 'success' | 'warning' | 'error';
}
/** Typed incidence projection. Layout never changes the graph or creates an entailment. */
export interface KnowledgeEntity {
  id: string;
  kind: string;
  label: string;
  description?: string;
  badges?: readonly KnowledgeBadge[];
  /** A declared endpoint whose object has not been loaded. The label must be safe to display. */
  unresolved?: boolean;
  subgraph?: KnowledgeLocation;
}
export interface KnowledgePort {
  entity: string;
  role: string;
}
export interface KnowledgeRelation {
  id: string;
  kind: string;
  label: string;
  inputs: readonly KnowledgePort[];
  outputs: readonly KnowledgePort[];
  description?: string;
  badges?: readonly KnowledgeBadge[];
  subgraph?: KnowledgeLocation;
}
export interface KnowledgeGraphData {
  entities: readonly KnowledgeEntity[];
  relations: readonly KnowledgeRelation[];
}
export type KnowledgeSelection = { type: 'entity' | 'relation'; id: string };
export interface KnowledgeProjection {
  entities: KnowledgeEntity[];
  relations: KnowledgeRelation[];
  total: number;
  omittedRelations: number;
  limited: boolean;
}
const text = (value: unknown) => typeof value === 'string' && !!value;
function validObject(item: KnowledgeEntity | KnowledgeRelation) {
  return (
    text(item?.id) &&
    text(item.kind) &&
    text(item.label) &&
    (item.description === undefined || typeof item.description === 'string') &&
    (item.badges === undefined ||
      (Array.isArray(item.badges) &&
        item.badges.every(
          (badge) =>
            typeof badge?.label === 'string' &&
            (badge.tone === undefined || ['default', 'info', 'success', 'warning', 'error'].includes(badge.tone))
        )))
  );
}
export function validateKnowledgeGraph(data: KnowledgeGraphData): void {
  if (!Array.isArray(data?.entities) || !Array.isArray(data.relations)) throw Error('invalid_graph');
  const ids = new Set<string>();
  for (const entity of data.entities) {
    if (
      !validObject(entity) ||
      ids.has(entity.id) ||
      (entity.unresolved !== undefined && typeof entity.unresolved !== 'boolean')
    )
      throw Error('invalid_entity');
    if (entity.subgraph) validateKnowledgeLocation(entity.subgraph);
    ids.add(entity.id);
  }
  const relations = new Set<string>();
  for (const relation of data.relations) {
    if (
      !validObject(relation) ||
      relations.has(relation.id) ||
      !Array.isArray(relation.inputs) ||
      !Array.isArray(relation.outputs) ||
      !relation.inputs.length ||
      !relation.outputs.length
    )
      throw Error('invalid_relation');
    if (relation.subgraph) validateKnowledgeLocation(relation.subgraph);
    relations.add(relation.id);
    for (const side of [relation.inputs, relation.outputs]) {
      for (const port of side) if (!ids.has(port?.entity) || !text(port.role)) throw Error('dangling_port');
    }
  }
}

/** Each ordered port creates a separate edge, handle and measured label.
 * Reserve two per visible node so ordinary binary relations always fit. */
const edgeBudget = (budget: number) => 2 * budget;
const edgeCount = (relation: KnowledgeRelation) => relation.inputs.length + relation.outputs.length;

export function exceedsKnowledgeBudget(data: KnowledgeGraphData, budget: number): boolean {
  if (data.entities.length + data.relations.length > budget) return true;
  let remaining = edgeBudget(budget);
  return data.relations.some((relation) => (remaining -= edgeCount(relation)) < 0);
}

/** A relation is included atomically, with all of its ordered input/output occurrences.
 * A tight budget reports omitted relations; it never renders half a justification. */
export function projectKnowledgeGraph(
  data: KnowledgeGraphData,
  selection: KnowledgeSelection | undefined,
  budget = 300
): KnowledgeProjection {
  if (!Number.isSafeInteger(budget) || budget < 1) throw Error('invalid_graph_budget');
  const total = data.entities.length + data.relations.length;
  let remaining = edgeBudget(budget);
  if (!selection) {
    if (total > budget) return { entities: [], relations: [], total, omittedRelations: data.relations.length, limited: true };
    const relations = data.relations.filter((relation) => {
      const count = edgeCount(relation);
      if (count > remaining) return false;
      remaining -= count;
      return true;
    });
    const omittedRelations = data.relations.length - relations.length;
    return { entities: [...data.entities], relations, total, omittedRelations, limited: omittedRelations > 0 };
  }
  const selectedEntities = new Set<string>(),
    selectedRelations: KnowledgeRelation[] = [];
  if (selection.type === 'entity' && data.entities.some((e) => e.id === selection.id))
    selectedEntities.add(selection.id);
  let omittedRelations = 0;
  const referencesFocus = (port: KnowledgePort) => port.entity === selection.id;
  for (const relation of data.relations) {
    if (selection.type === 'relation' ? relation.id !== selection.id :
        !relation.inputs.some(referencesFocus) && !relation.outputs.some(referencesFocus)) continue;
    if (edgeCount(relation) > remaining) {
      omittedRelations++;
      continue;
    }
    const endpoints = new Set([...relation.inputs, ...relation.outputs].map((p) => p.entity));
    const additional = [...endpoints].filter((id) => !selectedEntities.has(id)).length + 1;
    if (selectedEntities.size + selectedRelations.length + additional > budget) {
      omittedRelations++;
      continue;
    }
    for (const id of endpoints) selectedEntities.add(id);
    selectedRelations.push(relation);
    remaining -= edgeCount(relation);
  }
  return {
    entities: data.entities.filter((e) => selectedEntities.has(e.id)),
    relations: selectedRelations,
    total,
    omittedRelations,
    limited: total !== selectedEntities.size + selectedRelations.length,
  };
}
export const entityNodeId = (id: string) => JSON.stringify(['entity', id]);
export const relationNodeId = (id: string) => JSON.stringify(['relation', id]);
export function incidenceGraph(projection: KnowledgeProjection) {
  const nodes = [
    ...projection.entities.map((e) => ({
      id: entityNodeId(e.id),
      selection: { type: 'entity' as const, id: e.id },
      label: e.label,
      kind: e.kind,
      description: e.description,
      badges: e.badges,
      unresolved: e.unresolved,
    })),
    ...projection.relations.map((r) => ({
      id: relationNodeId(r.id),
      selection: { type: 'relation' as const, id: r.id },
      label: r.label,
      kind: r.kind,
      description: r.description,
      badges: r.badges,
      inputs: r.inputs.length,
      outputs: r.outputs.length,
    })),
  ];
  const edges = projection.relations.flatMap((r) =>
    (['inputs', 'outputs'] as const).flatMap((side) =>
      r[side].map((port, index) => ({
        id: JSON.stringify([r.id, side, index]),
        source: side === 'inputs' ? entityNodeId(port.entity) : relationNodeId(r.id),
        target: side === 'inputs' ? relationNodeId(r.id) : entityNodeId(port.entity),
        label: port.role,
        ...(side === 'inputs' ? { targetHandle: `inputs:${index}` } : { sourceHandle: `outputs:${index}` }),
        relationId: r.id,
        side,
        index,
      }))
    )
  );
  return { nodes, edges };
}
