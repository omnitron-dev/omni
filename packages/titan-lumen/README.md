# @omnitron-dev/titan-lumen

Lumen document services for Titan applications. The module exposes authorized reads, search, theorem graphs and optional durable authoring through the application's existing Netron peer.

## Capabilities

- Document reads and search projected for the admitted caller.
- Symbol contracts and theorem graphs.
- Explicitly authorized playground execution.
- Revision-checked editing backed by the application's database.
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

Netron supplies the verified invocation identity. `getEditableDocument`, `readLiveEdits` and `saveLiveEdit` require `lumen.documents.write`. `executePlayground` independently requires `lumen.playground.execute`. Caller-supplied roles or extra arguments cannot grant those permissions.

Without `liveEdit`, the service reads files and refuses edits. Durable authoring uses `liveEdit: { corpusId, connectionName }`, the existing `TitanDatabaseModule`, and PostgreSQL or file-backed SQLite. Apply `lumenAuthoringMigration` followed by `lumenCollaborationMigration` through the application's migration workflow before enabling collaborative editing. For an existing installation add the second migration to the migration list. It preserves existing documents and revisions. An unavailable store or missing schema is an error.

`getEditableDocument` returns the original source, revision and hash only when the caller can edit the whole document. Pass that source to Prism's `ResearchEditor.initialSource`, then save snapshot `getSource()` with `baseRevision` and `baseHash`. `saveLiveEdit` reports a conflict when those no longer match. Projected Markdown is for reading or export, not overwriting the original.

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
   another pass. Multiple commits may share one wake-up. On `denied`, revoke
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

The server keeps selections in memory for one service instance. Route
collaborators on the same document to the same instance to share cursors.
Movement produces no history entry, database write or Titan Events message.
The server removes selections on blur, unsubscribe, disconnect, expiry,
revocation and commit. Idle readers keep their position while admitted.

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
browser tests. From the workspace root run both suites with that environment
variable exported.

```sh
pnpm --dir packages/prism exec vitest run --maxWorkers 1 src/components/research-editor/
pnpm --dir packages/titan-lumen exec vitest run --maxWorkers 1 tests/live-push.spec.ts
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
