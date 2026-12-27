import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';
import type { StackLaunchConfirmation } from '../shared/dto/project.js';
import { stackExecutionKey, type StackExecutionScope } from '../shared/dto/stack-execution.js';
import { confirmRemoteHandoff, validateRemotePlacement, type RemoteHandoffEvidence, type RemotePlacement } from './remote-placement.js';
import { stackNodeKey } from './stack-placement.js';

export interface StackTarget { host: string; port: number; applications: boolean; nodeId?: string }
interface TargetState { version: 1 | 2 | 3; revision: number; nodes: StackTarget[]; placement?: RemotePlacement }

function merge(...sets: readonly StackTarget[][]): StackTarget[] {
  const nodes = new Map<string, StackTarget>();
  const endpoints = new Map<string, string>();
  for (const targets of sets) for (const target of targets) {
    if (!target || typeof target.host !== 'string' || !target.host || /[\s/\\\0]/.test(target.host) ||
        !Number.isInteger(target.port) || target.port < 1 || target.port > 65535 || typeof target.applications !== 'boolean' ||
        (target.nodeId !== undefined && (typeof target.nodeId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(target.nodeId)))) {
      throw new Error('Corrupt stack target inventory');
    }
    const key = stackNodeKey(target.host, target.port);
    const previous = nodes.get(key);
    if (target.nodeId) {
      const pinned = endpoints.get(target.nodeId);
      if (pinned && pinned !== key) throw new Error(`Recipient ${target.nodeId} is already pinned to ${pinned}; reconcile the previous allocation first`);
      endpoints.set(target.nodeId, key);
    }
    if (previous?.nodeId && target.nodeId && previous.nodeId !== target.nodeId) {
      throw new Error(`Recipient identity changed for ${key}; reconcile the previous allocation first`);
    }
    nodes.set(key, { ...previous, ...target, ...(previous?.nodeId && { nodeId: previous.nodeId }),
      applications: target.applications || previous?.applications === true });
  }
  return [...nodes.values()].sort((a, b) => stackNodeKey(a.host, a.port).localeCompare(stackNodeKey(b.host, b.port)));
}

function read(value: TargetState | null, scope: StackExecutionScope): TargetState {
  if (value == null) return { version: 1, revision: 0, nodes: [] };
  // Writers predating handoff must reject a live replacement instead of treating its historical stop as current.
  if (value.version !== (value.placement?.handoff ? 3 : value.placement ? 2 : 1) ||
      !Number.isSafeInteger(value.revision) || value.revision < 0 || !Array.isArray(value.nodes)) {
    throw new Error('Corrupt stack target journal');
  }
  if (value.placement) validateRemotePlacement(value.placement, scope);
  return { ...value, nodes: merge(value.nodes) };
}

/** Deployment destinations remain obligations until every node confirms a stop. */
export class StackTargets {
  constructor(private readonly store: Pick<DaemonStateStore, 'kvGetSync' | 'kvUpdateSync'>) {}
  private key(scope: StackExecutionScope): string { return `lifecycle:stack-targets:${stackExecutionKey(scope)}`; }
  inspect(scope: StackExecutionScope, declared: StackTarget[] = []): TargetState {
    const state = read(this.store.kvGetSync<TargetState>(this.key(scope), { strict: true }), scope);
    return { ...state, nodes: merge(state.nodes, declared) };
  }
  remember(scope: StackExecutionScope, targets: StackTarget[]): void {
    this.store.kvUpdateSync<TargetState>(this.key(scope), current => {
      const state = read(current, scope);
      if (state.revision === Number.MAX_SAFE_INTEGER) throw new Error('Stack target revision exhausted');
      return { ...state, revision: state.revision + 1, nodes: merge(state.nodes, targets) };
    });
  }
  /** A retained allocation keeps its one live obligation across the selection CAS. */
  select(scope: StackExecutionScope, expectedRevision: number, placement: RemotePlacement, recheck: () => void): void {
    if (placement.handoff !== undefined) throw Error('A live placement requires a confirmed handoff');
    validateRemotePlacement(placement, scope);
    this.store.kvUpdateSync<TargetState>(this.key(scope), current => {
      const state = read(current, scope);
      const prior = state.placement, kept = placement.receipt.preservation, node = state.nodes[0];
      const baseline = placement.receipt.migrationBaseline;
      const validTargets = kept ? state.nodes.length === 1 && node?.applications && node.nodeId === placement.from.nodeId &&
        node.host === placement.from.host && node.port === placement.from.port && prior?.receipt.digest === kept.sourcePlacement &&
        prior.registration === placement.registration && prior.selected?.nodeId === node.nodeId && prior.selected.pin === placement.from.pin &&
        prior.selected.host === node.host && prior.selected.port === node.port && baseline && 'release' in baseline &&
        baseline.release === prior.selected.release && baseline.manifestSha256 === prior.selected.manifestSha256 : !state.nodes.length;
      if (!validTargets || state.revision !== expectedRevision || state.revision === Number.MAX_SAFE_INTEGER ||
          placement.receipt.generation !== expectedRevision + 1) throw Error('Stack target generation or outstanding deployment obligations changed');
      recheck();
      // Earlier writers reject v2 before deployment or stop; they cannot discard this binding in a v1 update.
      return { ...state, version: 2, revision: state.revision + 1, placement };
    });
  }
  /** Publish both the selection and the witnessed launch with one FULL transaction.
   * The serving recipient remains a stop obligation throughout the exchange. */
  confirmHandoff(scope: StackExecutionScope, evidence: RemoteHandoffEvidence, recheck: () => void): RemotePlacement {
    const next = this.store.kvUpdateSync<TargetState>(this.key(scope), current => {
      const state = read(current, scope), [node] = state.nodes;
      const source = state.placement?.selected;
      if (!state.placement || !source || state.revision !== evidence.revision || state.revision === Number.MAX_SAFE_INTEGER ||
          state.nodes.length !== 1 || !node?.applications || node.nodeId !== source.nodeId ||
          node.host !== source.host || node.port !== source.port)
        throw Error('Stack target changed before handoff confirmation');
      const placement = confirmRemoteHandoff(scope, state.placement, evidence);
      recheck();
      return { ...state, version: 3, revision: state.revision + 1, placement };
    });
    return next.placement!;
  }
  activated(scope: StackExecutionScope, digest: string, confirmation?: StackLaunchConfirmation): void {
    this.store.kvUpdateSync<TargetState>(this.key(scope), current => {
      const state = read(current, scope);
      if (state.placement?.receipt.digest !== digest) throw Error('Remote placement changed before confirming activation');
      const selected = state.placement.selected;
      if (confirmation && (!selected || confirmation.id !== selected.release || confirmation.manifestSha256 !== selected.manifestSha256 ||
          confirmation.nodeId !== selected.nodeId || confirmation.node !== stackNodeKey(selected.host, selected.port)))
        throw Error('Launch confirmation does not match the selected release and recipient');
      const retained = state.placement.confirmation;
      if (retained && confirmation) {
        const ids = [...new Set([...(retained.journalRuns ?? []), ...(confirmation.journalRuns ?? [])])];
        if (ids.length === (retained.journalRuns?.length ?? 0)) return state;
        if (ids.length > 16) throw Error('A launch can reference up to 16 related Pipeline journals');
        confirmation = { ...retained, journalRuns: ids };
      } else if (state.placement.activated && !confirmation) return state;
      if (state.revision === Number.MAX_SAFE_INTEGER) throw Error('Stack target revision exhausted');
      return { ...state, revision: state.revision + 1, placement: { ...state.placement, activated: true, ...(confirmation && { confirmation }) } };
    });
  }
  /** A rejected migration left the original schema and selection intact, but
   * the relaunched processes have new identities. Never inherit old journals. */
  confirmRelaunch(scope: StackExecutionScope, revision: number, selection: string, confirmation: StackLaunchConfirmation): void {
    this.store.kvUpdateSync<TargetState>(this.key(scope), current => {
      const state = read(current, scope), placement = state.placement, source = placement?.selected;
      if (!placement?.activated || placement.handoff || !source || !placement.confirmation ||
          placement.receipt.digest !== selection || state.revision !== revision || revision === Number.MAX_SAFE_INTEGER ||
          source.release !== confirmation.id || source.manifestSha256 !== confirmation.manifestSha256 ||
          confirmation.nodeId !== source.nodeId || confirmation.node !== stackNodeKey(source.host, source.port) ||
          !confirmation.apps.length || confirmation.apps.length !== placement.confirmation.apps.length ||
          placement.confirmation.apps.some(old => !confirmation.apps.some(a => a.name === old.name) ||
            confirmation.apps.some(a => a.generation === old.generation)))
        throw Error('The retained incumbent or its application set changed before relaunch confirmation');
      return { ...state, revision: revision + 1, placement: { ...placement, confirmation } };
    });
  }
  confirmStopped(scope: StackExecutionScope, revision: number): void {
    this.store.kvUpdateSync<TargetState>(this.key(scope), current => {
      const state = read(current, scope);
      if (state.revision !== revision) throw new Error('Deployment targets changed during stop; inspect and reconcile again');
      if (state.revision === Number.MAX_SAFE_INTEGER) throw new Error('Stack target revision exhausted');
      return { ...state, revision: state.revision + 1, nodes: [] };
    });
  }
}
