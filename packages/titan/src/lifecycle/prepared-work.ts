/** A durable operation belongs to the application, not to a PID or deployment.
 * claim must atomically reconcile the same key across owners and generations.
 * A missing reply to a previous call is not evidence that retry is safe. */
export interface PreparedOperation {
  readonly operationId: string;
  claim(operationId: string, signal: AbortSignal): Promise<'claimed' | 'committed' | 'unknown'>;
  activate(operationId: string, signal: AbortSignal): Promise<void>;
  /** Join outstanding work before its providers are disposed, even if activation failed. */
  drain(): Promise<void>;
}

/** The owner grants activation separately, after checking that the same
 * generation is still ready. A repeated RPC joins the original outcome. */
export class PreparedWork {
  readonly #key: string;
  #claim?: Promise<void>;
  #decision?: 'claimed' | 'committed';
  #activation?: Promise<void>;
  #drain?: Promise<void>;

  private constructor(private readonly operation: PreparedOperation, private readonly controller: AbortController) {
    this.#key = operation.operationId;
  }

  static async prepare(prepare: (signal: AbortSignal) => Promise<PreparedOperation>): Promise<PreparedWork> {
    const controller = new AbortController();
    let operation: PreparedOperation | undefined;
    try {
      operation = await prepare(controller.signal);
      const work = new PreparedWork(operation, controller);
      const key = work.#key;
      if (typeof key !== 'string' || !key || key.trim() !== key || typeof operation.claim !== 'function' ||
          typeof operation.activate !== 'function' || typeof operation.drain !== 'function')
        throw Error('Expected a stable operation id and claim, activate and drain hooks');
      return work;
    } catch (error) {
      controller.abort();
      if (typeof operation?.drain === 'function') await operation.drain();
      throw error;
    }
  }

  async claim(): Promise<void> {
    const { signal } = this.controller;
    signal.throwIfAborted();
    await (this.#claim ??= Promise.resolve().then(async () => {
      signal.throwIfAborted();
      const outcome = await this.operation.claim(this.#key, signal);
      signal.throwIfAborted();
      if (outcome !== 'claimed' && outcome !== 'committed')
        throw Error('Operation outcome is uncertain; reconcile before activation');
      this.#decision = outcome;
    }));
  }

  async activate(): Promise<void> {
    const { signal } = this.controller;
    signal.throwIfAborted();
    if (!this.#decision) throw Error('Operation not claimed');
    await (this.#activation ??= Promise.resolve().then(async () => {
      signal.throwIfAborted();
      if (this.#decision === 'claimed') await this.operation.activate(this.#key, signal);
      signal.throwIfAborted();
    }));
  }

  drain(): Promise<void> {
    this.#drain ??= Promise.resolve().then(async () => {
      await (this.#activation ?? this.#claim)?.catch(() => undefined);
      await this.operation.drain();
    });
    this.controller.abort();
    return this.#drain;
  }
}
