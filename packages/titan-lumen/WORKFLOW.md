# Review and publish a saved revision

Enable editorial workflow when readers should see a stable copy while authors
continue editing. The first publication requires an explicit submission,
independent approval at every configured stage and a publication decision. All refer to exactly
the same saved Markdown, revision and SHA-256 hash.

## Enable the workflow

Run the [authoring migrations](README.md#authorization-and-editing) in order.
Append `lumenWorkflowMigration` (`lumen_007_workflow`) after 006 and
`lumenInboxMigration` (`lumen_008_inbox`) after 007. Follow those with
`lumenStageMigration` (`lumen_009_stages`). PostgreSQL and file-backed
SQLite use the same contract. Existing files and database revisions begin
as drafts. No content is implicitly published. Migration 007 refuses to
discard a nonempty decision log on downgrade. Migration 009 adds a nullable
snapshot to the log. Previous decision hashes and published copies remain
valid. You can roll back 009 until the first assigned round is recorded.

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
    submitted --> submitted: approve intermediate stage or reassign
    submitted --> changesRequested: requestChanges
    changesRequested --> draft: save
    changesRequested --> submitted: submit
    submitted --> approved: approve final stage
    approved --> draft: withdraw
    approved --> published: publish
    published --> draft: save a new revision
```

| Participant | Available actions |
| --- | --- |
| Author | Edit and restore, discuss, suggest, decide on suggestions, submit, assign reviewers and withdraw |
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

## Assign independent reviewers

Omitting `stages` keeps the single independent decision shown above. To
require a sequence, add ordered stages and a directory adapter to
`liveEdit.workflow`. Every assigned person needs a configured reviewer role
and one of the roles for their stage. The application directory must return
only eligible participants with a current grant to this corpus and document,
including `lumen.documents.write`. Use the verified IDs and roles from
Netron. Keep lookup and authorization on the server.

```ts
import type { LiveWorkflowOptions } from '@omnitron-dev/titan-lumen';

const workflow = {
  authorRoles: ['author'],
  reviewerRoles: ['reviewer'],
  publisherRoles: ['publisher'],
  stages: [
    { id: 'proof', label: 'Scientific review', roles: ['scientist'] },
    { id: 'copy', label: 'Copy editing', roles: ['copy-editor'] },
  ],
  async resolveReviewers({ corpusId, docId, stageId, author, query, limit, userIds }) {
    return directory.eligibleReviewers({ corpusId, docId, stageId, requester: author,
      query, limit, userIds });
  },
} satisfies LiveWorkflowOptions;
```

Here `directory.eligibleReviewers` is your application adapter. Return an
array of `{ userId, roles }` up to the requested limit. During search the
server supplies a query. During an exact authorization check it supplies
`userIds: [requiredId]`, `query: ''` and `limit: 1`. The requester may be the
reviewer confirming their own assignment. Return an empty array if that
person is no longer eligible. Do not substitute another reviewer.

The list contains one to eight stages with unique IDs. Stage IDs follow
operation ID syntax, beginning with an ASCII letter or digit, followed by
letters, digits or `._:-`, up to 128 characters. Stage labels use 1–128 UTF-16
code units and reviewer IDs use 1–256. Both must be well formed and free of
surrounding whitespace, control characters and formatting characters.
Search accepts a query up to 256 UTF-16 units, omitting control and
formatting characters, and a limit of 1–50, default 20.

```ts
const state = await lumen.getLiveWorkflow({ docId });
if (!state?.capabilities.submit || !state.stages || !state.reviewPolicy) throw Error('Assignment unavailable');
const reviewerIds: string[] = [];
for (const stage of state.stages) {
  const page = await lumen.listLiveReviewers({ docId, stageId: stage.id, limit: 20 });
  if (page.version !== state.version || page.headHash !== state.headHash ||
      page.headRevision !== state.headRevision ||
      page.reviewPolicy !== state.reviewPolicy) throw Error('Reload the assignment form');
  reviewerIds.push(await chooseReviewer(stage.label, page.targets, reviewerIds));
}
const submit = {
  docId, action: 'submit' as const, reviewerIds, operationId: crypto.randomUUID(),
  reviewPolicy: state.reviewPolicy,
  version: state.version, baseRevision: state.headRevision, baseHash: state.headHash,
};
const result = await lumen.writeLiveWorkflow(submit);
```

`chooseReviewer` represents the host's selection UI. Submit one distinct
ID for each stage in order. The directory hides ineligible candidates,
including the submitter and text contributors. Sending an arbitrary ID or
an out-of-date selection still requires independent server verification.

Treat `reviewPolicy` as an opaque SHA-256 digest. It covers the ordered
stage IDs, labels and roles, plus author, reviewer and publisher role sets.
Send it together with `reviewerIds` only for a staged submission. Missing
either field or sending a digest with other actions is a malformed request.
A changed policy returns a conflict even when the text and workflow
versions are unchanged and both reviewers qualify for either stage. Reload
the form and choose reviewers again. A retry after a lost response must
use the original operation ID and the original digest. The server compares
both against the recorded assignment, even after a policy change.

Each `stages` entry exposes its `id`, `label`, `reviewerId`, `status` and
decision `version`. Unassigned IDs and undecided versions are null. On
submission the first stage becomes `current`, later stages stay `pending`.
Only the current reviewer may decide. An intermediate approval marks the
stage `approved`, activates the next stage and returns overall status
`submitted`. The last approval returns `approved`. A request for changes
ends the round with `changesRequested`. A fresh submission starts from
the first stage. The history includes the assignment snapshot at each
decision, including a withdrawal or transfer.

An author with `capabilities.reassign` may change a current or upcoming
stage. Send `action: 'reassign'`, `stageId` and the new `reviewerId` with the
same decision fields. Reassignment advances the workflow version, retains
completed approvals and invalidates a previous reviewer's stale command.
Each submission allows at most 16 transfers. At that limit the author can
still withdraw and submit a new round. This bounds verification of a
published copy to at most 26 events.

The server rechecks all assigned reviewers before publication. If a
completed reviewer loses eligibility, restore the grant or withdraw and
resubmit. After a policy change, old frozen decisions remain readable and
withdrawable. Their `reviewPolicy` still describes the recorded stages.
After withdrawal the draft exposes the current policy. New approvals and publication require a fresh submission
under the new policy. Already published copies keep their original review
history. Keep synchronized policies on every server.

The current reviewer receives a personal [inbox task](INBOX.md) even
without a separate recipient resolver. `stageLabel` indicates the active
assignment. A transfer also refreshes the active task when a future stage
changes. The inbox never grants permission to decide. Always reload the
workflow and check current capabilities before offering the action.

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
new version and a limit of up to 64. One slot is reserved when a reviewer
must receive a personal task. Return only participants eligible to receive
the decision. The server filters their roles and source access again before
committing the inbox entries.
