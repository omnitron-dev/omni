# @omnitron-dev/titan-lumen

Lumen document services for Titan applications. The module exposes authorized reads, search, theorem graphs and optional durable authoring through the application's existing Netron peer.

## Capabilities

- Document reads and search projected for the admitted caller.
- Symbol contracts and theorem graphs.
- Explicitly authorized playground execution.
- Revision-checked editing backed by the application's database.
- Paginated history, attributed revisions and conflict-checked restoration.
- Threaded discussions tied to exact source passages.
- [Suggestions and review decisions](https://github.com/omnitron-dev/omni/blob/main/packages/titan-lumen/REVIEWS.md) with version checks and attribution.
- [Mentions and private reply notifications](https://github.com/omnitron-dev/omni/blob/main/packages/titan-lumen/NOTIFICATIONS.md) with read state per author and document.
- [Editorial roles and publication](https://github.com/omnitron-dev/omni/blob/main/packages/titan-lumen/WORKFLOW.md) with independent review of the exact saved revision.
- [One inbox for the corpus](https://github.com/omnitron-dev/omni/blob/main/packages/titan-lumen/INBOX.md) with personal delivery and read receipts across documents.
- Authenticated WebSocket notifications with cursor recovery after reconnect.

## Quick start

```sh
pnpm add @omnitron-dev/titan-lumen
```

```ts
import { LumenModule } from '@omnitron-dev/titan-lumen';

export const documents = LumenModule.forRoot({
  docsDir: '/absolute/docs',
  enablePlayground: false,
});
```

Add the module to an existing Titan application. Resolve `LumenService` and expose it with `peer.exposeService(app.resolve(LumenService))` on that application's Netron peer. The host owns its listeners and authentication provider. `LumenServiceContract` describes the published `Lumen` service; no separate controller or request-supplied session is needed.

An empty corpus returns empty results. A missing configured corpus is an error. Direct in-process reads outside an admitted invocation are anonymous.

## Authorization and editing

Netron supplies the verified invocation identity. Editing and revision history require `lumen.documents.write`. `executePlayground` independently requires `lumen.playground.execute`. Caller-supplied roles or extra arguments cannot grant those permissions.

Without `liveEdit`, the service reads files and refuses edits. Durable authoring uses `liveEdit: { corpusId, connectionName }`, the existing `TitanDatabaseModule`, and PostgreSQL or file-backed SQLite. Register these migrations in order through the application's migration workflow.

1. `lumenAuthoringMigration` creates documents and immutable snapshots.
2. `lumenCollaborationMigration` records exact edits and operation receipts.
3. `lumenRevisionHistoryMigration` adds the nullable restoration source to receipts.
4. `lumenDiscussionMigration` adds a document anchor index, threads and action receipts.
5. `lumenSuggestionMigration` stores proposals, their current ranges and idempotent review decisions.
6. `lumenNotificationMigration` stores explicit mentions and the private inbox for each participant.
7. `lumenWorkflowMigration` records decisions and indexes the currently published revisions.
8. `lumenInboxMigration` indexes existing notifications and stores personal workflow deliveries.
9. `lumenStageMigration` records the ordered reviewers and their decisions for each submission.
10. `lumenReminderMigration` stores pending reminders and their delivery receipts.
11. `lumenEscalationMigration` tracks overdue stages and delivery to the responsible people.
12. `lumenRouteMigration` stores reusable review templates in the corpus.
13. [`lumenReviewerLoadMigration`](REVIEWERS.md#install-the-workload-projection) rebuilds current and future assignments from existing reviews.
14. [`lumenRebalanceMigration`](REBALANCING.md) indexes open reviews for optional scheduled reassignment.

On an existing database append missing migrations before enabling the new
methods. The third migration preserves previous receipt hashes and snapshots.
Its down migration refuses to discard the source of a committed restoration.
The fourth migration preserves all revisions. Its down migration refuses to
drop existing discussions.

Pause workflow writes during the upgrade. Apply all fourteen migrations
and upgrade all writers together before resuming. Older servers cannot
maintain reviewer load, enforce approval or index
deliveries in the shared inbox. A host that supports mentions provides an
authorized directory with `liveEdit.resolveMentionTargets`. Ordinary replies
notify participants even when the directory is disabled.
An unavailable store or missing schema is an error.

`getEditableDocument` returns the original source, revision and hash to authorized participants with access to the whole document. Pass that source to Prism's `ResearchEditor.initialSource`. Save changes using `baseRevision` and `baseHash`. Treat `workflowBlocked` as a reason to refresh capabilities and preserve the local draft. Use projected Markdown for reading and export only.

### Editorial workflow

Set [`liveEdit.workflow`](WORKFLOW.md) to assign authors, independent
reviewers and publishers. This changes the corpus read model. Reader
methods, search and the theorem graph show published revisions only.
Existing drafts and files require an explicit first publication. By default
readers must sign in. Enabling `publicRead` also allows anonymous reads
subject to the document's access rules.

The editor calls `getLiveWorkflow({ docId })` for the signed-in user's
capabilities. A null response means the host uses ordinary collaborative
editing. A failed request must never be interpreted as permission to edit.
Configure [workflow recipients](INBOX.md#enable-delivery) to notify the right
participants on submission, withdrawal, review and publication.

Use `liveEdit.workflow.stages` for one review route or `templates` for a
choice of routes. Provide the server-side `resolveReviewers` directory.
Authors choose eligible reviewers with `listLiveReviewers`. Each stage
can open to several people at once and advance on a quorum. Without
either setting, the existing independent review flow remains.

A named template can [select a path from the saved article](WORKFLOW.md#choose-a-review-path-from-the-saved-revision).
An author can [request a team by workload](REVIEWERS.md) and adjust it
before submitting. A host can enable [automatic reassignment](REBALANCING.md)
for pending seats through Titan Scheduler and a dedicated author account.
Use [review analytics](WORKFLOW.md#measure-review-time)
to see which stages took longest and how long publication took after approval.
Publishers can [compare the full review queue](WORKFLOW.md#compare-reviews-across-the-corpus)
across accessible documents. [Subscribe through Netron](OVERVIEW-PUSH.md)
to update a view on changes and deadlines without polling.

`getLiveReviewOverview({ from, until, templateId })` selects submissions
in the interval `[from, until)` measured in Unix milliseconds. A decision
or publication after the interval still counts for the selected round.
Omit `templateId` for all routes, pass `null` for fixed and independent
reviews, or choose an ID from `templates`. The list includes retired routes
that appear in readable review history. Check `moreTemplates` for truncation.
The report echoes the applied `filter`. `documents` counts the readable corpus
and `reviewedDocuments` counts distinct documents in the selection.

Add [a comparison and time series](WORKFLOW.md#compare-periods-and-chart-submissions)
to the same request. Set `compare` to a second period on the same route.
Pass `boundaries` for the main chart or `compare.boundaries` for the other
chart. Each list can contain up to 367 local calendar instants. The report
can include [a page of matching documents](REVIEW-DETAILS.md) for either
period or an individual chart interval. All results share one snapshot.

See [the workflow guide](WORKFLOW.md) for reassignment, eligibility checks
at publication and migration of existing submissions. Set `dueInMs` for a
deadline. To schedule [personal reminders](INBOX.md#set-deadlines-and-deliver-a-reminder),
register Titan Scheduler and set `remindBeforeMs` on the stage.

With named templates, `routeDesigner` lets designated authors
[save a route](WORKFLOW.md#save-a-reusable-route) in Prism. Enable
`allowDelegation` to let a reviewer [transfer their own pending
vote](WORKFLOW.md#delegate-your-own-review). To [escalate an overdue
stage](INBOX.md#escalate-an-overdue-stage), provide `resolveEscalations`,
register Titan Scheduler and set `escalateAfterMs` on the stage. A value
of zero makes the alert eligible at the deadline.

Use [the personal inbox](INBOX.md) on each device. Netron signals a change
after a read receipt commits, including when the last unread item is cleared.
Clients refresh the authenticated view on a signal and after subscription
acknowledgement. No background polling is needed.

## Discuss a passage

Select text on a **saved** source revision. A visual editor must map its
selection back to the original Markdown. Send the exact text and half-open
UTF-16 offsets, including original line endings. Pick a nonblank quote of at
most 4,096 UTF-16 units, with neither endpoint inside a surrogate pair or CRLF.

```ts
const doc = await lumen.getEditableDocument(docId);
if (!doc) throw Error('Missing source');
const request = {
  action: 'create' as const, docId, operationId: crypto.randomUUID(),
  baseRevision: doc.revision, baseHash: doc.hash,
  from, to, quote: doc.content.slice(from, to),
  body: 'Which assumption does this step use?',
};
const posted = await lumen.writeLiveDiscussion(request);
if (posted.success) {
  const detail = await lumen.getLiveDiscussion({ docId, id: posted.id });
  const page = await lumen.listLiveDiscussions({ docId, status: 'open', limit: 20 });
}
```

Each write uses a fresh `operationId` following the same syntax as a range
edit. Keep the full request until acknowledgement. Replaying the identical
request as that author returns its original `{ success: true, id, version }`
even after restart. A stale version, mismatched quote, reused ID with changed
fields or incompatible action returns `{ success: false, conflict: true }`.
Refresh the thread and review it before submitting a new action.

| Action | Fields in addition to `action`, `docId`, `operationId` |
| --- | --- |
| `create` | `baseRevision`, `baseHash`, `from`, `to`, `quote`, `body` |
| `reply` | `id`, `version`, `body` on an open thread |
| `resolve` or `reopen` | `id`, `version` of the thread |
| `reattach` | `id`, `version`, `baseRevision`, `baseHash`, `from`, `to`, `quote` for a detached thread |

- Render `body` as plain text, up to 4,000 UTF-16 units. Netron supplies
  `author` from the authenticated user ID. Times are Unix milliseconds.
  Every collaborator needs `lumen.documents.write` and access to the full
  current document. Each returned message and quote also requires access
  to its historical source. If that old context is hidden, the request
  fails with 404 and no page data. Keep the current authorized draft.
- List threads newest first, optionally filtered by `status` (`open` or
  `resolved`). Continue with the last thread's `beforeId`. Get replies
  oldest first using the last reply ID as `afterId`. Both cursors exclude
  the boundary. Check `more` after each page. The default limit is 20,
  the maximum is 50 and historical authorization can shorten a page.
- Match `headRevision` and `headHash` against your saved source before
  highlighting. Inserting at the start shifts a passage. Inserting at its
  end leaves it unchanged. A splice inside the quote, an overlapping change,
  a restore, a non-range save or a missing projection detaches the thread.
  `detached: true` preserves the quote and its last manual `anchorRevision`
  with null offsets. Only a reviewed reattachment creates a new anchor.
  Attached offsets always refer to `headRevision`.
- The first discussion on a file records its unchanged source as revision
  zero. Discussion actions increment the thread version independently of
  the document's edit history. Moving a quote during a save preserves the
  thread version. Both updates share the document transaction.

## Review and restore a revision

Use the authenticated `Lumen` proxy. Keep the head you reviewed when opening
the history. If someone edits the document during review, a restore against
that head reports a conflict.

```ts
const page = await lumen.listLiveRevisions({ docId, limit: 10 });
const selected = await lumen.getLiveRevision({ docId, revision: selectedRevision });
if (!selected || selected.revision >= page.headRevision) throw Error('Select an earlier revision');

// After the user has reviewed the selected text and confirmed the restore
const request = {
  docId, revision: selected.revision, hash: selected.hash,
  baseRevision: page.headRevision, baseHash: page.headHash,
  operationId: crypto.randomUUID(),
};
const result = await lumen.restoreLiveRevision(request);
```

- `listLiveRevisions` returns `headRevision`, `headHash`, `revisions` and `more`.
  Entries include `revision`, SHA-256 `hash`, UTF-8 `byteLength`, `updatedAt`
  in milliseconds since the Unix epoch, the server-verified `author` ID and
  `restoredFrom` when applicable. Revision zero has no author. A disk source
  with no saved history uses `updatedAt: 0` for unknown time.
- Pages run newest first. While `more` is true pass the last revision number
  as the exclusive `beforeRevision`. The default page holds 20 entries and
  the maximum is 50. Authorization examines at most 8 MiB of historical
  text per page, so a short page can have a successor.
- `getLiveRevision` adds `content` and `docId` or returns `null` for a missing
  version. Each call checks access to the entire current and requested
  sources. A page containing a restricted section fails with 403 before
  revealing any metadata.
- `restoreLiveRevision` verifies both revision/hash pairs and appends a new
  revision. The server retrieves the exact text from storage, subject to the
  document size limit. Collaborators receive one full-range replacement.
  On a lost response, resend the exact request with the same operation ID.
  On `conflict: true`, refresh and review the new head before another attempt.

## Collaborative editing

Use the authorized `LumenServiceContract` proxy directly with Prism's
`ResearchCollaboration`. The following example illustrates one edit and the
corresponding cursor read. Keep the request until the server confirms it.

```ts
import type { LumenServiceContract, LiveRangeEdit } from '@omnitron-dev/titan-lumen';

async function appendNote(lumen: LumenServiceContract, path: string) {
  const doc = await lumen.getEditableDocument(path);
  if (!doc) throw new Error('Missing document');
  const request: LiveRangeEdit = {
    docId: doc.docId, mode: 'range', operationId: crypto.randomUUID(),
    baseRevision: doc.revision, baseHash: doc.hash,
    from: doc.content.length, to: doc.content.length, patch: '\n\nA note.',
  };
  const result = await lumen.saveLiveEdit(request);
  if (!result.success && !result.conflict) throw new Error(result.error);
  const page = await lumen.readLiveEdits({
    docId: doc.docId, afterRevision: doc.revision, afterHash: doc.hash,
  });
  return { request, result, page };
}
```

- `from` and `to` denote a half-open UTF-16 range in the exact base text.
  Neither boundary may split a surrogate pair or CRLF in the original or
  resulting text. Deleting only the X in `a\rX\nb` would join two line breaks
  into a CRLF across the splice. Replace `X\n` with `\r\n` to keep both lines.
- Read `doc.limits?.maxPatchBytes` and `doc.limits?.maxDocumentBytes` to check
  UTF-8 byte lengths before sending. By default the server allows 256 KiB per
  insertion and 2 MiB for each document version. It checks the limits again on
  every save. A rejected edit records no revision and emits no change.
- Give every operation a unique ID per document and verified author. Use
  1–128 ASCII characters starting with a letter or digit, followed by letters,
  digits, periods, underscores, colons or hyphens. After a lost reply, retry
  the exact request. A committed request returns its original revision even
  after restart. Reusing its ID for other content fails. Each accepted range
  records one revision, including an explicit replacement by identical text.
- Apply returned changes in order. Each change uses the preceding revision's
  coordinates. Its `operationId` is visible only to its author. Other editors
  receive `null`. Advance the cursor using the last applied revision and hash.
  While `more` is true, request another page. The default is 32 changes, with
  a maximum of 100 and an 8 MiB budget for the resulting snapshots per page.
- A stale write returns `conflict: true`. Reconcile local changes with the
  intervening ranges before writing again. A changed seed, a different base
  hash or a non-range revision requires a fresh snapshot (`reset: true`).
  Preserve unsaved work for explicit conflict resolution. Never infer offsets
  from matching text.
- Access is checked on each request, including empty cursor reads and replays.
  On an authorization refusal, discard private content and stop sending edits.
  Persisted revisions and range receipts are the recovery source across processes.

### Live updates without polling

Expose `LumenService` on the application's authenticated Netron WebSocket.
`LumenModule` injects the existing `NetronToken`. A host constructing its own
service supplies that same Netron instance as the fourth argument to
`new LumenService(options, accessFilter, live, netron)` and calls
`service.onDestroy()` on shutdown. HTTP still supports snapshots, cursor reads
and saves. Subscription and selection methods require WebSocket and
`lumen.documents.write`.

In the browser, share one Prism transport across the documents of one signed-in
principal. The host owns the socket and the login callback. The callback must
authenticate the open connection and reject an invalid session with 401 or 403.

```ts
import { WebSocketClient } from '@omnitron-dev/netron-browser/client/websocket';
import {
  createNetronResearchTransport, ResearchCollaboration,
} from '@omnitron-dev/prism/components/research-editor';

function openEditor(url: string, docId: string, authorize: (peer: WebSocketClient) => Promise<void>) {
  const socket = new WebSocketClient({ url, enableServiceDiscovery: true, reconnect: true });
  const transport = createNetronResearchTransport(socket, { authorize });
  const session = new ResearchCollaboration({ docId, transport });
  const detach = session.connect();
  return { socket, transport, session, detach };
}
```

The headless session reads a snapshot on admission and synchronizes after
each wake-up. Call `session.synchronize()` to submit local edits. Call
`detach()` to release a view, then disconnect the socket when its last user
leaves. `CollaborativeResearchEditor` manages its own view attachment.

For a custom client, follow the same order on every connection.

1. Listen for the `task` event on `WebSocketClient`. Match task name
   `lumen:live-edit` and the fresh `subscriptionId` assigned by your client.
   Use a UUID. The server scopes each ID to the calling peer and principal.
2. Authenticate, then invoke `Lumen.subscribeLiveEdits({ docId, subscriptionId })`.
   After the server returns `{ subscriptionId }`, fetch the first snapshot or
   resume from the last verified cursor. This read covers commits made before
   the subscription was acknowledged.
3. Wake-up and termination tasks carry only `{ subscriptionId, type }`. On `changed`,
   drain `readLiveEdits` until `more` is false. A wake-up during a read requires
   another pass. Multiple commits may share one wake-up. On `discussions`,
   reload the open discussion page and selected thread. Also refresh them
   after document changes and reconnect. On `suggestions`, refresh the
   current proposal page. On `notifications`, refresh the signed-in author's
   document inbox. On `workflow`, refresh the decision state even when the
   document hash has not changed. Refresh these views on reconnect.
   [The corpus inbox](INBOX.md) uses a separate `lumen:live-inbox` task.
   The notice carries no message,
   author, thread ID or quote. On `denied`, revoke
   the session and discard all private state. On `closed` or disconnect,
   establish a fresh subscription before resuming.
4. Invoke `Lumen.unsubscribeLiveEdits({ subscriptionId })` to release the
   subscription. Repeating the call returns `{ success: true }`. Disconnect
   releases all subscriptions on the peer. The service permits 16 per peer
   and 1,024 in total. Edit wake-ups and selection snapshots each have one
   outstanding delivery per subscription. Further updates coalesce.

### Show other editors' selections

Send positions on the same authenticated socket as the subscription. Use the
UTF-16 offsets in the last committed Markdown, including its original line
endings. Preserve direction by keeping the fixed endpoint in `anchor` and the
moving endpoint in `head`. Equal endpoints mark a caret. Neither endpoint
can fall between a surrogate pair or between CR and LF.

```ts
const selection = { revision: document.revision, hash: document.hash, anchor, head };
const result = await socket.invoke('Lumen', 'updateLiveSelection', [{ subscriptionId, selection }]);
// On blur or while the local text has uncommitted changes
await socket.invoke('Lumen', 'updateLiveSelection', [{ subscriptionId, selection: null }]);
```

The server derives the document and principal from the subscription. A
successful call returns `{ success: true }`. On `{ success: false, conflict: true }`,
synchronize and send a position only if it can be mapped to the resulting
source. Invalid offsets or extra fields are rejected. A failed authorization
ends sharing. No heartbeat is required.

Listen for the same `lumen:live-edit` task with `type: 'presence'`. Replace the
view for its `subscriptionId` with the complete `peers` array. Each entry
contains `{ id, revision, hash, anchor, head }`. Ignore positions for a different
revision or hash. An empty array clears the view. Each ID is random and
stable for one subscription. Other tabs of the same account are excluded.
Clear remote decorations on disconnect, access loss and revision changes.
Send a fresh selection after reconnecting or synchronizing.

By default selections stay in the memory of the current service instance,
even when you configure an event bus for edits. Movement never writes a
revision or a database row. Blur, unsubscribe, disconnect, expiry, revocation
and commit clear the selection.

### Share cursors across Netron instances

Use the same authoring database and corpus ID on each instance. In one
process inject a shared Titan Events `EventBusService` as `bus`. Enable
sharing on every server that accepts editor connections. The browser uses
the same subscription and selection calls.

```ts
const liveEdit = { corpusId: 'research', bus, shareSelections: true };
const live = new LiveEditService(liveEdit, databaseManager);
const service = new LumenService({ liveEdit }, undefined, live, netron);
```

With Titan dependency injection, pass the same `liveEdit` options to
`LumenModule.forRoot` or `forRootAsync`. Enabling sharing requires a bus.
For separate processes connect both private channels to the application's
server transport. Their suffix is the lowercase SHA-256 of the UTF-8 corpus ID.

| Channel | Data |
| --- | --- |
| `lumen.live-edit.<digest>` | Commit notifications and revocations |
| `lumen.presence.<digest>` | Join requests and transient owner snapshots |

Give only trusted Lumen servers permission to publish and consume these
channels. Keep presence out of durable transports, client subscriptions and
logs. Snapshots carry hashed document and author identifiers, random cursor IDs,
revision hashes and UTF-16 offsets. Peers receive only other users' positions
after the receiving server checks membership and document access.

Each owner publishes its complete selection set after rechecking access.
Newly admitted viewers request the current set once. Higher sequence numbers
replace earlier snapshots from that owner. Duplicate and reordered snapshots
cannot restore a cleared cursor. Idle selections renew every 10 seconds while
authorized, without client heartbeats or polling. If the owner crashes or its
withdrawal is lost, positions expire 30 seconds after issue. Keep server clocks
synchronized. Frames more than two seconds in the future are rejected.
Call `service.onDestroy()` on shutdown to withdraw immediately.

### Connect separate processes through Titan Redis

Create one adapter for each corpus on each host before exposing Lumen.
Pass the application's existing `RedisService` and a local `EventBusService`.
Use the same Redis deployment and corpus ID on each host. Obtain the exact
channel names for the server ACL from `liveEditChannels(corpusId)`.

```ts
import { createRedisLiveEditBus, LumenModule } from '@omnitron-dev/titan-lumen';

const corpusId = 'research';
const bus = await createRedisLiveEditBus({
  corpusId, redis, events, namespace: 'editor-redis',
});
const lumen = LumenModule.forRoot({
  liveEdit: { corpusId, bus, shareSelections: true },
});
```

Omit `namespace` for the default Titan Redis client. The adapter publishes
through the configured command connection. It owns one subscriber that
forwards only the two private channels to Titan Events. Avoid enabling a
second bridge on these channels. On shutdown, stop the Lumen service
before calling `await bus.close()`. This releases the subscriber and
leaves the application's Redis client and event bus available.

If the subscription breaks, the server closes active views and refuses
new subscriptions. A revocation could have occurred during the gap.
After Redis reconnects, `bus.available` becomes true only when Redis has
acknowledged both subscriptions. Prism's `session.refresh()` then opens a
fresh view and catches up from the verified revision. Custom clients should
repeat the admission and cursor read above. Documents remain in Titan
Database throughout.

### Access changes and multiple writers

After updating the authoritative session or document policy, invalidate the
Netron cache and notify open editors. The application calls both operations
server-side. Omit `docId` to end all live views for that user.

```ts
netron.revokeUserSessions(userId);
await live.revokeLiveEdits({ userId, docId });
```

The hook reaches idle editors immediately. Without it, arbitrary changes in
an external permission store become visible on the next authorization check.
Token expiry ends a subscription even without edits. Each delivery rechecks
the authenticated peer, permission, method ACL and whole-document access.
Switching principals requires fresh sessions.

Configure `liveEdit.bus` with a shared Titan Events `EventBusService` when
multiple service instances use the same corpus and database. For separate
processes the host must bridge the same bus channel. The bridge carries
invalidation signals with hashed identifiers, never source, patch or author
text. The legacy `live-edit` event contains the patch and stays process-local.
Without a bridge, immediate delivery is local to the writer. If a notification
is lost, the next wake-up, reconnect or explicit synchronization catches up
through the durable cursor.

### Check the whole editing path

Set `PRISM_CHROMIUM_PATH` to a local Chrome or Chromium executable to include
browser tests. Set `LUMEN_REDIS_SOCKET` to the absolute path of a running
private Redis Unix socket to exercise two independent Redis clients and
event buses. The suite never starts Redis. From the workspace root run both
suites with the desired variables exported.

```sh
pnpm --dir packages/prism exec vitest run --maxWorkers 1 src/components/research-editor/
pnpm --dir packages/titan-lumen exec vitest run --maxWorkers 1 tests/live-push.spec.ts tests/selection-bridge.spec.ts
```

The second suite opens two TipTap tabs on loopback, authenticates each
author over Netron, and checks the revision history through a separate
SQLite connection. It closes a socket, saves an edit offline, and closes
the tab. After the other author edits the document, a new tab reopens
the offline slot and merges it exactly once. The test also verifies local
undo and revocation with the other author still reading.

## Documentation

[Public API](src/index.ts) · [Package exports](package.json) · [Lumen](../lumen/README.md) · [Prism authoring](../prism/README.md#research-documents-and-authoring)

## License

[MIT](../../LICENSE).
