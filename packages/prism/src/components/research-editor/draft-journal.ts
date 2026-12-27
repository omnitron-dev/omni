import type { ResearchDraft, ResearchDraftStore } from './drafts.js';

export type DraftStatus = 'disabled' | 'empty' | 'writing' | 'saved' | 'error';

/** Serialize writes with at most one waiting snapshot. Never remove a draft
 * after a storage failure or another tab's write without the store's CAS. */
export class DraftJournal {
  status: DraftStatus = 'empty';
  private readonly stop: () => void;
  private next?: { draft?: ResearchDraft; receipt?: (saved: boolean) => void };
  private active?: Promise<void>;
  private closed = false;

  constructor(
    private readonly store: ResearchDraftStore,
    private readonly changed: () => void,
    private readonly denied: () => void
  ) {
    this.stop = store.onRevoke(denied);
  }

  private failed(error: unknown) {
    this.status = 'error';
    if (error && typeof error === 'object' && 'code' in error && error.code === 'draft_revoked') this.denied();
  }

  async load() {
    try {
      const draft = await this.store.load();
      if (!this.closed) this.status = draft ? 'saved' : 'empty';
      return draft;
    } catch (error) {
      this.failed(error);
      throw error;
    }
  }

  write(value?: ResearchDraft) {
    if (this.closed || (!value && this.status === 'empty' && !this.active && !this.next)) return;
    this.status = 'writing';
    // Later keystrokes can replace the waiting snapshot. Preserve the
    // receipt only when that snapshot still carries the same operation.
    const receipt = this.next?.receipt;
    const carries = receipt && this.next?.draft?.sent === value?.sent;
    if (!carries) receipt?.(false);
    this.next = { draft: value, receipt: carries ? receipt : undefined };
    if (this.active) return;
    this.active = Promise.resolve().then(async () => {
      while (this.next && !this.closed) {
        this.status = 'writing';
        const { draft, receipt: confirm } = this.next;
        this.next = undefined;
        try {
          if (draft) await this.store.save(draft);
          else await this.store.clear();
          this.status = draft ? 'saved' : 'empty';
          confirm?.(!this.closed);
        } catch (error) {
          confirm?.(false);
          this.failed(error);
        }
      }
      if (!this.closed) {
        this.active = undefined;
        this.changed();
      }
    });
  }

  /** Called synchronously after enqueueing the request checkpoint. Later
   * writes do not delay the RPC once its immutable head has been saved. */
  async confirmSent(operationId: string): Promise<boolean> {
    const entry = this.next;
    if (!entry || entry.receipt || entry.draft?.sent !== operationId) return false;
    return new Promise((resolve) => {
      entry.receipt = resolve;
    });
  }

  async flush() {
    while (this.active) await this.active;
  }

  close(purge: boolean) {
    this.closed = true;
    this.stop();
    this.next?.receipt?.(false);
    this.next = undefined;
    const revoke = purge ? this.store.revoke() : Promise.resolve();
    this.active = Promise.allSettled([this.active, revoke]).then((results) => {
      this.status = results.some((result) => result.status === 'rejected') ? 'error' : 'empty';
      this.active = undefined;
      this.changed();
    });
  }
}
