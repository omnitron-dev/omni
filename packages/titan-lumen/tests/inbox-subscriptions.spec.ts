import { describe, expect, it, vi } from 'vitest';
import type { Netron, RemotePeer } from '@omnitron-dev/titan/netron';
import type { LiveEditService, LiveInboxItem } from '../src/index.js';
import { InboxSubscriptions, LIVE_INBOX_TASK } from '../src/live/inbox-subscriptions.js';
import { itemReceipt } from '../src/live/inbox-receipts.js';
import { hash } from './authoring-fixture.js';

const principal = { userId: 'one', roles: ['review'], permissions: ['lumen.documents.write'] };
const id = crypto.randomUUID();
const assigned: LiveInboxItem = {
  docId: 'manuscript.md', kind: 'workflow', revision: 1, version: 2, action: 'reassign', stageLabel: 'Science',
  id: crypto.randomUUID(), read: false, author: 'coordinator', createdAt: 1,
};
const origin = crypto.randomUUID();
const document = hash(assigned.docId);
const author = hash(principal.userId);

async function inbox() {
  const send = vi.fn(async () => undefined);
  const peer = { id: 'tab', getAuthContext: () => principal, runTask: send } as unknown as RemotePeer;
  const revalidateContext = vi.fn(async () => principal);
  const service = { canReadWorkflow: () => true, canReceiveInboxRead: vi.fn(async () => true) };
  const center = new InboxSubscriptions({
    peers: new Map([[peer.id, peer]]), authenticationManager: { revalidateContext },
  } as unknown as Netron, service as unknown as LiveEditService);
  await center.subscribe(peer, principal.userId, id);
  return { center, peer, send, service, observe: () => center.observe(peer.id, principal.userId) };
}

describe('Private inbox invalidation fences', () => {
  it('refreshes a displayed assignment once without broadcasting subsequent workflow activity', async () => {
    const { center, observe, send } = await inbox();
    const during = observe();
    center.signal({ type: 'workflow', origin, document });
    expect(during([assigned])).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(observe()([assigned])).toBe(true);
    center.signal({ type: 'workflow', origin, document });
    center.signal({ type: 'workflow', origin, document });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(LIVE_INBOX_TASK, { subscriptionId: id, type: 'notifications' }));
    expect(send).toHaveBeenCalledOnce();
    center.close();
  });

  it('does not arm a stale first page across access changes, reads or revocation', async () => {
    const { center, observe, send } = await inbox();
    const before = observe();
    center.signal({ type: 'changed', origin, document });
    expect(before([assigned])).toBe(false);
    const listing = observe();
    center.signal({ type: 'inbox-read', origin, author, items: [itemReceipt(assigned)] });
    expect(listing([assigned])).toBe(false);
    const stale = observe();
    center.signal({ type: 'denied', origin, author });
    expect(() => stale([assigned])).toThrow();
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(LIVE_INBOX_TASK, { subscriptionId: id, type: 'denied' }));
    expect(send).toHaveBeenCalledOnce();
  });

  it('discards a late private projection after an explicit unsubscribe', async () => {
    const { center, service, send, peer } = await inbox();
    const read = Promise.withResolvers<boolean>();
    service.canReceiveInboxRead.mockReturnValueOnce(read.promise);
    center.signal({ type: 'inbox-read', origin, author, items: [itemReceipt(assigned)] });
    await vi.waitFor(() => expect(service.canReceiveInboxRead).toHaveBeenCalledOnce());
    center.unsubscribe(peer, principal.userId, id);
    read.resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(send).not.toHaveBeenCalled();
  });
});
