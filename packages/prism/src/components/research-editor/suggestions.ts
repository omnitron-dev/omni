import {
  ReviewChannel,
  check,
  positive,
  operationId,
  researchAnchor,
  time,
  type Page,
  type ResearchAnchor,
} from './review-channel.js';

export type ResearchSuggestionStatus = 'open' | 'accepted' | 'rejected' | 'detached';
export interface ResearchSuggestion {
  readonly id: number;
  readonly author: string;
  readonly createdAt: number;
  readonly status: ResearchSuggestionStatus;
  readonly quote: string;
  readonly patch: string;
  readonly from: number | null;
  readonly to: number | null;
  readonly anchorRevision: number;
  readonly reviewer: string | null;
  readonly reviewedAt: number | null;
  readonly acceptedRevision: number | null;
}
export interface ResearchSuggestionPage extends Page {
  readonly suggestions: readonly ResearchSuggestion[];
}
type Filter = { beforeId?: number; status?: ResearchSuggestionStatus; limit?: number };
export type ResearchSuggestionChange = (
  | ({ action: 'propose'; patch: string } & ResearchAnchor)
  | { action: 'accept' | 'reject'; id: number; baseRevision: number; baseHash: string }
) & { operationId: string };
export type ResearchSuggestionResult =
  | { success: true; id: number; status: 'open' | 'accepted' | 'rejected'; revision: number; hash: string }
  | { success: false; conflict: true };
export interface ResearchSuggestionTransport {
  listLiveSuggestions(input: { docId: string } & Filter): Promise<ResearchSuggestionPage>;
  writeLiveSuggestion(input: ResearchSuggestionChange & { docId: string }): Promise<ResearchSuggestionResult>;
}

export const validPatch = (patch: string) =>
  typeof patch === 'string' && patch.length <= 4096 && !/[\uD800-\uDFFF]/u.test(patch) && !patch.includes('\0');
const validRevision = (revision: number) => Number.isSafeInteger(revision) && revision >= 0;
const validHash = (hash: string) => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash);
export class ResearchSuggestions extends ReviewChannel<ResearchSuggestionTransport> {
  anchor(from: number, to: number) {
    return researchAnchor(this.session.getSnapshot(), from, to, true);
  }
  async list({ status, beforeId, limit = 20 }: Filter = {}): Promise<ResearchSuggestionPage> {
    const current = this.current();
    check(positive(limit) && limit <= 50 && (beforeId === undefined || positive(beforeId)));
    const page = await this.request(() =>
      this.rpc.listLiveSuggestions({
        docId: this.session.docId,
        limit,
        ...(beforeId !== undefined && { beforeId }),
        ...(status && { status }),
      })
    );
    this.page(page, current);
    check(
      Array.isArray(page.suggestions) && page.suggestions.length <= limit && (!page.more || page.suggestions.length > 0)
    );
    let previous = beforeId ?? Infinity;
    for (const item of page.suggestions) {
      check(
        item &&
          positive(item.id) &&
          item.id < previous &&
          time(item.createdAt) &&
          typeof item.author === 'string' &&
          ['open', 'accepted', 'rejected', 'detached'].includes(item.status) &&
          (!status || item.status === status) &&
          validRevision(item.anchorRevision) &&
          item.anchorRevision <= page.headRevision &&
          validPatch(item.patch) &&
          validPatch(item.quote) &&
          item.patch !== item.quote
      );
      previous = item.id;
      if (item.status === 'open')
        check(
          item.anchorRevision === page.headRevision &&
            item.from !== null &&
            item.to !== null &&
            this.anchor(item.from, item.to)?.quote === item.quote
        );
      else check(item.from === null && item.to === null);
      if (item.status === 'accepted' || item.status === 'rejected')
        check(typeof item.reviewer === 'string' && item.reviewedAt !== null && time(item.reviewedAt));
      else check(item.reviewer === null && item.reviewedAt === null);
      check(
        item.status === 'accepted'
          ? item.acceptedRevision !== null &&
              positive(item.acceptedRevision) &&
              item.acceptedRevision <= page.headRevision
          : item.acceptedRevision === null
      );
    }
    return page;
  }
  /** The original request must survive an uncertain acknowledgement. A successful
   * decision is observed through the ordinary authorized revision log. */
  async write(change: ResearchSuggestionChange): Promise<ResearchSuggestionResult> {
    this.current();
    check(operationId(change.operationId) && validRevision(change.baseRevision) && validHash(change.baseHash));
    if (change.action === 'propose') {
      check(
        validPatch(change.patch) &&
          validPatch(change.quote) &&
          change.patch !== change.quote &&
          validRevision(change.from) &&
          validRevision(change.to) &&
          change.to - change.from === change.quote.length
      );
      if (this.session.isCurrentRevision(change.baseRevision, change.baseHash))
        check(this.anchor(change.from, change.to)?.quote === change.quote);
    } else check(positive(change.id));
    const result = await this.request(() => this.rpc.writeLiveSuggestion({ ...change, docId: this.session.docId }));
    check(
      result &&
        (result.success === true
          ? positive(result.id) &&
            validRevision(result.revision) &&
            validHash(result.hash) &&
            (change.action === 'accept'
              ? result.revision === change.baseRevision + 1 && result.hash !== change.baseHash
              : result.revision === change.baseRevision && result.hash === change.baseHash) &&
            (change.action === 'propose'
              ? result.status === 'open'
              : result.id === change.id && result.status === (change.action === 'accept' ? 'accepted' : 'rejected'))
          : result.success === false && result.conflict === true)
    );
    if (!result.success || !this.session.isCurrentRevision(result.revision, result.hash))
      await this.session.synchronize(false);
    const { status, revision, hash } = this.session.getSnapshot();
    check(status !== 'denied' && status !== 'missing');
    if (result.success && revision === result.revision) check(hash === result.hash);
    this.invalidate();
    return result;
  }
}
