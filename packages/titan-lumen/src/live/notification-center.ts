import { randomUUID } from 'node:crypto';
import { Errors } from '@omnitron-dev/titan/errors';
import { sql, type Transaction } from '@omnitron-dev/titan-database';
import { sha256 } from './channels.js';
import type { LumenAuthoringDatabase } from './schema.js';

type Tx = Transaction<LumenAuthoringDatabase>;

/** A recipient-scoped head gives all documents a commit-order boundary.
 * A writer holding a lower number cannot commit behind a later delivery.
 * Acquire recipient rows in a stable order and retry a lost lock with the
 * enclosing document mutation. Only random keys leave this table. */
export async function allocateInboxPositions(tx: Tx, corpus: string, recipients: string[]) {
  const heads = await tx.insertInto('lumen_inbox_heads')
    .values(recipients.sort().map(recipient => ({ corpus, recipient, position: 1 })))
    .onConflict(c => c.columns(['corpus', 'recipient'])
      .doUpdateSet({ position: sql<number>`lumen_inbox_heads.position + 1` }))
    .returning(['recipient', 'position']).execute();
  if (heads.length !== recipients.length) throw Errors.unavailable('Missing inbox sequence');
  return heads;
}

async function append(
  tx: Tx, corpus: string, path: string, recipients: string[],
  notificationIds: ReadonlyMap<string, number> | null, workflowVersion: number | null
) {
  if (!recipients.length) return;
  const heads = await allocateInboxPositions(tx, corpus, recipients);
  const document_hash = sha256(path);
  await tx.insertInto('lumen_inbox').values(heads.map(({ recipient, position }) => ({
    corpus, path, recipient, position, id: randomUUID(), document_hash,
    notification_id: notificationIds?.get(recipient) ?? null,
    workflow_version: workflowVersion, workflow_seen: workflowVersion === null ? null : 0,
  }))).execute();
}

export async function recordWorkflowNotifications(
  tx: Tx, event: { corpus: string; path: string; author: string; version: number; revision: number; action: string; createdAt: number },
  recipients: Iterable<string>,
) {
  const { corpus, path, author, version } = event;
  const audience = [...new Set(recipients)].filter(recipient => recipient !== author);
  if (audience.length > 64) throw Errors.badRequest('Too many workflow notification recipients');
  await append(tx, corpus, path, audience, null, version);
  return audience;
}

export async function indexDiscussionNotifications(
  tx: Tx, corpus: string, path: string, deliveries: readonly { recipient: string; id: number }[]
) {
  const ids = new Map(deliveries.map(row => [row.recipient, row.id]));
  await append(tx, corpus, path, [...ids.keys()], ids, null);
}
