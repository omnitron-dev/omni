# @omnitron-dev/titan-lumen

Lumen document services for Titan applications. The module exposes authorized reads, search, theorem graphs and optional durable authoring through the application's existing Netron peer.

## Capabilities

- Document reads and search projected for the admitted caller.
- Symbol contracts and theorem graphs.
- Explicitly authorized playground execution.
- Revision-checked editing backed by the application's database.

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
- Access is checked on each request, including unchanged polls and replays.
  On an authorization refusal, discard private content and stop sending edits.
  The process-local `live-edit` event can prompt a cursor read. Persisted
  revisions and range receipts are the recovery source across processes.

## Documentation

[Public API](src/index.ts) · [Package exports](package.json) · [Lumen](../lumen/README.md) · [Prism authoring](../prism/README.md#research-documents-and-authoring)

## License

[MIT](../../LICENSE).
