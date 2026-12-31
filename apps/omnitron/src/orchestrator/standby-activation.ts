import { createHash, timingSafeEqual } from 'node:crypto';
import type { AppHealthAnswer } from '../config/types.js';
import type { RuntimeStandby } from '../runtime/context.js';
import { reviewedTasks, type StandbyTask } from './standby-topology.js';

type Start = () => void | Promise<void>;
type Phase = 'registering' | 'ready' | 'activating' | 'active' | 'failed' | 'closed';

function checkKey(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))
    throw Error('Invalid activation capability');
}

export function activationVerifier(capabilitySha256: unknown) {
  checkKey(capabilitySha256);
  const proof = Buffer.from(capabilitySha256, 'hex');
  return (capability: unknown) => {
    checkKey(capability);
    if (!timingSafeEqual(createHash('sha256').update(capability).digest(), proof))
      throw Error('Invalid activation capability');
  };
}

/** Each child has its own owner-issued capability. The only reference given
 * to application modules is the frozen registration interface. */
export class StandbyActivation {
  readonly #verify: (capability: unknown) => void;
  readonly #expected: ReadonlyMap<string, StandbyTask['order']>;
  readonly #tasks = new Map<string, { start: Start; order: 'service' | 'scheduler' }>();
  #phase: Phase = 'registering';
  #deferredImport: Start | undefined;
  #activation?: Promise<void>;
  readonly context: RuntimeStandby;

  constructor(capabilitySha256: unknown, tasks: readonly StandbyTask[]) {
    // A fork can inspect its creation envelope. It contains only the proof,
    // so copying it into an RPC cannot authorize this worker's activation.
    this.#verify = activationVerifier(capabilitySha256);
    this.#expected = reviewedTasks(tasks);
    const isActive = () => this.#phase === 'active';
    this.context = Object.freeze<RuntimeStandby>({
      get active() { return isActive(); },
      defer: (label, start, order = 'service') => {
        if (this.#phase !== 'registering') throw Error('Standby registration is closed');
        if (this.#expected.get(label) !== order || this.#tasks.has(label) || typeof start !== 'function') {
          this.#phase = 'failed';
          throw Error('Invalid or duplicate standby registration');
        }
        this.#tasks.set(label, { start, order });
      },
    });
  }

  #checkRegistrations(): void {
    if (this.#tasks.size !== this.#expected.size) {
      this.#phase = 'failed';
      throw Error('Incomplete standby task registration');
    }
  }

  /** An HTTP listener or topology provider has already started its application.
   * A background-only child defers even its application import until activation. */
  ready(deferredImport?: Start): void {
    if (this.#phase !== 'registering' || (deferredImport ? this.#tasks.size !== 0 : !this.#tasks.size))
      throw Error('Standby process has no valid startup registration');
    if (!deferredImport) this.#checkRegistrations();
    this.#deferredImport = deferredImport;
    this.#phase = 'ready';
  }

  async activate(capability: unknown): Promise<void> {
    this.#verify(capability);
    if (this.#phase === 'closed') throw Error('Standby process is closed');
    if (this.#activation) return this.#activation;
    if (this.#phase !== 'ready') throw Error('Standby process is not ready');
    this.#phase = 'activating';
    // Publish the promise before entering any application code. A lost reply
    // can join the result but can never repeat a partially completed task.
    this.#activation = Promise.resolve().then(() => this.#run());
    return this.#activation;
  }

  #expect(phase: Phase): void {
    if (this.#phase !== phase) throw Error('Standby activation interrupted');
  }

  async #run(): Promise<void> {
    try {
      this.#expect('activating');
      if (this.#deferredImport) {
        this.#phase = 'registering';
        await this.#deferredImport();
        this.#expect('registering');
        this.#checkRegistrations();
        this.#phase = 'activating';
      }
      for (const order of ['service', 'scheduler']) {
        for (const task of this.#tasks.values()) {
          if (task.order !== order) continue;
          this.#expect('activating');
          await task.start();
        }
      }
      this.#expect('activating');
      this.#phase = 'active';
    } catch (error) {
      if (this.#phase !== 'closed') this.#phase = 'failed';
      throw error;
    } finally {
      this.#deferredImport = undefined;
      this.#tasks.clear();
    }
  }

  async close(): Promise<void> {
    this.#phase = 'closed';
    this.#deferredImport = undefined;
    this.#tasks.clear();
    // Shutdown waits for any current callback before tearing down its providers.
    await this.#activation?.catch(() => undefined);
  }

  health(answer?: AppHealthAnswer): AppHealthAnswer {
    if (this.#phase === 'active' && answer) return answer;
    const failure = this.#phase === 'failed' || this.#phase === 'closed' || this.#phase === 'active';
    const message = this.#activation && this.#phase === 'registering' ? 'activating' : this.#phase;
    return {
      status: failure || answer?.status === 'unhealthy' ? 'unhealthy' : 'degraded',
      checks: [...(answer?.checks ?? []), { name: 'standby', status: failure ? 'fail' : 'warn', message }],
    };
  }
}
