import { errorStatus, isAuthError } from '@omnitron-dev/netron-browser/middleware';
import type { ResearchWorkflow } from './workflow.js';
import type { ResearchSubscription } from './live-transport.js';
import { overviewFilter, type ResearchReviewOverview, type ResearchReviewOverviewFilter } from './review-overview.js';
import { exportReviewOverview, type ResearchReportFormat } from './review-export.js';

import type { ResearchReviewDetailQuery } from './review-documents.js';
type Save = (file: ReturnType<typeof exportReviewOverview>) => void;
type State = {
  readonly status: 'connecting' | 'loading' | 'ready' | 'offline' | 'denied' | 'failed' | 'exporting' | 'exportError';
  readonly page?: ResearchReviewOverview;
  readonly live?: boolean;
  readonly scope?: ResearchReviewDetailQuery;
};

/** A feed exists only while the collection panel is mounted. Reads begin
 * after registration, so commits during the initial read cannot fall into a gap. */
export class ReviewOverviewFeed {
  private state: State = { status: 'connecting' };
  private listeners = new Set<() => void>();
  private session = 0;
  private subscription?: ResearchSubscription;
  private id?: string;
  private scope?: ResearchReviewDetailQuery;
  private cursors: string[] = [];
  private pending?: { format: ResearchReportFormat; save: Save };
  private sequence = 0;
  private reading?: number;
  private online = false;
  constructor(
    private readonly api: Pick<ResearchWorkflow, 'watchOverview' | 'overview' | 'subscribe'>,
    private filter: ResearchReviewOverviewFilter = {},
    private readonly windowFor?: (filter: ResearchReviewOverviewFilter) => ResearchReviewOverviewFilter
  ) {}
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = () => this.state;
  private update(state: State) {
    this.state = this.scope ? { ...state, scope: { ...this.scope, after: this.cursors.at(-1) } } : state;
    for (const notify of this.listeners) notify();
  }
  private reset() {
    ++this.sequence;
    this.id = undefined;
    this.online = false;
    this.reading = undefined;
    this.cursors = [];
    this.pending = undefined;
  }
  private close() {
    ++this.session;
    this.reset();
    this.subscription?.close();
    this.subscription = undefined;
  }
  connect = () => {
    this.close();
    const session = this.session;
    this.update({ status: 'connecting' });
    const subscription = this.api.watchOverview((event, id) => {
      if (session !== this.session) return;
      if (event === 'denied') this.deny();
      else if (event === 'disconnected') {
        this.reset();
        this.update({ status: 'offline' });
      } else if (event === 'ready') {
        this.id = id;
        this.online = true;
        this.refresh();
      } else if (event === 'overview' && this.online) this.refresh();
    });
    if (session !== this.session) subscription?.close();
    else if (subscription) this.subscription = subscription;
    else {
      // Snapshot-only adapters have no remote invalidation channel.
      const close = this.api.subscribe(this.refresh);
      this.subscription = { close, reconnect: this.refresh };
      this.online = true;
      this.refresh();
    }
    return () => {
      if (this.session === session) this.close();
    };
  };
  private deny() {
    this.close();
    this.update({ status: 'denied' });
  }
  apply(filter: ResearchReviewOverviewFilter) {
    this.filter = overviewFilter(filter);
    this.scope = undefined;
    this.pending = undefined;
    this.refresh();
  }
  inspect(scope?: Omit<ResearchReviewDetailQuery, 'after'>) {
    this.scope = scope && { period: scope.period, bucket: scope.bucket, metric: scope.metric, limit: scope.limit };
    this.cursors = [];
    this.pending = undefined;
    this.request(true);
  }
  navigate(forward: boolean) {
    if (this.reading || !this.scope) return;
    if (forward) {
      const next = this.state.page?.details?.next;
      if (!next) return;
      this.cursors.push(next);
    } else if (!this.cursors.pop()) return;
    this.request(true);
  }
  cancelExport() {
    this.pending = undefined;
  }
  export(format: ResearchReportFormat, save: Save) {
    if (!this.online || !this.state.page || this.pending || this.reading) return;
    this.pending = { format, save };
    this.request(false);
  }
  refresh = () => {
    if (!this.online) {
      this.subscription?.reconnect();
      return;
    }
    // An update can insert an earlier document or change permissions.
    this.cursors = [];
    // Advance open-ended windows on a push, never by polling. Pin a
    // selected interval so its documents cannot silently shift overnight.
    if (this.windowFor && this.scope?.bucket === undefined) this.filter = overviewFilter(this.windowFor(this.filter));
    this.request(false);
  };
  private request(navigating: boolean) {
    if (!this.online) return;
    this.sequence++;
    const prior = navigating && this.state.page ? { ...this.state.page, details: undefined } : undefined;
    this.update(
      this.pending
        ? { status: 'exporting', page: this.reading ? undefined : this.state.page }
        : { status: 'loading', ...(prior && { page: prior, live: this.state.live }) }
    );
    if (!this.reading) void this.read();
  }
  private async read() {
    const sequence = this.sequence;
    this.reading = sequence;
    try {
      const after = this.cursors.at(-1);
      const page = await this.api.overview(
        this.scope ? { ...this.filter, details: { ...this.scope, ...(after && { after }) } } : this.filter,
        this.id
      );
      if (sequence !== this.sequence) return;
      const pending = this.pending;
      this.pending = undefined;
      if (pending) {
        try {
          pending.save(exportReviewOverview(page, pending.format));
        } catch {
          this.update({ status: 'exportError', page, live: !!this.id });
          return;
        }
      }
      this.update({ status: 'ready', page, live: !!this.id });
    } catch (error) {
      if (sequence !== this.sequence) return;
      this.pending = undefined;
      if (isAuthError(error)) this.deny();
      else if (this.cursors.length && errorStatus(error) === 409) {
        // Only a continuation can restart. Never replay a download.
        this.refresh();
      } else this.update({ status: 'failed' });
    } finally {
      // A disconnect detaches an old RPC entirely. Within one connection
      // any number of invalidations coalesce into one trailing snapshot.
      if (this.reading === sequence) {
        this.reading = undefined;
        if (sequence !== this.sequence && this.online) void this.read();
      }
    }
  }
}
