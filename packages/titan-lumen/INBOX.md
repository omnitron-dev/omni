# A private inbox across the corpus

The inbox collects [explicit mentions and replies](NOTIFICATIONS.md) across
all documents available to the signed-in author. It can also show submissions,
approvals, requests for changes, withdrawals and publications. An editor
does not have to be open.

## Enable delivery

Run the application’s [authoring migrations](README.md) in order through
`lumenWorkflowMigration` (007), `lumenInboxMigration` (008),
`lumenStageMigration` (009), `lumenReminderMigration` (010),
`lumenEscalationMigration` (011), `lumenRouteMigration` (012),
`lumenReviewerLoadMigration` (013) and `lumenRebalanceMigration` (014). The inbox
reads all delivery streams even in installations without a staged review policy.
Coordinate the upgrade across writers. Older writers do not populate the
cross-document index. Run the migration in the host migration transaction
before accepting new writes.

Migration 008 indexes existing discussion notifications in creation order
using the document path and local ID to break ties. They retain the original
message and read state. The migration creates no historical workflow notices.
Downgrade refuses to discard workflow deliveries. Each new delivery is part
of the original action transaction. Retrying an acknowledged operation adds
nothing.

For workflow alerts, configure `liveEdit.workflow.resolveRecipients` alongside
the author, reviewer and publisher roles. Look up at most the supplied limit
of eligible collaborators in the host directory. Use both the corpus and
document keys. Keep the directory on the server.

```ts
const workflow = {
  authorRoles: ['editor'],
  reviewerRoles: ['reviewer'],
  publisherRoles: ['publisher'],
  async resolveRecipients({ corpusId, docId, action, author, limit }) {
    return directory.reviewParticipants({ corpusId, docId, action, exclude: author, limit });
  },
} satisfies LiveWorkflowOptions;
```

Here `directory.reviewParticipants` is the host’s directory adapter. Return
`{ userId, roles }` for each candidate, using the same identities as Netron.
Assign non-recycled account IDs. The server excludes the sender and
duplicates, and requires access to the underlying document. Leaving out this
resolver disables additional workflow recipients. When staged review is
configured the assigned reviewer can still receive their own assignment.

## Set deadlines and deliver a reminder

Register `SchedulerModule.forRoot({ enabled: true })` from
`@omnitron-dev/titan-scheduler` in the same Titan application as
`LumenModule`. Configure the host database first. Pass the following policy
as `liveEdit.workflow`, replacing `directory.reviewers` with the application's
current access directory.

```ts
const workflow = {
  authorRoles: ['editor'],
  reviewerRoles: ['reviewer'],
  publisherRoles: ['publisher'],
  stages: [{
    id: 'proof', label: 'Check proof', roles: ['math'],
    reviewers: 3, quorum: 2,
    dueInMs: 48 * 60 * 60_000,
    remindBeforeMs: 4 * 60 * 60_000,
  }],
  reminderIntervalMs: 60_000,
  resolveReviewers: input => directory.reviewers(input),
} satisfies LiveWorkflowOptions;
```

The directory must honor exact `userIds` lookups for each document and
stage. Return only currently authorized users with their current roles.
Return an empty result for a revoked reviewer and throw for an unavailable
directory. Only the latter is retried. On explicit revocation, update the
host directory first and call `live.revokeLiveEdits({ userId, docId })`.
This clears the corresponding pending task even across an in-flight lookup.

- The server sets `dueAt` in Unix milliseconds when the stage becomes
  current. A sibling's vote and a transfer keep that deadline. Each new
  stage or review round starts its own clock. A deadline is advisory and
  does not close voting.
- `dueInMs` accepts integer milliseconds from 1 through 365 days. Omit
  `remindBeforeMs` to skip the personal reminder. Set it to an integer strictly
  between zero and `dueInMs` for one personal reminder at or after
  `dueAt - remindBeforeMs`. The same keys work on template stages.
- At dispatch the server rechecks the document, workflow version,
  assignment, current directory roles and access to the full article.
  Completed voters leave the queue. Quorum, withdrawal or a decision
  cancels pending work for the closed stage. A transfer back to a reviewer
  who was already reminded in this round and stage creates no second
  reminder.
- A reminder is a separate workflow item with `reminder: true`, its own
  cursor and read state. Its `createdAt` is the delivery time. The author
  and version identify the originating action. Only an active assignment
  shows `stageLabel` and `dueAt`. Historical reminders remain in the
  authorized user's history after the stage ends.

## Escalate an overdue stage

Set `escalateAfterMs` on a stage with `dueInMs`. Zero schedules delivery
at the deadline. A positive integer adds up to 365 days of grace. Omit
this field to keep any personal reminder without escalating. The
following example notifies the person who submitted the document when
the review is one hour overdue.

```ts
const policy = {
  ...workflow,
  stages: [{ ...workflow.stages[0]!, escalateAfterMs: 60 * 60_000 }],
  async resolveEscalations({ corpusId, docId, submittedBy }) {
    const actor = await directory.activeAuthor({ corpusId, docId, userId: submittedBy });
    return actor ? [actor] : [];
  },
} satisfies LiveWorkflowOptions;
```

The server requires a resolver for escalation. Implement
`directory.activeAuthor` in the host using current account, document and
`lumen.documents.write` grants. The submitter must still have an author
role. You may also return designated authors or publishers who are
responsible for the stage. Return at most `limit` people (16 including
the submitter). The worker checks role eligibility and full article
visibility for each recipient. The roster comes from the host each time
the worker attempts delivery. Return an empty list to deny delivery.
Throw on a temporary failure so the worker retries. When revoking access,
invalidate the directory grant before calling `live.revokeLiveEdits` so
the next lookup will exclude it. The call invalidates in-flight
escalation lookups across workers sharing the database.

The worker can deliver one escalation to each eligible recipient for a
stage in a submission round. It records the whole audience in one
transaction. Further votes and transfers preserve the delivery and read
state. They never reopen a delivered alert. A new round starts a fresh
schedule. Quorum, withdrawal and a request for changes cancel pending
work. Escalation leaves the decision, voting rights and quorum unchanged.

Look for a workflow item with `escalation: true`. Its own ID and cursor
stay stable while the UI refreshes. While the same stage is active,
`stageLabel`, `dueAt` and `pendingVotes` describe its current state.
For a two-of-three quorum with one approval, `pendingVotes` is one.
After the stage closes the historical entry omits those fields.

## Run the scheduler

Titan registers one non-overlapping interval per live provider and runs
the same due check on startup. The default interval is 60 seconds, with
an allowed range from 1 second through 1 hour. Each run selects up to 32
due personal reminders and 32 escalations. Load or downtime can delay
delivery past the deadline.
Outstanding tasks survive a restart. Multiple instances may run against
the same database. The worker that consumes the pending row appends the
inbox entry in the same transaction, then emits a private refresh. The
database remains authoritative if delivery of that refresh is interrupted.
The two scheduling migrations refuse a downgrade that would discard
pending tasks or delivered entries.

When reminders, escalations or `routeDesigner.scheduling` are enabled, a
missing or stopped scheduler fails provider initialization. Deadline-only
policies need no scheduler. A host that builds
`LiveEditService` directly must pass its running Titan Scheduler as the
fourth constructor argument, await `live.onInit()`, and await
`live.onDestroy()` before closing the scheduler or database.

## Read a page

Call these methods on the authenticated Lumen proxy. The server obtains
the recipient from Netron. It checks `lumen.documents.write`, workflow
participation when enabled, every section of the current document and the
historical revisions involved in the action. It checks them again before
changing read state.

```ts
const page = await lumen.listLiveInbox({ unreadOnly: true, limit: 20 });
for (const item of page.items) {
  if (item.kind === 'workflow') {
    renderDecision(item.docId, item.action, item.version, item.revision);
  } else {
    renderComment(item.docId, item.threadId, item.version, item.body);
  }
}
if (page.next) {
  showOlder(() => lumen.listLiveInbox({ unreadOnly: true, limit: 20, before: page.next }));
}
```

The rendering callbacks are application hooks. Render bodies as plain text.
Open the selected document using `docId`. A discussion version of 1 points
to the root. For a specific reply use `getLiveDiscussion` with
`afterId: item.version - 1` and verify the returned reply ID. Workflow entries
carry the event version and document revision. Fetch authorized event details
through `listLiveWorkflow` when opening one. Notes stay out of the inbox.
The optional `stageLabel` appears for reviewers with a current assignment
and for authorized recipients of an active escalation.
Treat it as a prompt to open the review. Refresh after reassignment or
approval, even if the current user received no new entry.

Read newest first. `limit` defaults to 20 and accepts 1 through 50. The server
budgets distinct document snapshots before loading Markdown. A page can be
short or empty after access checks. Follow the opaque `next` cursor until
absent, without estimating a total from IDs or page sizes. Keep the same
filter while paging. Discard cached pages on a change of identity or access.

## Acknowledge only reviewed deliveries

```ts
const { success } = await lumen.markLiveInboxRead({ id: selected.id });
```

This is idempotent. Missing and inaccessible entries both return
`{ success: false }`. In the document view the same comment still uses its
document-local numeric ID. A read in one view is immediately reflected in
the other because both use the same underlying record.

For **Mark all read**, capture the boundary from the newest visible page
when the user chooses the action. Carry it unchanged through every batch.

```ts
async function markThrough(boundary: string) {
  let before: string | undefined;
  let updated = 0;
  do {
    const result = await lumen.markLiveInboxReadThrough({ boundary, before });
    updated += result.updated;
    before = result.next;
  } while (before);
  return updated;
}
```

The boundary is inclusive and the continuation is exclusive. A transactional
recipient sequence orders commits across documents, independently of clocks.
Later arrivals remain unread. Each batch only touches entries visible to the
caller at the time of that batch. Retry a failed call with the same boundary
and continuation. The count is the number changed in that call, so refresh
after a lost response.

## Connect without polling

Use one authenticated Netron WebSocket per principal. Register a task handler
before calling `subscribeLiveInbox({ subscriptionId })` with a fresh UUID.
Match the task `lumen:live-inbox` and the same subscription ID. After the
acknowledgement read the first page, even after a reconnect.

- `notifications` requests a fresh page. Coalesce bursts and refresh again
  if a notice arrives while the read is pending. Replace the local page
  even when the new unread page is empty. Otherwise the last read on a
  different device will leave a stale badge.
- `denied` ends the session. Clear all private views and discard late reads.
- `closed` or a transport gap requires a new connection and admission.
  Clear stale content while reconnecting.

Each task carries only the subscription ID and type. A viewed document
change can trigger a refresh to remove newly restricted content. Use
`revokeLiveEdits` after revoking an account or document grant, including
for idle connections. Call `unsubscribeLiveInbox({ subscriptionId })` on
teardown. Multiple instances must share the same database, corpus ID and
private Titan Events bridge. Upgrade all instances together. A read from
either view publishes one server-only `inbox-read` message per changed
batch, including the last unread entry. The message contains hashes for
the recipient, documents and individual receipts along with a flag for
discussion deliveries. Message text, database cursors and paths stay off
the bridge. Repeating a read without a state change emits nothing.

The server remembers displayed unread entries per subscription. For these
entries a receipt needs only a fresh session check to invalidate the view.
For previously unseen rows, the server checks a bounded page of up to 50
read entries in the affected documents under the receiving user's current
permissions. Opening an older page always reads the durable state. An
in-flight first page racing an access change is retried once and then
refused on another conflict. Delivery can coalesce. The database remains
authoritative through outages.
