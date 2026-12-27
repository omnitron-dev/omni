/** Metadata returned without loading historical text into the browser. */
export interface ResearchRevisionInfo {
  readonly revision: number;
  readonly hash: string;
  readonly updatedAt: number;
  readonly author: string | null;
  readonly byteLength: number;
  readonly restoredFrom: number | null;
}

export interface ResearchHistoricalRevision extends ResearchRevisionInfo {
  readonly docId: string;
  readonly content: string;
}

export interface ResearchRevisionPage {
  readonly docId: string;
  readonly headRevision: number;
  readonly headHash: string;
  readonly revisions: readonly ResearchRevisionInfo[];
  readonly more: boolean;
}

export interface ResearchHistoryTransport {
  listLiveRevisions(input: { docId: string; beforeRevision?: number; limit?: number }): Promise<ResearchRevisionPage>;
  getLiveRevision(input: { docId: string; revision: number }): Promise<ResearchHistoricalRevision | null>;
  restoreLiveRevision(input: {
    docId: string;
    revision: number;
    hash: string;
    baseRevision: number;
    baseHash: string;
    operationId: string;
  }): Promise<{ success: boolean; revision: number; conflict?: boolean; hash?: string; content?: string }>;
}

export type ResearchRestoreResult = 'restored' | 'stale' | 'blocked' | 'unknown' | 'rejected';

const integer = (n: number) => Number.isSafeInteger(n) && n >= 0;
const digest = (s: string) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);

export function validRevision(item: ResearchRevisionInfo) {
  return (
    item &&
    integer(item.revision) &&
    digest(item.hash) &&
    integer(item.byteLength) &&
    integer(item.updatedAt) &&
    item.updatedAt <= 8.64e15 &&
    (item.author === null || typeof item.author === 'string') &&
    (item.restoredFrom === null || (integer(item.restoredFrom) && item.restoredFrom < item.revision))
  );
}

export function validPage(page: ResearchRevisionPage, docId: string, limit: number, before?: number) {
  if (
    !page ||
    page.docId !== docId ||
    !integer(page.headRevision) ||
    !digest(page.headHash) ||
    !Array.isArray(page.revisions) ||
    page.revisions.length > limit ||
    typeof page.more !== 'boolean'
  )
    return false;
  let expected = Math.min(page.headRevision, before === undefined ? page.headRevision : before - 1);
  for (const item of page.revisions) {
    if (
      !validRevision(item) ||
      item.revision !== expected ||
      (item.revision === page.headRevision && item.hash !== page.headHash)
    )
      return false;
    expected--;
  }
  const remaining = expected >= 0;
  return page.more === remaining && (!remaining || page.revisions.length > 0);
}

/** Validate both stored revisions and independently published snapshots. */
export async function verifiedSize({
  revision,
  hash,
  content,
}: Pick<ResearchHistoricalRevision, 'content' | 'hash' | 'revision'>) {
  if (
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    typeof content !== 'string' ||
    /[\uD800-\uDFFF]/u.test(content)
  )
    return undefined;
  const encoded = new TextEncoder().encode(content);
  const bytes = await crypto.subtle.digest('SHA-256', encoded);
  return hash === Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')
    ? encoded.byteLength
    : undefined;
}
