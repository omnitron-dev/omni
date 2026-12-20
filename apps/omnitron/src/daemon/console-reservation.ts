import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readPrivateRecord, writePrivateRecord } from './execution-journal.js';
import { reviewedRuntimeConsole, RUNTIME_UPDATE_TERMINAL_PHASES } from '../shared/dto/runtime-update.js';
import type { RuntimeUpdatePlan, RuntimeUpdateReceipt, RuntimeUpdateReference } from '../shared/dto/runtime-update.js';

type Binding = {
  instance: string;
  target: RuntimeUpdateReference;
  previous: RuntimeUpdateReference;
  publication: NonNullable<RuntimeUpdatePlan['consolePublication']>;
};

export type ConsoleReservationRequest = Binding & { reservation: string; creation: string };
export type ConsoleReservationResult = {
  protocol: 1;
  reservation: string;
  target: RuntimeUpdateReference;
} & ({ phase: 'reserved'; containerId: string } | { phase: 'discarded'; containerId?: string });
export interface ConsoleReservationHost {
  reserve(request: ConsoleReservationRequest, observeOnly: boolean): Promise<string>;
  discard(request: ConsoleReservationRequest): Promise<void>;
}

type Reservation = ConsoleReservationRequest & {
  protocol: 1;
  phase: 'allocating' | 'reserved' | 'discarding' | 'discarded' | 'consumed';
  containerId?: string;
  planDigest?: string;
};

const hash = /^[a-f0-9]{64}$/;
const nonce = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
function identity({ instance, target, previous, publication }: Binding, creation: string) {
  return createHash('sha256').update(JSON.stringify({ instance, target, previous, publication, creation })).digest('hex');
}
function binding(plan: RuntimeUpdatePlan): Binding {
  const previous = reviewedRuntimeConsole(plan, 'previous');
  if (!previous || !plan.consolePublication || previous.artifact === plan.target.artifact)
    throw Error('Reservation requires a distinct Console and a verified incumbent');
  return { instance: plan.instance, target: plan.target, previous, publication: plan.consolePublication };
}

/** The caller holds update.lock. This journal has no authority to start or
 * retire a container. Only current.json, persisted under that same lock, can
 * assign a stopped candidate to an application plan. */
export class ConsoleReservation {
  private readonly file: string;
  constructor(private readonly directory: string) {
    this.file = path.join(directory, 'console-reservation.json');
  }

  async pending(current: RuntimeUpdateReceipt | null, verifyAborted?: (creation: string) => Promise<void>): Promise<Reservation | null> {
    const row = await readPrivateRecord<Reservation>(this.file);
    if (!row) return null;
    if (row.protocol !== 1 || path.join(row.instance, 'runtime/local-updates') !== this.directory ||
        !nonce.test(row.creation) || row.reservation !== identity(row, row.creation) ||
        !['allocating', 'reserved', 'discarding', 'discarded', 'consumed'].includes(row.phase) ||
        (row.containerId !== undefined || row.phase === 'reserved') && !hash.test(row.containerId ?? '') ||
        (row.phase === 'consumed' ? !hash.test(row.planDigest ?? '') : row.planDigest !== undefined))
      throw Error('Invalid local Console reservation');
    if (row.phase === 'consumed' || row.phase === 'discarded') return null;
    const pinned = current?.plan.consoleReservation;
    if (current && pinned?.reservation === row.reservation) {
      if (row.phase !== 'reserved' || pinned.containerId !== row.containerId || pinned.creation !== row.creation ||
          identity(binding(current.plan), pinned.creation) !== row.reservation)
        throw Error('The Console reservation does not match its assigned plan');
      if (RUNTIME_UPDATE_TERMINAL_PHASES.some(phase => phase === current.phase)) {
        // An older recovery CLI can abort before the destination journal exists.
        // Confirm cleanup at both names before releasing the original nonce.
        if (current.phase === 'aborted') {
          if (!verifyAborted) throw Error('Console reservation cleanup requires its reviewed host');
          await verifyAborted(pinned.creation);
        }
        // Retire the nonce before the receipt can be archived by the next plan.
        await writePrivateRecord(this.file, { ...row, phase: 'consumed', planDigest: current.digest });
        return null;
      }
    }
    return row;
  }

  async reserve(host: ConsoleReservationHost, plan: RuntimeUpdatePlan, saved: Reservation | null,
    revoked: ReadonlySet<string> = new Set()): Promise<ConsoleReservationResult> {
    const expected = binding(plan);
    if (path.join(expected.instance, 'runtime/local-updates') !== this.directory)
      throw Error('The Console belongs to another local instance');
    const creation = saved?.creation ?? randomUUID();
    if (revoked.has(creation)) throw Error('The Console creation identity was revoked');
    const reservation = identity(expected, creation);
    if (saved && (saved.phase === 'discarding' || saved.reservation !== reservation))
      throw Error('Resolve the outstanding Console reservation before allocating another');
    const request = { ...expected, reservation, creation };
    if (!saved) await writePrivateRecord(this.file, { protocol: 1, ...request, phase: 'allocating' });
    const containerId = await host.reserve(request, !!saved);
    if (!hash.test(containerId) || saved?.containerId && saved.containerId !== containerId)
      throw Error('The reserved Console identity changed');
    await writePrivateRecord(this.file, { protocol: 1, ...request, phase: 'reserved', containerId });
    return { protocol: 1, reservation, target: expected.target, phase: 'reserved', containerId };
  }

  async discard(host: ConsoleReservationHost, saved: Reservation | null): Promise<ConsoleReservationResult> {
    if (!saved) throw Error('No unassigned Console reservation exists');
    await writePrivateRecord(this.file, { ...saved, phase: 'discarding' });
    await host.discard(saved);
    await writePrivateRecord(this.file, { ...saved, phase: 'discarded' });
    return { protocol: 1, reservation: saved.reservation, target: saved.target, phase: 'discarded',
      ...(saved.containerId && { containerId: saved.containerId }) };
  }

  attach(plan: RuntimeUpdatePlan, saved: Reservation | null): RuntimeUpdatePlan {
    if (plan.consoleReservation) throw Error('A Console reservation can only be attached by the local journal');
    if (!saved) return plan;
    const { creation, reservation, containerId } = saved;
    if (saved.phase !== 'reserved' || !containerId || identity(binding(plan), creation) !== reservation ||
        !isDeepStrictEqual(plan.consolePublication, saved.publication))
      throw Error('Confirm or discard the pending Console reservation before preparing a new plan');
    return { ...plan, consoleReservation: { creation, reservation, containerId } };
  }
}
