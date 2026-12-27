import { isAuthError } from '@omnitron-dev/netron-browser/middleware';
import type { ResearchCollaboration, ResearchCollaborationState } from './collaboration.js';
import { validSelection } from './presence.js';

export interface Page {
  readonly docId: string;
  readonly headRevision: number;
  readonly headHash: string;
  readonly more: boolean;
}

export interface ResearchAnchor {
  readonly from: number;
  readonly to: number;
  readonly quote: string;
  readonly baseRevision: number;
  readonly baseHash: string;
}

export function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid or stale review data');
}
export const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
export const time = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 8.64e15;
export const text = (value: string, limit: number) =>
  typeof value === 'string' &&
  value.length <= limit &&
  !!value.trim() &&
  !/[\uD800-\uDFFF]/u.test(value) &&
  !value.includes('\0');

export const operationId = (value: string) =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
export function available(state: ResearchCollaborationState) {
  return (
    state.status === 'ready' &&
    !state.pending &&
    state.revisionId !== undefined &&
    state.connection !== 'disconnected' &&
    state.connection !== 'connecting'
  );
}

/** Only anchor an acknowledged, exact range. No searching by quote. */
export function researchAnchor(
  state: ResearchCollaborationState,
  from: number,
  to: number,
  allowEmpty = false
): ResearchAnchor | undefined {
  const { source, hash, revision } = state;
  if (
    state.status !== 'ready' ||
    state.pending ||
    source === undefined ||
    hash === undefined ||
    revision === undefined ||
    from > to ||
    to - from > 4096 ||
    !validSelection(source, { anchor: from, head: to })
  )
    return undefined;
  const quote = source.slice(from, to);
  if (!allowEmpty && !quote.trim()) return undefined;
  return { from, to, baseRevision: revision, baseHash: hash, quote };
}

/** Subscription lifetime, response fencing and access revocation are shared by all review channels. */
export abstract class ReviewChannel<Transport> {
  private epoch = 0;
  private readonly listeners = new Set<() => void>();
  constructor(
    protected readonly session: ResearchCollaboration,
    protected readonly rpc: Transport,
    private readonly notify: (listener: () => void) => void
  ) {}
  getVersion = () => this.epoch;
  subscribe = (callback: () => void) => {
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
    };
  };
  invalidate() {
    this.epoch++;
    for (const callback of this.listeners) this.notify(callback);
  }

  protected current() {
    const state = this.session.getSnapshot();
    check(available(state));
    return state;
  }
  protected async request<T>(fn: () => Promise<T>) {
    try {
      const value = await fn();
      const { status } = this.session.getSnapshot();
      check(status !== 'denied' && status !== 'missing');
      return value;
    } catch (error) {
      if (isAuthError(error)) this.session.revoke();
      throw error;
    }
  }
  protected page(page: Page, expected: ResearchCollaborationState) {
    const state = this.current();
    check(
      page &&
        page.docId === this.session.docId &&
        state.revisionId === expected.revisionId &&
        page.headRevision === state.revision &&
        page.headHash === state.hash &&
        typeof page.more === 'boolean'
    );
  }
}
