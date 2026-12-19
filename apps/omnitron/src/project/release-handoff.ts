import { isDeepStrictEqual } from 'node:util';
import { applyInstalledHandoff, reviewInstalledHandoff, type InstalledHandoffHost, type InstalledHandoffInput,
  type InstalledHandoffReceipt, type InstalledHandoffReview } from '../infrastructure/installed-handoff.js';
import type { ExistingInfrastructureReview, ReleaseOverlap, ReleasePreservation, RemoteReleaseDeployment } from '../shared/dto/project.js';
import { oppositeInstalledStack, stackExecutionKey, type StackExecutionScope } from '../shared/dto/stack-execution.js';
import { topologyRevision } from './topology-plan.js';

import type { HandoffSource } from '../config/managed-handoff.js';

/** Only public immutable identities cross the mesh. The receiver supplies
 * all local file, process, probe and drain capabilities. */
export interface HandoffRequest extends StackExecutionScope {
  nodeId: string;
  source: HandoffSource;
  target: HandoffSource;
  route: string;
  membership: string;
  definition: string;
  retention: ReleasePreservation;
  /** Digests of the gateway trees provided by the two sealed releases. */
  statics?: { source: string; target: string };
}

export interface HandoffTicket {
  operationId: string;
  digest: string;
  previousRoute: string;
  nextRoute: string;
  expiresAt: number;
  request: string;
}

export interface HandoffExecution {
  request: HandoffRequest;
  ticket: HandoffTicket;
  review: string;
}

type Deployment = RemoteReleaseDeployment & { preservation: ReleaseOverlap };
const sha = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const name = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(v);

/** Both directions inspect the currently mounted tree. The candidate's
 * independent installation is verified by the receiver before issuing a
 * ticket. Bind the same unordered pair for the reverse launch, while the
 * ticket binds direction, actual route, generations and both manifests. */
export function retainedGatewayPair(review: ExistingInfrastructureReview, route: string,
  statics: NonNullable<HandoffRequest['statics']>): string {
  const gateway = review.gateway;
  if (!sha(review.digest) || !gateway || !sha(route) || gateway.route !== route ||
      !sha(gateway.retained) || !sha(statics.source) || !sha(statics.target) || gateway.tree !== statics.source)
    throw Error('The current gateway and the reviewed release trees do not match');
  return topologyRevision(['omnitron/retained-gateway-pair/v1', gateway.retained, [statics.source, statics.target].sort()]);
}

export function handoffRequestFingerprint(request: HandoffRequest) {
  stackExecutionKey(request);
  const { source, target, retention } = request;
  if (!name(request.nodeId) || !name(source?.release) || !name(target?.release) ||
      (request.statics !== undefined && (!sha(request.statics?.source) || !sha(request.statics?.target))) ||
      source.release === target.release || source.manifestSha256 === target.manifestSha256 || source.prepared === target.prepared ||
      retention?.mode !== 'applications-only' || retention.continuity !== 'interrupted' || retention.forward === retention.rollback ||
      ![request.definition, request.route, request.membership, source.manifestSha256, target.manifestSha256,
        source.prepared, target.prepared, retention.owner, retention.sourcePlacement, retention.inventory,
        retention.infrastructure, retention.forward, retention.rollback].every(sha))
    throw Error('Invalid retained release pair for handoff');
  return topologyRevision(['omnitron/installed-handoff/request/v1', request]);
}

export function handoffDeployment(request: HandoffRequest, ticket: HandoffTicket): Deployment {
  const { project, stack, nodeId, source, target, retention } = request;
  if (ticket?.request !== handoffRequestFingerprint(request) || !sha(ticket.digest) || !sha(ticket.nextRoute) ||
      !sha(ticket.previousRoute) || ticket.nextRoute === ticket.previousRoute || typeof ticket.operationId !== 'string' ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(ticket.operationId) ||
      !Number.isSafeInteger(ticket.expiresAt) || ticket.expiresAt <= 0)
    throw Error('The receiver did not attest this release pair');
  const workerFence = topologyRevision(['omnitron/installed-handoff/fence/v1', ticket]);
  const preservation: ReleaseOverlap = { ...retention, mode: 'overlap', continuity: 'uninterrupted',
    sourceSelection: request.route, previousRoute: ticket.previousRoute, nextRoute: ticket.nextRoute, workerFence };
  const values = { project, stack, nodeId, release: target.release, prepared: target.prepared,
    rollback: { release: source.release, prepared: source.prepared }, preservation,
    stop: { digest: topologyRevision(['omnitron/no-stop/v1', workerFence]), applications: [], containers: [] } };
  return { ...values, digest: topologyRevision(['omnitron/remote-release-handoff/v1', values]) };
}

export function verifyHandoffReceipt(execution: HandoffExecution, receipt: InstalledHandoffReceipt) {
  const { request, review, ticket } = execution;
  if (handoffDeployment(request, ticket).digest !== review || receipt?.operationId !== ticket.operationId ||
      receipt.digest !== ticket.digest || receipt.from !== request.route || !sha(receipt.to) || receipt.to === receipt.from ||
      receipt.plan?.project !== request.project || receipt.plan.phase !== 'running' ||
      !Array.isArray(receipt.plan.apps) || !receipt.plan.apps.length)
    throw Error('No matching confirmation for the reviewed handoff');
  oppositeInstalledStack(receipt.plan.stack);
  return receipt;
}

interface Admission {
  ticket: HandoffTicket;
  verified: InstalledHandoffReview;
  binding: string;
  source: InstalledHandoffInput['source'];
}

function admissionKey(pair: HandoffRequest) {
  return 'release:handoff:receiver:' + stackExecutionKey(pair) + ':' + handoffRequestFingerprint(pair);
}

/** A reply can be lost after publication. Retain the public route descriptor
 * in the admission itself, never the launch entries, environment or paths. */
export function installedHandoffAdmission(pair: HandoffRequest, store: InstalledHandoffHost['store']) {
  const saved = store.kvGetSync<Admission>(admissionKey(pair), { strict: true });
  if (!saved) return null;
  handoffDeployment(pair, saved.ticket);
  const { listeners, ...source } = saved.source;
  if (!sha(saved.binding) || saved.verified?.digest !== saved.ticket.digest ||
      saved.verified.from !== pair.route || saved.verified.inventory !== pair.membership ||
      topologyRevision(source) !== saved.ticket.previousRoute || source.manifestSha256 !== pair.source.manifestSha256 ||
      !listeners || !Object.keys(listeners).length ||
      Object.values(listeners).some(id => !saved.verified.plan.apps.some(app => app.generation === id)))
    throw Error('The saved handoff admission differs from its source');
  return saved;
}

/** Constructed locally by the installer, never by deserializing a service request.
 * Reopening the same native installation after backend handoff must reproduce the
 * input and operation ID. Only hashes, revisions and owner generations persist. */
export class InstalledReleaseHandoff {
  private readonly key: string;
  private readonly binding: string;
  private readonly input: InstalledHandoffInput;
  constructor(private readonly pair: HandoffRequest, input: InstalledHandoffInput, private readonly host: InstalledHandoffHost) {
    this.pair = structuredClone(pair);
    this.input = structuredClone(input);
    const treesMatch = pair.statics === undefined ? input.source.tree === input.target.tree :
      pair.statics?.source === input.source.tree && pair.statics.target === input.target.tree;
    if (!treesMatch || stackExecutionKey(input) !== stackExecutionKey(pair) || input.source.manifestSha256 !== pair.source.manifestSha256 ||
        input.target.manifestSha256 !== pair.target.manifestSha256 || input.source.owner !== pair.retention.owner ||
        input.source.inventory !== pair.retention.inventory || input.apps.some(({ installed }) =>
          (installed.consumer ?? installed).releaseId !== pair.target.release))
      throw Error('The installed pair differs from the prepared handoff');
    this.key = admissionKey(pair);
    this.binding = topologyRevision(this.input);
  }

  async review(request: HandoffRequest): Promise<HandoffTicket> {
    if (!isDeepStrictEqual(this.pair, request)) throw Error('A different release pair was prepared on this receiver');
    const verified = await reviewInstalledHandoff(this.input, this.host);
    if (verified.from !== this.pair.route || verified.inventory !== this.pair.membership)
      throw Error('The serving route or process membership changed');
    const { listeners: _listeners, ...source } = this.input.source;
    const ticket = { request: handoffRequestFingerprint(this.pair), operationId: this.input.operationId, previousRoute: topologyRevision(source),
      nextRoute: topologyRevision(this.input.target), expiresAt: this.input.expiresAt, digest: verified.digest };
    handoffDeployment(this.pair, ticket);
    this.host.store.kvUpdateSync<Admission>(this.key, previous => {
      const next = { ticket, verified, binding: this.binding, source: this.input.source };
      if (previous && !isDeepStrictEqual(previous, next))
        throw Error('Reconcile the previous handoff admission before replacing it');
      return next;
    });
    return ticket;
  }

  async execute(execution: HandoffExecution): Promise<InstalledHandoffReceipt> {
    const { request, ticket, review } = execution;
    if (!isDeepStrictEqual(this.pair, request) || handoffDeployment(request, ticket).digest !== review)
      throw Error('The signed-in controller supplied a different handoff review');
    const saved = installedHandoffAdmission(request, this.host.store);
    if (!saved || saved.binding !== this.binding || !isDeepStrictEqual(saved.ticket, ticket) ||
        !isDeepStrictEqual(saved.source, this.input.source))
      throw Error('This receiver has no matching installed handoff admission');
    const result = await applyInstalledHandoff(this.input, this.host, saved.verified);
    return verifyHandoffReceipt(execution, result);
  }
}
