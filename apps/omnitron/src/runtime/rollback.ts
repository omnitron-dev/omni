import type { RuntimeRollback } from './context.js';

/** Private requests on the authenticated owner channel. No launch arguments,
 * configuration data, or worker callbacks are transported. */
export interface RollbackQuery {
  app: string;
  manifestSha256: string;
  challenge: string;
  requiredFacts: readonly string[];
}

export interface RollbackInspection extends RollbackQuery {
  generation: string;
  workers: readonly { id: string; pid: number }[];
}

export interface RollbackProbe extends RollbackQuery {
  pid: number;
}

const label = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value);
const failure = () => Error('Unconfirmed rollback facts');
const limit = 64;

export function validRollbackQuery(query: RollbackQuery): boolean {
  const facts = query?.requiredFacts;
  return typeof query?.manifestSha256 === 'string' && /^[a-f0-9]{64}$/.test(query.manifestSha256) &&
    typeof query.challenge === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(query.challenge) &&
    Array.isArray(facts) && facts.length > 0 && facts.length <= limit && new Set(facts).size === facts.length &&
    Array.from(facts).every(label);
}

/** One registry per installed bootstrap, including pool replicas. A failed
 * observation invalidates the evidence for this lifetime. It never stops
 * an application or changes the rights of a passive worker. */
export class RollbackFacts {
  readonly #checks = new Map<string, () => boolean>();
  #phase: 'registering' | 'ready' | 'invalid' = 'registering';
  readonly context: RuntimeRollback = Object.freeze<RuntimeRollback>({
    register: (name, inspect) => {
      if (this.#phase !== 'registering' || !label(name) || this.#checks.has(name) ||
          this.#checks.size >= limit || typeof inspect !== 'function') {
        this.#phase = 'invalid';
        return;
      }
      this.#checks.set(name, inspect);
      this.#evaluate(inspect);
    },
  });

  constructor(private readonly app: string, private readonly manifest: string) {}

  ready() {
    if (this.#phase !== 'registering') return;
    this.#phase = 'ready';
    for (const check of this.#checks.values()) this.#evaluate(check);
  }

  #evaluate(inspect: () => boolean) {
    try {
      const answer: unknown = inspect();
      if (answer === true) return;
      if (answer instanceof Promise) void answer.catch(() => {});
    } catch { /* Never forward the provider error. */ }
    this.#phase = 'invalid';
  }

  inspect(query: RollbackProbe) {
    if (this.#phase !== 'ready' || !validRollbackQuery(query) ||
        query.app !== this.app || query.manifestSha256 !== this.manifest || query.pid !== process.pid ||
        query.requiredFacts.length !== this.#checks.size || query.requiredFacts.some(key => !this.#checks.has(key)))
      throw failure();
    for (const key of query.requiredFacts) this.#evaluate(this.#checks.get(key)!);
    if (this.#phase !== 'ready') throw failure();
    return { app: this.app, pid: process.pid, manifestSha256: this.manifest,
      challenge: query.challenge, facts: [...query.requiredFacts] };
  }
}
