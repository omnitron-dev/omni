import path from 'node:path';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { RuntimeObservationConflict, RuntimeObservationUnconfirmed } from '../daemon/runtime-observation.js';
import { readPrivateRecord, writePrivateRecord } from '../daemon/execution-journal.js';
import { ContainerAllocationRefused, PreparedContainerNotObserved, containerSpecHash, ensureImage, preparedContainer, retiredContainerCreationAbsent,
  reviewedContainerState, requestReviewedContainerRemoval, type PreparedCreateEvent } from '../infrastructure/container-runtime.js';
import { resolveOmnitronNginx } from '../infrastructure/service-resolver.js';
import { CONSOLE_INSTANCE_LABEL, assertConsoleOwnership, consoleContainerName, inspectInstalledConsole } from './console-container.js';
import type { ResolvedContainer } from '../infrastructure/types.js';
import type { RuntimeConsoleConfigIdentity, RuntimeUpdatePlan, RuntimeUpdateReference } from '../shared/dto/runtime-update.js';

type Direction = 'target' | 'previous';
export type ConsolePublication = NonNullable<RuntimeUpdatePlan['consolePublication']>;
const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex');

/** Keep the file descriptor across verification and the write. Docker may have pinned this inode at create. */
async function withConfig<T>(home: string, writable: boolean,
  inspect: (handle: fs.FileHandle, identity: RuntimeConsoleConfigIdentity, contents: string) => Promise<T>) {
  const file = path.join(home, 'webapp/nginx/nginx.conf');
  const handle = await fs.open(file, (writable ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat({ bigint: true });
    const checkName = async () => {
      const named = await fs.lstat(file, { bigint: true });
      if (!opened.isFile() || named.dev !== opened.dev || named.ino !== opened.ino || named.nlink !== 1n ||
          process.getuid && named.uid !== BigInt(process.getuid()) || await fs.realpath(file) !== file)
        throw Error('The physical Console configuration file changed');
    };
    await checkName();
    const bytes = await handle.readFile(), contents = bytes.toString('utf8');
    if (!bytes.equals(Buffer.from(contents))) throw Error('Invalid UTF-8 in the Console configuration');
    const result = await inspect(handle, { device: String(opened.dev), inode: String(opened.ino), sha256: hash(contents) }, contents);
    await checkName();
    return result;
  } finally { await handle.close(); }
}

export const consoleConfigIdentity = (home: string) => withConfig(home, false, async (_, identity) => identity);

export function consoleSpecification(home: string, dist: string, port: number, address: string, image?: string) {
  const spec = resolveOmnitronNginx({ webappDistPath: dist, port, internalApiPort: port + 1, bindHost: address, ...(image && { image }) });
  spec.name = consoleContainerName(home);
  spec.labels[CONSOLE_INSTANCE_LABEL] = home;
  spec.volumes.push({ source: path.join(home, 'webapp/nginx/nginx.conf'), target: '/etc/nginx/nginx.conf', readonly: true });
  return spec;
}

interface Allocation {
  protocol: 1;
  digest: string;
  direction: Direction;
  artifact: string;
  commit: string;
  specHash: string;
  creation: string;
  originalConfig: string;
  sourceHash: string;
  desiredHash: string;
  /** Only a private reservation can issue a claim. A normal allocation can never be promoted into one. */
  reserve?: { publication: ConsolePublication; claimedBy?: string; canceledBy?: string };
  claimedFrom?: string;
  /** Times in epoch milliseconds. A Docker acknowledgement pins the ID but
   * does not establish that its native configuration has been observed. */
  createIssuedAt?: number;
  createAcknowledgedAt?: number;
  acknowledgedId?: string;
  createTimedOutAt?: number;
  outcomeUnknownAt?: number;
  firstObservedAt?: number;
  id?: string;
  phase: 'allocating' | 'refused' | 'allocated' | 'renaming' | 'starting' | 'published' | 'discard-pending' | 'discarded';
}

function checkCreation(record: Allocation) {
  const { createIssuedAt: issued, createAcknowledgedAt: ack, acknowledgedId, createTimedOutAt: timeout,
    outcomeUnknownAt: unknown, firstObservedAt: observed } = record;
  const times = [ack, timeout, unknown, observed];
  if (issued === undefined && acknowledgedId === undefined && times.every(value => value === undefined)) return;
  if (record.direction !== 'target' || issued === undefined || !Number.isSafeInteger(issued) || issued < 1 ||
      times.some(value => value !== undefined && (!Number.isSafeInteger(value) || value < issued)) ||
      (ack !== undefined) !== (acknowledgedId !== undefined) ||
      acknowledgedId !== undefined && (!/^[a-f0-9]{64}$/.test(acknowledgedId) || record.id && acknowledgedId !== record.id) ||
      ack !== undefined && unknown !== undefined || timeout !== undefined && timeout !== unknown ||
      observed !== undefined && (!record.id || observed < (ack ?? unknown ?? issued)))
    throw Error('Invalid Console creation evidence');
}

/** The native update owns one private journal per reviewed plan and direction, including a lost Docker reply. */
export class ReviewedConsoleAllocation {
  private readonly file: string;
  private readonly spec: ResolvedContainer;
  private readonly staged: ResolvedContainer;

  constructor(private readonly home: string, private readonly digest: string, private readonly direction: Direction,
    private readonly release: RuntimeUpdateReference, private readonly publication: ConsolePublication, private readonly target: RuntimeUpdateReference) {
    if (!/^[a-f0-9]{64}$/.test(digest) || !/^[a-f0-9]{64}$/.test(release.artifact) || !/^[a-f0-9]{40}$/.test(release.commit) ||
        !/^[a-f0-9]{64}$/.test(publication.containerId) || !isIP(publication.address) || !Number.isInteger(publication.port) ||
        publication.port < 1 || publication.port > 65533 || !/^[0-9]+$/.test(publication.configuration?.device) ||
        !/^[0-9]+$/.test(publication.configuration?.inode) || !/^[a-f0-9]{64}$/.test(publication.configuration?.sha256))
      throw Error('Invalid reviewed Console publication');
    const dist = path.join(home, 'runtime/releases', release.artifact, 'packages/0/webapp/dist');
    this.spec = consoleSpecification(home, dist, publication.port, publication.address);
    this.staged = { ...this.spec, name: this.spec.name + '-prepared-' + digest + '-' + direction };
    this.file = path.join(home, 'runtime/local-updates', digest + '-console-' + direction + '.json');
  }

  private async read(): Promise<Allocation | null> {
    const record = await readPrivateRecord<Allocation>(this.file);
    if (record && (record.protocol !== 1 || record.digest !== this.digest || record.direction !== this.direction ||
        record.artifact !== this.release.artifact || record.commit !== this.release.commit || record.specHash !== containerSpecHash(this.spec) ||
        typeof record.originalConfig !== 'string' || hash(record.originalConfig) !== this.publication.configuration.sha256 ||
        !/^[a-f0-9]{64}$/.test(record.sourceHash) || !/^[a-f0-9]{64}$/.test(record.desiredHash) ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(record.creation) ||
        !['allocating', 'refused', 'allocated', 'renaming', 'starting', 'published', 'discard-pending', 'discarded'].includes(record.phase) ||
        (record.id !== undefined || !['allocating', 'refused', 'discard-pending', 'discarded'].includes(record.phase)) && !/^[a-f0-9]{64}$/.test(record.id ?? '')))
      throw Error('Prepared Console receipt differs from its reviewed allocation');
    if (record) {
      checkCreation(record);
      const { reserve, claimedFrom } = record;
      if (reserve !== undefined || claimedFrom !== undefined) {
        if (this.direction !== 'target' || !record.createIssuedAt || this.release.artifact !== this.target.artifact ||
            this.release.commit !== this.target.commit || record.sourceHash !== this.publication.configuration.sha256 ||
            (claimedFrom !== undefined && (reserve !== undefined || !record.firstObservedAt || claimedFrom === this.digest ||
              !/^[a-f0-9]{64}$/.test(claimedFrom))) ||
            (reserve !== undefined && (!isDeepStrictEqual(reserve?.publication, this.publication) ||
              !['allocating', 'allocated', 'refused', 'discard-pending', 'discarded'].includes(record.phase) ||
              [reserve.claimedBy, reserve.canceledBy].some(value => value !== undefined &&
                (!record.firstObservedAt || value === this.digest || !/^[a-f0-9]{64}$/.test(value))) ||
              reserve.canceledBy && (reserve.claimedBy && reserve.claimedBy !== reserve.canceledBy ||
                !['discard-pending', 'discarded'].includes(record.phase)))))
          throw Error('Invalid Console reservation evidence');
      }
    }
    return record;
  }

  private checkConfig(identity: RuntimeConsoleConfigIdentity, allowed: string[]) {
    const expected = this.publication.configuration;
    if (identity.device !== expected.device || identity.inode !== expected.inode || !allowed.includes(identity.sha256))
      throw Error('The Console configuration differs from its reviewed inode or contents');
  }

  private observation(saved: Allocation) {
    const issuedAt = saved.createIssuedAt;
    if (!issuedAt) throw Error('The Console creation was not issued');
    return { issuedAt, record: async (event: PreparedCreateEvent) => {
      const now = Date.now();
      if ('id' in event && (saved.acknowledgedId && event.id !== saved.acknowledgedId || saved.id && event.id !== saved.id))
        throw Error('Unexpected Docker ID during Console creation');
      if (event.kind === 'ack') {
        saved.acknowledgedId = event.id;
        saved.createAcknowledgedAt = now;
      } else if (event.kind === 'observed') {
        if (saved.firstObservedAt !== undefined) return;
        saved.id = event.id;
        saved.firstObservedAt = now;
      } else {
        saved.outcomeUnknownAt ??= now;
        if (event.kind === 'timeout') saved.createTimedOutAt = now;
      }
      checkCreation(saved);
      await writePrivateRecord(this.file, saved);
    } };
  }

  async prepare(rendered: string, verified?: { directory: string; assertUnchanged: () => Promise<void> },
    issue?: { creation: string; observeOnly: boolean }): Promise<void> {
    await this.prepareAllocation(rendered, false, verified, issue);
  }

  /** A reservation holds the target bytes and original publication, never authority to start. */
  async prepareReserve(rendered: string, creation: string, observeOnly: boolean): Promise<string> {
    if (typeof observeOnly !== 'boolean') throw Error('Invalid Console reservation action');
    return this.prepareAllocation(rendered, true, undefined, { creation, observeOnly });
  }

  private async checkIncumbent() {
    if (this.direction !== 'target' || this.target.commit !== this.release.commit || this.target.artifact !== this.release.artifact)
      throw Error('Only a target Console can be reserved');
    const state = await reviewedContainerState(this.spec.name, 5000);
    const bindings = state?.portBindings?.['80/tcp'];
    const config = state?.mounts?.find(mount => mount.target === '/etc/nginx/nginx.conf');
    if (!state || state.status !== 'running' || state.health !== 'healthy' ||
        assertConsoleOwnership(state, this.home) !== this.publication.containerId ||
        bindings?.length !== 1 || bindings[0]!.port !== this.publication.port || bindings[0]!.address !== this.publication.address ||
        !config?.readOnly || config.source !== path.join(this.home, 'webapp/nginx/nginx.conf'))
      throw Error('The incumbent Console changed during reservation');
    this.checkConfig(await consoleConfigIdentity(this.home), [this.publication.configuration.sha256]);
  }

  private async prepareAllocation(rendered: string, reserve: boolean,
    verified?: { directory: string; assertUnchanged: () => Promise<void> },
    issue?: { creation: string; observeOnly: boolean }): Promise<string> {
    return withKernelFileLock(this.file + '.lock', async () => {
      let record = await this.read();
      if (record && (reserve !== Boolean(record.reserve) || record.reserve?.claimedBy || record.reserve?.canceledBy))
        throw Error('Console reservation cannot be reused');
      if (issue && (this.direction !== 'target' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(issue.creation)))
        throw Error('Invalid Console creation identity');
      if (issue?.observeOnly && (!record || record.creation !== issue.creation ||
          !record.createIssuedAt || !['allocating', 'allocated'].includes(record.phase)))
        throw Error('No matching pending Console creation to observe');
      if (record?.createIssuedAt && !issue?.observeOnly)
        throw Error('The reviewed Console creation has already been issued');
      if (reserve || record?.claimedFrom) await this.checkIncumbent();
      await verified?.assertUnchanged();
      const { inspection } = await inspectInstalledConsole(this.home, this.release,
        verified && path.join(verified.directory, 'packages/0/webapp/dist'));
      const previous = this.direction === 'previous' ? await this.forwardAllocation().read() : null;
      if (this.direction === 'previous' && (previous?.digest !== this.digest || previous.direction !== 'target' || previous.reserve ||
          typeof previous.originalConfig !== 'string' || hash(previous.originalConfig) !== this.publication.configuration.sha256))
        throw Error('Cannot establish the retained Console configuration');
      const source = await withConfig(this.home, false, async (_, identity, contents) => {
        this.checkConfig(identity, [this.publication.configuration.sha256, ...(previous ? [previous.desiredHash] : [])]);
        return { originalConfig: previous?.originalConfig ?? contents, sourceHash: identity.sha256, desiredHash: hash(previous?.originalConfig ?? rendered) };
      });
      let id: string;
      if (record && !['refused', 'discarded'].includes(record.phase)) {
        if (record.phase !== 'allocating' && record.phase !== 'allocated') throw Error('Prepared Console already entered publication');
        if (record.sourceHash !== source.sourceHash || record.desiredHash !== source.desiredHash) throw Error('The reviewed Console configuration changed');
        if (issue && !issue.observeOnly) throw Error('A previous Console creation is unresolved');
        const observation = issue ? this.observation(record) : undefined;
        const known = record.id ?? record.acknowledgedId;
        if (observation && !known && !record.outcomeUnknownAt) await observation.record({ kind: 'unknown' });
        if (record.claimedFrom) {
          const reserved = await this.reservation(record.claimedFrom).read();
          if (reserved?.reserve?.claimedBy !== this.digest || reserved.phase !== 'allocated' ||
              !isDeepStrictEqual(record, this.transferred(reserved)))
            throw Error('The Console claim differs from the reserved allocation');
        }
        id = await preparedContainer(this.staged, reserve || record.claimedFrom
          ? { operation: 'observe', creation: record.creation, ...(known && { id: known }) }
          : record.id && !observation
            ? { operation: 'verify', creation: record.creation, id: record.id }
            : { operation: 'discover', creation: record.creation, ...(known && { id: known }), ...(observation && { observation }) });
        if (reserve) await observation?.record({ kind: 'observed', id });
        await writePrivateRecord(this.file, { ...record, id, phase: 'allocated' });
      } else {
        if (issue?.observeOnly) throw Error('Cannot issue a new container while observing a Console creation');
        await ensureImage(this.spec.image);
        record = { protocol: 1, digest: this.digest, direction: this.direction, ...this.release, specHash: containerSpecHash(this.spec),
          ...source, creation: issue?.creation ?? randomUUID(), phase: 'allocating', ...(issue && { createIssuedAt: Date.now() }),
          ...(reserve && { reserve: { publication: this.publication } }) };
        await writePrivateRecord(this.file, record);
        try {
          id = await preparedContainer(this.staged, { operation: 'allocate', creation: record.creation,
            ...(issue && { observation: this.observation(record) }) });
          await writePrivateRecord(this.file, { ...record, id, phase: 'allocated' });
        } catch (error) {
          if (error instanceof ContainerAllocationRefused) await writePrivateRecord(this.file, { ...record, phase: 'refused' });
          throw error;
        }
      }
      await inspection?.assertUnchanged();
      await verified?.assertUnchanged();
      this.checkConfig(await consoleConfigIdentity(this.home), [source.sourceHash]);
      if (reserve || record.claimedFrom) await this.checkIncumbent();
      return id;
    });
  }

  private reservation(digest: string) {
    if (this.direction !== 'target' || digest === this.digest) throw Error('Invalid Console reservation destination');
    return new ReviewedConsoleAllocation(this.home, digest, 'target', this.release, this.publication, this.target);
  }

  private transferred(source: Allocation): Allocation {
    const record = { ...source, digest: this.digest, claimedFrom: source.digest };
    delete record.reserve;
    return record;
  }

  /** Bind only the original stopped ID. The old and new controllers can both
   * use the normal plan-scoped name after this journaled, start-free rename. */
  async claimReserve(reservationDigest: string, creation: string, id: string, rendered: string): Promise<void> {
    await this.transfer(reservationDigest, creation, id, { action: 'claim', rendered });
  }

  /** Also handles cancellation after the plan was recorded but before the claim or its reply. */
  async discardClaim(reservationDigest: string, creation: string, id: string): Promise<void> {
    await this.transfer(reservationDigest, creation, id, { action: 'discard' });
  }

  private async transfer(reservationDigest: string, creation: string, id: string,
    request: { action: 'claim'; rendered: string } | { action: 'discard' }) {
    const source = this.reservation(reservationDigest);
    const [first, second] = [source.file, this.file].sort();
    await withKernelFileLock(first + '.lock', () => withKernelFileLock(second + '.lock', async () => {
      const saved = await source.read(), current = await this.read();
      const reserve = saved?.reserve;
      if (!saved || !reserve || !saved.firstObservedAt || !saved.id || saved.id !== id || saved.creation !== creation ||
          reserve.claimedBy && reserve.claimedBy !== this.digest || reserve.canceledBy && reserve.canceledBy !== this.digest ||
          saved.phase !== 'allocated' && !reserve.canceledBy ||
          current && (!isDeepStrictEqual(current, { ...this.transferred(saved), phase: current.phase }) ||
            !['allocated', 'discard-pending', 'discarded'].includes(current.phase)))
        throw Error('The Console reservation does not belong to this allocation');
      const transferred = this.transferred(saved);
      if (request.action === 'claim') {
        if (saved.phase !== 'allocated' || current && (current.phase !== 'allocated' || !reserve.claimedBy) ||
            hash(request.rendered) !== saved.desiredHash)
          throw Error('Cannot claim a canceled or changed Console reservation');
        const { inspection } = await inspectInstalledConsole(this.home, this.release);
        await this.checkIncumbent();
        await preparedContainer(this.staged, { operation: 'claim', creation, id, stagedName: source.staged.name,
          issued: reserve.claimedBy === this.digest,
          record: () => writePrivateRecord(source.file, { ...saved, reserve: { ...reserve, claimedBy: this.digest } }) });
        await inspection?.assertUnchanged();
        await this.checkIncumbent();
        if (!current) await writePrivateRecord(this.file, transferred);
        return;
      }

      // Revoke both sides before the first native lookup. If the CLI stops between
      // writes the first tombstone still prevents a subsequent claim.
      if (current?.phase === 'discarded' && saved.phase === 'discarded') return;
      const canceled = { ...saved, reserve: { ...reserve, canceledBy: this.digest } };
      // Revoke the current authority first. Before rename it is the reservation,
      // once the target receipt exists only that receipt can publish.
      if (current?.phase === 'allocated') await writePrivateRecord(this.file, { ...transferred, phase: 'discard-pending' });
      if (saved.phase === 'allocated') await writePrivateRecord(source.file, { ...canceled, phase: 'discard-pending' });
      if (!current) await writePrivateRecord(this.file, { ...transferred, phase: 'discard-pending' });
      const native = await reviewedContainerState(id);
      if (native) {
        const staged = reserve.claimedBy && native.name === this.staged.name ? this.staged : source.staged;
        await preparedContainer(staged, { operation: 'discard', creation, id });
      }
      await writePrivateRecord(source.file, { ...canceled, phase: 'discarded' });
      await writePrivateRecord(this.file, { ...transferred, phase: 'discarded' });
    }));
  }

  async verify(): Promise<void> {
    const record = await this.read();
    if (record?.phase !== 'allocated' || !record.id || record.reserve) throw Error('The reviewed Console has no confirmed preallocation');
    await preparedContainer(this.staged, { operation: 'verify', id: record.id, creation: record.creation });
    this.checkConfig(await consoleConfigIdentity(this.home), [record.sourceHash]);
  }

  async assertPublished(id: string | undefined): Promise<void> {
    const record = await this.read();
    if (!id || record?.phase !== 'published' || record.id !== id)
      throw new RuntimeObservationConflict('The serving Console differs from the published allocation');
  }

  private forwardAllocation() {
    return new ReviewedConsoleAllocation(this.home, this.digest, 'target', this.target, this.publication, this.target);
  }

  /** Identify the predecessor on the native name. An independently renamed object or an outstanding start/rename
   * cannot grant authority over another generation, even when the instance labels and mounts are identical. */
  async predecessor(): Promise<string | null> {
    const record = await this.read();
    if (!record?.id || record.reserve || !['allocated', 'renaming', 'starting', 'published'].includes(record.phase))
      throw Error('The reviewed Console has no confirmed allocation for handoff');
    const canonical = await reviewedContainerState(this.spec.name);
    const occupant = canonical && assertConsoleOwnership(canonical, this.home);
    const original = occupant === this.publication.containerId ? canonical : await reviewedContainerState(this.publication.containerId);
    if (original && (original.name !== this.spec.name || occupant !== this.publication.containerId))
      throw Error('The reviewed incumbent moved outside its canonical name');

    let predecessor = original?.containerId ?? null;
    if (this.direction === 'previous') {
      const forward = this.forwardAllocation(), candidate = await forward.read();
      if (!candidate?.id || candidate.reserve) throw Error('Cannot verify the forward Console allocation during restoration');
      if (original && candidate.phase !== 'allocated')
        throw Error('The original Console is present after the forward allocation entered publication');
      const native = await reviewedContainerState(candidate.id);
      if (native) {
        if (assertConsoleOwnership(native, this.home) !== candidate.id || native.labels?.['omnitron.creation'] !== candidate.creation ||
            native.specHash !== candidate.specHash || native.image !== forward.spec.image)
          throw Error('The forward Console differs from its reviewed creation');
        if (native.name === forward.staged.name) {
          if (candidate.phase !== 'allocated' || native.status !== 'created')
            throw new RuntimeObservationUnconfirmed('The issued forward Console operation is unconfirmed');
        } else if (native.name === this.spec.name && occupant === candidate.id && !original) {
          if (!(candidate.phase === 'renaming' && native.status === 'created' ||
                candidate.phase === 'starting' && ['running', 'paused', 'restarting', 'exited', 'dead'].includes(native.status) ||
                candidate.phase === 'published'))
            throw new RuntimeObservationUnconfirmed('The forward Console publication is unconfirmed');
          predecessor = candidate.id;
        } else throw Error('The forward Console moved outside its reviewed names');
      } else if (candidate.phase === 'allocated') {
        throw Error('The inactive forward Console disappeared outside its reviewed operation');
      }
    }
    if (occupant === record.id) {
      if (record.phase === 'allocated') throw Error('The prepared Docker ID was renamed outside its recorded operation');
      return null;
    }
    if (occupant !== predecessor || occupant && record.phase !== 'allocated')
      throw Error(`The canonical Console belongs to another allocation (observed ${occupant}, authorized predecessor ${predecessor}, ${this.direction} phase ${record.phase})`);
    if (record.phase === 'allocated') await this.verify();
    return predecessor;
  }

  /** Both directions share the retirement receipt for a native ID. Recovery observes a lost reply without
   * issuing another removal, even when it is restoring the original build before the target ever served. */
  async releaseCanonical(): Promise<void> {
    const directory = path.dirname(this.file);
    await withKernelFileLock(path.join(directory, this.digest + '-console-handoff.lock'), async () => {
      const id = await this.predecessor();
      if (!id) return;
      const file = path.join(directory, this.digest + '-console-retire-' + id + '.json');
      const saved = await readPrivateRecord<{ digest: string; id: string; state: string }>(file);
      if (saved && (saved.digest !== this.digest || saved.id !== id || !['issued', 'refused'].includes(saved.state)))
        throw Error('The Console retirement receipt differs from its reviewed predecessor');
      if (saved?.state !== 'issued') {
        await writePrivateRecord(file, { digest: this.digest, id, state: 'issued' });
        if (await requestReviewedContainerRemoval(id) === 'refused') {
          await writePrivateRecord(file, { digest: this.digest, id, state: 'refused' });
          if (await reviewedContainerState(id)) throw Error('Docker refused removal of the reviewed Console ' + id);
        }
      }
      const deadline = performance.now() + 30_000;
      for (;;) {
        let remaining;
        try { remaining = await reviewedContainerState(id); }
        catch (error) { throw new RuntimeObservationUnconfirmed('Cannot observe the issued Console removal for ' + id, error); }
        if (!remaining) break;
        if (remaining.name !== this.spec.name) throw Error('The retiring Console moved outside its canonical name');
        if (performance.now() >= deadline) throw new RuntimeObservationUnconfirmed('Reviewed Console removal is unconfirmed for ' + id);
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      if (await this.predecessor()) throw Error('The canonical Console changed during retirement');
    });
  }

  /** A historical pre-admission cancellation remains fenced indefinitely.
   * This observation can permit a distinct reserve, never complete cleanup,
   * recycle the original nonce or authorize an ordinary allocation. */
  async retiredCreationAbsent(creation: string): Promise<boolean> {
    return withKernelFileLock(this.file + '.lock', async () => {
      try {
        if (this.direction !== 'target' || this.release.artifact !== this.target.artifact ||
            this.release.commit !== this.target.commit || typeof creation !== 'string') return false;
        const record = await this.read();
        if (!record || record.phase !== 'discard-pending' || record.creation !== creation ||
            record.sourceHash !== this.publication.configuration.sha256) return false;
        // Positive identification of the old schema. Unknown fields, even a
        // partial acknowledgment or a later protocol extension, fail closed.
        const { generateNginxConfig } = await import('./webapp.service.js');
        const { port } = this.publication;
        if (!isDeepStrictEqual(record, { protocol: 1, digest: this.digest, direction: this.direction,
          artifact: this.target.artifact, commit: this.target.commit, specHash: containerSpecHash(this.spec), creation,
          originalConfig: record.originalConfig, sourceHash: this.publication.configuration.sha256,
          desiredHash: hash(generateNginxConfig('host.docker.internal', port + 1, port + 2)), phase: 'discard-pending' })) return false;
        return await retiredContainerCreationAbsent(this.publication.containerId, this.staged.name, creation) &&
          isDeepStrictEqual(await this.read(), record);
      } catch {
        return false;
      }
    });
  }

  /** A lost create can still produce a stopped container. Retire its exact
   * name and nonce before releasing a pre-admission update. Never publish it. */
  async discard(restored = false, defer?: { creation?: string }, expectedCreation?: string): Promise<string | undefined> {
    return withKernelFileLock(this.file + '.lock', async () => {
      const record = await this.read();
      if (record?.reserve?.claimedBy || record?.reserve?.canceledBy) throw Error('A bound reservation requires its reviewed plan for cleanup');
      if (record && expectedCreation !== undefined && record.creation !== expectedCreation)
        throw Error('Cannot discard another Console creation');
      if (defer?.creation !== undefined && (record?.creation !== defer.creation ||
          !['discard-pending', 'discarded'].includes(record.phase)))
        throw Error('Pending Console cleanup does not match the original creation');
      if (!record || record.phase === 'discarded' || record.phase === 'refused') return undefined;
      // A verified restoration has retired the previously published canonical ID.
      if (restored && record.phase === 'published') return undefined;
      if (!restored && !['allocated', 'allocating', 'discard-pending'].includes(record.phase))
        throw Error('Cannot discard a Console that entered publication');
      // A crash during cancellation must never make this result eligible for
      // publication again, even before the first Docker lookup returns.
      if (record.createIssuedAt && !restored && record.phase !== 'discard-pending') {
        record.phase = 'discard-pending';
        await writePrivateRecord(this.file, record);
      }
      try {
        await preparedContainer(this.staged, { operation: 'discard', creation: record.creation,
          ...(record.id ? { id: record.id } : record.acknowledgedId && { id: record.acknowledgedId, unobservedId: true as const }),
          recordId: async id => {
            if (record.id && record.id !== id) throw Error('Prepared Console identity changed during cleanup');
            record.id = id;
            record.phase = 'discard-pending';
            await writePrivateRecord(this.file, record);
          } });
      } catch (error) {
        if (!(error instanceof PreparedContainerNotObserved) || !defer || restored || this.direction !== 'target' ||
            record.id || !['allocating', 'discard-pending'].includes(record.phase)) throw error;
        if (!defer.creation) {
          const original = await reviewedContainerState(this.spec.name);
          if (!original || original.status !== 'running' || assertConsoleOwnership(original, this.home) !== this.publication.containerId)
            throw Error('Cannot defer Console cleanup without its original serving container', { cause: error });
          this.checkConfig(await consoleConfigIdentity(this.home), [record.sourceHash]);
          await writePrivateRecord(this.file, { ...record, phase: 'discard-pending' });
        }
        return record.creation;
      }
      await writePrivateRecord(this.file, { ...record, phase: 'discarded' });
      return undefined;
    });
  }

  async publish(current: ResolvedContainer, rendered: string): Promise<string> {
    return withKernelFileLock(this.file + '.lock', async () => {
      const record = await this.read();
      if (!record?.id || record.reserve || !['allocated', 'renaming', 'starting', 'published'].includes(record.phase) ||
          current.name !== this.spec.name || containerSpecHash(current) !== record.specHash)
        throw Error('The prepared Console differs from the serving publication policy');
      const desired = this.direction === 'previous' ? record.originalConfig : rendered;
      if (hash(desired) !== record.desiredHash) throw Error('The rendered Console configuration changed since allocation');
      await this.releaseCanonical();
      const id = await preparedContainer(current, { operation: 'publish', id: record.id, creation: record.creation, stagedName: this.staged.name,
        issued: record.phase === 'allocated' || record.phase === 'renaming' ? record.phase : 'starting',
        configure: async running => {
          await withConfig(this.home, !running, async (handle, identity) => {
            this.checkConfig(identity, running ? [record.desiredHash] : [record.sourceHash, record.desiredHash]);
            if (identity.sha256 === record.desiredHash) return;
            const bytes = Buffer.from(desired);
            for (let offset = 0; offset < bytes.length;) {
              const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, offset);
              if (!bytesWritten) throw Error('Incomplete Console configuration write');
              offset += bytesWritten;
            }
            await handle.truncate(bytes.length);
            await handle.sync();
          });
          this.checkConfig(await consoleConfigIdentity(this.home), [record.desiredHash]);
        },
        record: phase => writePrivateRecord(this.file, { ...record, phase }) });
      await writePrivateRecord(this.file, { ...record, phase: 'published' });
      return id;
    });
  }
}
