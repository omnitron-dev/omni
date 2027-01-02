import { isDeepStrictEqual } from 'node:util';
import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';
import type { InitialNodeInstall } from '../shared/dto/initial-node.js';
import type { StageFenceRecipient } from '../shared/dto/nodes.js';

type Store = Pick<DaemonStateStore, 'kvGetSync' | 'kvUpdateSync'>;
type Receipt = { target: StageFenceRecipient; view: InitialNodeInstall; previous: string[] };
type Phase = InitialNodeInstall['phase'];
export type InitialProgress = (step: Exclude<Phase, 'blocked' | 'ready'>, artifact?: string) => Promise<void>;
export type TransferProgress = (step: NonNullable<InitialNodeInstall['transferStep']>) => void;
type Install = (report: InitialProgress, transfer: TransferProgress) => Promise<Required<InitialNodeInstall>['roles']>;
type Active = Pick<InitialNodeInstall, 'id' | 'transferStep'>;
type Extension = { binding: string; phase: 'transferring' | 'issued' | 'installed' };
const key = (nodeId: string) => 'initial-node/1/' + nodeId;
const terminal = (value: InitialNodeInstall) => value.phase === 'ready' || value.phase === 'blocked';
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
const order: Phase[] = ['inspecting', 'preparing', 'transferring', 'installing', 'registering', 'starting', 'verifying', 'ready'];

/** Only for fixed public messages. Never include remote output or credentials. */
export class InitialInstallationIssue extends Error {
  constructor(message: string, readonly retryable = false) { super(message); }
}

function match(record: Receipt, target: StageFenceRecipient) {
  if (!isDeepStrictEqual(record.target, target) || record.view.nodeId !== target.nodeId ||
      !uuid.test(record.view.id) || !Array.isArray(record.previous))
    throw Error('Initial installation belongs to another registration or its receipt is incomplete');
}

/** Commit intent before dispatch. A new controller may report an interruption but cannot repeat it. */
export class InitialNodeJournal {
  private readonly active = new Map<string, Active>();
  private readonly extending = new Set<string>();

  constructor(private readonly store: Store, private readonly controller: () => void,
    private readonly onError: (error: unknown) => void) {}

  get activeCount() { return this.active.size + this.extending.size; }

  /** Keep the immutable first installation separate from a passive extension.
   * Both the upload and the native install have their own durable dispatch boundary. */
  async extend<T>(site: StageFenceRecipient, source: InitialNodeInstall, id: string, binding: string,
    work: (read: () => Extension['phase'] | null, advance: (phase: Extension['phase']) => void) => Promise<T>) {
    const record = 'initial-receiver/1/' + id;
    const current = (entry: Extension | null) => {
      this.controller();
      if (!uuid.test(id) || !digest.test(binding) || source.id === id || source.phase !== 'ready' ||
          !isDeepStrictEqual(this.status(site), source) || (entry !== null && (entry.binding !== binding ||
          !['transferring', 'issued', 'installed'].includes(entry.phase))))
        throw Error('Initial installation or receiver binding changed');
      return entry?.phase ?? null;
    };
    const read = () => current(this.store.kvGetSync<Extension>(record, { strict: true }));
    const advance = (phase: Extension['phase']) => {
      const previous = { transferring: null, issued: 'transferring', installed: 'issued' }[phase];
      this.store.kvUpdateSync<Extension>(record, entry => {
        if (current(entry) !== previous) throw Error('The receiver dispatch was already issued or is incomplete');
        return { binding, phase };
      });
    };
    if (this.extending.has(site.nodeId)) throw Error('Another receiver inspection or installation is in progress');
    this.extending.add(site.nodeId);
    try { return await work(read, advance); }
    finally { this.extending.delete(site.nodeId); }
  }

  status(target: StageFenceRecipient): InitialNodeInstall | null {
    const saved = this.store.kvGetSync<Receipt>(key(target.nodeId), { strict: true });
    if (!saved) return null;
    match(saved, target);
    const view = structuredClone(saved.view);
    const active = this.active.get(view.nodeId);
    if (!terminal(view) && active?.id !== view.id) {
      return { ...view, phase: 'blocked', retryable: false,
        error: 'The controller stopped during installation. Verify the original operation before continuing.' };
    }
    // Transfer details belong to the running attempt only. They never
    // advance the durable phase, write the audit log or survive a restart.
    if (view.phase === 'transferring' && active?.transferStep) view.transferStep = active.transferStep;
    return view;
  }

  start(target: StageFenceRecipient, id: string, commit: string, install: Install,
    audit: (view: InitialNodeInstall) => Promise<void>) {
    const { nodeId } = target;
    if (!uuid.test(id) || !uuid.test(nodeId) || !/^[a-f0-9]{40}$/.test(commit)) throw Error('Bad initial installation identity');
    this.controller();
    const before = this.status(target);
    if (before?.id === id) return before;
    if (this.active.has(nodeId)) throw Error('Another installation is in progress');
    const startedAt = Date.now();
    const initial: InitialNodeInstall = { nodeId, id, commit, artifact: '', phase: 'inspecting', startedAt, updatedAt: startedAt };
    this.store.kvUpdateSync<Receipt>(key(nodeId), prior => {
      if (!prior) return { target, view: initial, previous: [] };
      match(prior, target);
      if (prior.view.phase !== 'blocked' || prior.view.retryable !== true || prior.previous.includes(id) ||
          prior.view.id === id || prior.previous.length >= 256)
        throw Error('This node already has an installation record. Check its original request.');
      return { target, view: initial, previous: [...prior.previous, prior.view.id] };
    });
    const active: Active = { id };
    this.active.set(nodeId, active);
    void this.run(target, initial, install, audit, active).catch(this.onError).finally(() => this.active.delete(nodeId));
    return structuredClone(initial);
  }

  private async run(target: StageFenceRecipient, initial: InitialNodeInstall, install: Install,
    audit: (view: InitialNodeInstall) => Promise<void>, active: Active) {
    let view = initial;
    const save = (next: InitialNodeInstall) => {
      this.store.kvUpdateSync<Receipt>(key(initial.nodeId), current => {
        if (!current || !isDeepStrictEqual(current.view, view)) throw Error('Initial installation changed');
        match(current, target);
        return { ...current, view: next };
      });
      view = next;
    };
    const update = (delta: Partial<InitialNodeInstall>) => ({ ...view, ...delta, updatedAt: Math.max(view.updatedAt, Date.now()) });
    try {
      await audit(initial);
      const roles = await install(async (phase, artifact = view.artifact) => {
        this.controller();
        if (order.indexOf(phase) !== order.indexOf(view.phase) + 1 || !digest.test(artifact) ||
            (view.artifact && artifact !== view.artifact)) throw Error('Unexpected installation transition');
        save(update({ phase, artifact }));
        await audit(view);
      }, step => {
        if (view.phase === 'transferring') active.transferStep = step;
      });
      const pids = [roles.ownerPid, roles.guardianPid, roles.backendPid];
      if (view.phase !== 'verifying' || new Set(pids).size !== 3 || pids.some(p => !Number.isSafeInteger(p) || p <= 0))
        throw Error('Incomplete first start');
      const ready = update({ phase: 'ready', roles });
      await audit(ready);
      save(ready);
    } catch (error) {
      const known = error instanceof InitialInstallationIssue;
      save(update({ phase: 'blocked', retryable: known && error.retryable && view.phase === 'inspecting',
        error: known ? error.message : 'Could not confirm the ' + view.phase + ' step. Check the original operation before continuing.' }));
      await audit(view);
    }
  }
}
