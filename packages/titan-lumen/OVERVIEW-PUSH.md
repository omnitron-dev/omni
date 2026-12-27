# Live review overview

A publisher can keep a [filtered review overview](WORKFLOW.md#compare-reviews-across-the-corpus)
open independently of the documents being edited. The Netron WebSocket
carries a refresh signal. Read the latest authorized snapshot through
`getLiveReviewOverview` after each signal.

## Subscribe on an authenticated socket

Use the same socket for all three RPCs. The account needs
`lumen.documents.write`, a configured publisher role and permission to call
both the subscription and report methods. Lumen checks the signed-in
identity, token expiry, permissions and roles again before delivery.
The host and the authoring service must both permit the entire document.

1. Register the task listener before subscribing. Use the task name
   `lumen:review-overview` (exported as `LIVE_REVIEW_OVERVIEW_TASK` on the
   server). Match the subscription ID and ignore tasks for other views.
2. Subscribe with a fresh ID. Wait for the matching acknowledgement and
   then read the report with that ID, even if no signal has arrived.

```ts
const subscriptionId = crypto.randomUUID();
const subscription = { subscriptionId };
const ack = await socket.invoke('Lumen', 'subscribeLiveReviewOverview', [subscription]);
if (ack.subscriptionId !== subscriptionId) throw Error('Unexpected subscription ID');

const filter = { from: Date.UTC(2026, 0, 1), templateId: 'scientific' };
const report = await socket.invoke('Lumen', 'getLiveReviewOverview', [
  { ...filter, subscriptionId },
]);
```

3. A task contains only `{ subscriptionId, type }`. The table describes how
   to update the view.

| Type | Client response |
| --- | --- |
| `overview` | Read again using the active filter and subscription ID. If a read is in flight, queue one more read. |
| `denied` | Clear the report, invalidate pending results and stop using this subscription. Establish fresh authorization before reopening. |
| `closed` | Discard pending results and show that live delivery is unavailable. After recovery, subscribe again with a fresh ID and reload. |

4. When closing a view, remove its listener and release the subscription.
   Repeating the call returns `{ success: true }`. The server also releases
   subscriptions on disconnect, expiry or service shutdown.

```ts
await socket.invoke('Lumen', 'unsubscribeLiveReviewOverview', [subscription]);
```

Each filtered view needs its own ID. A successful read with that ID replaces
the watched snapshot and schedules a single refresh after its nearest
included deadline. At the exact deadline a vote is still on time.
The next read schedules the next deadline. A one-off read without an
ID leaves every subscription unchanged. The built-in Prism export uses
the active view ID so the downloaded data and dashboard refresh together.

For a comparison or [document list](REVIEW-DETAILS.md), send the complete
filter with every subscribed read. Both periods and their chart intervals
come from the same snapshot. The next successful read replaces that view's
filter and deadline. After an invalidation, keep the selected period, bucket
and metric and drop `details.after`. If a continuation returns 409, request
the first page again. A failed read leaves the previous watch in place.

## Delivery and limits

The server processes committed changes on the existing corpus edit
channel. Instances sharing a database must also use the same
[edit bus](README.md), including across processes. A bus outage closes
existing subscriptions and prevents new ones until delivery recovers.
On reconnect the client must authenticate and repeat the subscribe/read
sequence. The signal stream has no replay cursor.

The server compares the current text revision and workflow version with
the view. An autosave that preserves visibility and workflow version
requires a permission check but no report refresh. Repeated notifications
for the same state coalesce. A document
that becomes hidden invalidates its former contribution once. Further edits
to that hidden document stay silent. After revoking a user's grant in the
authentication adapter, the host should call
`live.revokeLiveEdits({ userId, docId })` for a particular document or
`live.revokeLiveEdits({ userId })` for the whole account, including while
the report is idle.

Use one read at a time per subscription. A read racing a change can
retry once on the server. On a conflict, refresh after the in-flight read
finishes. A peer can hold four views, with up to 128 views per service
instance. Each view tracks at most 10,000 visible documents. Use a
one-off read for a larger corpus.
