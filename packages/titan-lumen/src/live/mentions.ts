import { Errors } from '@omnitron-dev/titan/errors';
import type { LiveEditActor, LiveMention, LiveMentionQuery, LiveNotificationCursor, LiveNotificationKey } from '../types.js';
import type { ReviewSession } from './review-context.js';
import { validPath } from './revisions.js';

const MAX_MENTIONS = 16;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647;
const username = (s: string) => typeof s === 'string' && !!s && s.length <= 256 && s.isWellFormed() &&
  !s.startsWith('@') && !/[\s\p{Cc}\p{Cf}]/u.test(s);

export function validateInbox(input: LiveMentionQuery | LiveNotificationCursor | LiveNotificationKey,
  kind: 'targets' | 'list' | 'read') {
  const keys = kind === 'targets' ? ['query', 'limit'] : kind === 'list' ? ['beforeId', 'limit', 'unreadOnly'] : ['id'];
  if (!input || typeof input !== 'object' || Array.isArray(input) || !validPath(input.docId) ||
    Object.keys(input).some(k => k !== 'docId' && !keys.includes(k)) ||
    (kind === 'read' && (!('id' in input) || !positive(input.id))) ||
    ('beforeId' in input && input.beforeId !== undefined && !positive(input.beforeId)) ||
    ('limit' in input && input.limit !== undefined && (!positive(input.limit) || input.limit > 50)) ||
    ('unreadOnly' in input && input.unreadOnly !== undefined && typeof input.unreadOnly !== 'boolean') ||
    ('query' in input && input.query !== undefined && (typeof input.query !== 'string' ||
      input.query.length > 256 || !input.query.isWellFormed() || /[\p{Cc}\p{Cf}]/u.test(input.query))))
    throw Errors.badRequest('Invalid notification request');
}

/** Explicit ranges are required. Pasted prose, code and email addresses
 * never become notifications by scanning a message for @ characters. */
export function copyMentions(body: string, input: readonly LiveMention[]): LiveMention[] {
  if (!Array.isArray(input) || input.length > MAX_MENTIONS) throw Errors.badRequest('Invalid mention list');
  let last = 0;
  const result: LiveMention[] = [];
  for (const item of input) {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
      Object.keys(item).some(k => !['userId', 'from', 'to'].includes(k)))
      throw Errors.badRequest('Invalid mention item');
    const { userId, from, to } = item;
    if (!username(userId) || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) ||
      from < last || to <= from || to > body.length || body.slice(from, to) !== '@' + userId ||
      /[\p{L}\p{M}\p{N}@_.+-]$/u.test(body.slice(0, from)) ||
      /^\.?[\p{L}\p{M}\p{N}@_+-]/u.test(body.slice(to)))
      throw Errors.badRequest('Expected ordered, exact UTF-16 mentions');
    result.push({ userId, from, to });
    last = to;
  }
  return result;
}

export function storedMentions(body: string, mentions?: string | null) {
  if (mentions == null) return {};
  return { mentions: copyMentions(body, JSON.parse(mentions)) };
}

/** Scope each grant to a single source snapshot and a single request. The
 * section filter receives only roles. Reuse its result for equal arrays so
 * a directory of 50 coauthors does not hash a long article 50 times. */
export function readableBy({ canReadAs }: ReviewSession, content: string) {
  const grants = new Map<string, boolean>();
  return ({ roles }: LiveEditActor) => {
    const key = JSON.stringify(roles);
    if (!grants.has(key)) grants.set(key, canReadAs(content, roles));
    return grants.get(key)!;
  };
}

/** The directory belongs to the application. Public cursor IDs are anonymous
 * and do not confer permission to discover names or look up arbitrary users. */
export async function candidates(
  { corpus, path, author, resolveMentionTargets }: ReviewSession,
  query: string, limit: number, userIds?: readonly string[]
): Promise<LiveEditActor[]> {
  if (!resolveMentionTargets) return [];
  let raw: readonly LiveEditActor[];
  try {
    raw = await resolveMentionTargets({ corpusId: corpus, docId: path, author, query, limit,
      ...(userIds && { userIds: [...userIds] }) });
  } catch {
    throw Errors.unavailable('Document directory unavailable');
  }
  if (!Array.isArray(raw) || raw.length > limit) throw Errors.unavailable('Invalid document directory result');
  const found = new Map<string, LiveEditActor>();
  for (const actor of raw) {
    if (!actor || !username(actor.userId) || actor.userId === author || !Array.isArray(actor.roles) ||
      actor.roles.some((role: unknown) => typeof role !== 'string') ||
      (userIds ? !userIds.includes(actor.userId) : !actor.userId.toLowerCase().includes(query.toLowerCase()))) continue;
    found.set(actor.userId, { userId: actor.userId, roles: [...actor.roles] });
  }
  return [...found.values()];
}
