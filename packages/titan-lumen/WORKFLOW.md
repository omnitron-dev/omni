# Review and publish a saved revision

Enable editorial workflow when readers should see a stable copy while authors
continue editing. The first publication requires an explicit submission,
independent approval and a publication decision. All three refer to exactly
the same saved Markdown, revision and SHA-256 hash.

## Enable the workflow

Run the [authoring migrations](README.md#authorization-and-editing) in order.
Append `lumenWorkflowMigration` (`lumen_007_workflow`) after 006 and
`lumenInboxMigration` (`lumen_008_inbox`) after 007. PostgreSQL and file-backed
SQLite use the same contract. Existing files and database revisions begin
as drafts. No content is implicitly published. Migration 007 refuses to
discard a nonempty decision log on downgrade.

```ts
import { LumenModule } from '@omnitron-dev/titan-lumen';

const documents = LumenModule.forRoot({
  docsDir: './papers',
  corpusLimits: { maxEntries: 2_000, maxBytes: 32 * 1024 * 1024 },
  liveEdit: {
    corpusId: 'papers',
    workflow: {
      authorRoles: ['author'],
      reviewerRoles: ['reviewer'],
      publisherRoles: ['publisher'],
      publicRead: false,
    },
  },
});
```

Use the same policy, limits, database and corpus ID on every instance.
Coordinate the change across all readers and writers. A server that omits
`workflow` continues to use the original live corpus behavior, including
immediate visibility of eligible drafts. Do not mix those configurations
for the same corpus. Each role list contains one or more authenticated
role names. A participant can hold several roles. Use stable, non-recycled
Netron user IDs. Keep server-only store methods and the filesystem private.

Draft RPCs require `lumen.documents.write`, at least one configured role
and access to every section of the document. Membership is determined by
the role names in the authenticated context. The host's document grants
still govern the Markdown. For example, a reviewer of an internal paper
might need both `reviewer` and `staff`.

## Decide on a revision

```mermaid
stateDiagram-v2
    [*] --> draft
    draft --> submitted: submit
    submitted --> draft: withdraw
    submitted --> changesRequested: requestChanges
    changesRequested --> draft: save
    changesRequested --> submitted: submit
    submitted --> approved: approve
    approved --> draft: withdraw
    approved --> published: publish
    published --> draft: save a new revision
```

| Participant | Available actions |
| --- | --- |
| Author | Edit and restore, discuss, suggest, decide on suggestions, submit and withdraw |
| Reviewer | Discuss and suggest, approve or request changes on an independent submission |
| Publisher | Read the draft and decision history, publish an approved revision |

A submitted or approved text is frozen. This applies to first claims,
legacy saves, range edits, restoration and suggestion decisions.
Authors and reviewers may still discuss the text and propose changes.
An author can withdraw either frozen state to resume editing. A request
for changes reopens the text and requires a review note. Publication
allows a new draft without replacing the copy readers already have.

The submitter cannot approve or request changes on the same submission.
The same restriction applies to anyone who edited the text or contributed
an accepted proposal since the last publication. If an explicit restore
brings back an earlier snapshot, the server also checks the contributors
credited with that exact content, including earlier restores of identical
bytes and the authors of accepted proposals that produced those bytes.
Revision zero represents the original file and has no recorded text author.
Earlier work on unrelated versions does not permanently exclude a reviewer.
For a separate publisher, assign the publisher role to a different account.

```ts
// lumen is the authenticated Netron client for this participant.
const state = await lumen.getLiveWorkflow({ docId });
if (!state?.capabilities.submit) throw Error('Submission is unavailable');

const request = {
  docId, action: 'submit' as const, operationId: crypto.randomUUID(),
  version: state.version,
  baseRevision: state.headRevision, baseHash: state.headHash,
};
const result = await lumen.writeLiveWorkflow(request);
if (!result.success) {
  const current = await lumen.getLiveWorkflow({ docId });
  // Present the new state and ask for a fresh decision.
}
```

Use `getLiveWorkflow` for each participant and before each new action. A
null response means the feature is disabled. Read the saved revision before
reviewing it. Compare its revision and hash with `headRevision` and
`headHash`. Only offer the actions in `capabilities`. These include `edit`,
`suggest`, `decide`, `comment`, `submit`, `withdraw`, `approve`,
`requestChanges` and `publish`. Any supplied `note` must be nonblank,
well-formed Unicode without NUL and at most 2,000 UTF-16 code units.

The workflow `version` counts decisions separately from text revisions.
The server checks both counters, the content hash and the current grant
under the document lock. A successful decision returns
`{ success: true, version, status }`. Retain the exact request until the
acknowledgement arrives. Replaying it as the same participant returns the
original receipt even after a restart, subject to continued access. A retry
does not duplicate the decision, inbox entry or push. Use a fresh operation
ID for a fresh decision.

On `{ success: false, conflict: true }`, refresh the state before deciding
again. A publication conflict with `publicationBlocked: true` means the
snapshot could not enter the publication index. Check Markdown diagnostics,
unique document and theorem IDs and the configured inventory limits. The
response does not identify a conflicting document. A rejected publication
leaves the prior publication, approval and inbox intact. If a text save or
restore returns `workflowBlocked: true`, retain unsent edits and refresh
capabilities before offering to retry. A loss of draft read access is a
separate authorization failure.

## Read and verify

```ts
const copy = await lumen.getPublishedDocument(docId);
if (copy) {
  const bytes = new TextEncoder().encode(copy.content);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  if (hash !== copy.hash) throw Error('Publication content differs from the advertised revision');
}
```

`getPublishedDocument` returns `{ docId, revision, hash, content, publishedAt }`
or null when there is no readable publication. Readers sign in by default.
Setting `publicRead: true` also admits anonymous readers who have access to
the entire published document. Reader access depends on the published
snapshot, so changing a draft's visibility does not retract an existing
publication. The digest verifies byte equality with the advertised hash.
Authenticating a signer requires a separate digital signature.

The Netron document endpoint, corpus search, theorem graph and MCP document
reads all use the same current publication. They exclude disk seeds, drafts
and external knowledge-base search results. Publication checks the approved
snapshot and reserves searchable IDs and inventory capacity atomically
across documents. Readers verify that the publication references an
unbroken submission and approval for that revision.

`listLiveWorkflow({ docId, limit: 20 })` lists decisions newest first. When
`more` is true, pass the last event's version as exclusive `beforeVersion`.
The maximum is 50. Verification of historical Markdown may shorten the page.
Each event has a version, action, revision, hash, author, timestamp and
nullable note. Timestamps use Unix milliseconds. Historical access is
rechecked. A hidden historical context yields 404 without revoking a
participant's access to the current draft.

## Refresh across servers

Use the [live subscription](README.md) and the host's existing private bus.
After commit, `lumen:live-edit` delivers a `workflow` invalidation to admitted
peers. Fetch the state on that signal, on a text change and after reconnect.
The authoritative decisions are in the database. The signal carries no
review note or document text. Configure
[`workflow.resolveRecipients`](INBOX.md) to direct private inbox alerts.
The host receives the corpus ID, document ID, action, actor, revision, hash,
new version and a limit of 64. Return only participants eligible to receive
the decision. The server filters their roles and source access again before
committing the inbox entries.
