# Review and publish a saved revision

Enable editorial workflow when readers should see a stable copy while authors
continue editing. The first publication requires an explicit submission,
independent approval at every configured stage and a publication decision. All refer to exactly
the same saved Markdown, revision and SHA-256 hash.

## Enable the workflow

Run the [authoring migrations](README.md#authorization-and-editing) in order.
Append `lumenWorkflowMigration` (`lumen_007_workflow`) after 006 and
`lumenInboxMigration` (`lumen_008_inbox`) after 007. Follow those with
`lumenStageMigration` (`lumen_009_stages`), `lumenReminderMigration`
(`lumen_010_reminders`), `lumenEscalationMigration` (`lumen_011_escalations`),
`lumenRouteMigration` (`lumen_012_review_routes`),
`lumenReviewerLoadMigration` (`lumen_013_reviewer_load`) and
`lumenRebalanceMigration` (`lumen_014_review_rebalance`) before starting the
current server. PostgreSQL and file-backed
SQLite use the same contract. Existing files and database revisions begin
as drafts. No content is implicitly published. Migration 007 refuses to
discard a nonempty decision log on downgrade. Migration 009 adds a nullable
snapshot to the log. Previous decision hashes and published copies remain
valid. Migration 010 refuses to remove pending or delivered reminders.
Migration 012 preserves saved routes and refuses to drop a nonempty
catalogue. Migration 013 rebuilds [active and reserved reviewer load](REVIEWERS.md)
from recorded rounds. Migration 014 prepares the queue for
[automatic reassignment](REBALANCING.md), which is disabled by default.
Pause workflow writers during migration and upgrade
them together. Roll back migrations in reverse order. You can roll back 009
until the first assigned round is recorded. Upgrade all writers before
enabling parallel review or delegation.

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
    submitted --> submitted: record vote, transfer or delegate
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
| Reviewer | Discuss and suggest, approve or request changes on an independent submission, delegate an eligible seat when enabled |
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

Omitting both `stages` and `templates` keeps the single independent decision shown above. To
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
published copy to at most 34 events across a route with 16 votes.

The server rechecks everyone whose approval counts before publication. If a
completed reviewer loses eligibility, restore the grant or withdraw and
resubmit. After a policy change, old frozen decisions remain readable and
withdrawable. Their `reviewPolicy` still describes the recorded stages.
After withdrawal the draft exposes the current policy. New approvals and publication require a fresh submission
under the new policy. Already published copies keep their original review
history. Keep synchronized policies on every server.

## Select a template and collect parallel votes

The host can provide up to 16 named routes using `templates` in place of
`stages`. Each template has a unique ID and a label with the same constraints
as a stage. Each route accepts up to 8 stages and 16 distinct reviewers in
total. For example, a journal can require two independent scientific votes
before sending an article to a copy editor, but route short corrections
directly to that editor.

```ts
const copy = { id: 'style', label: 'Copy editing', roles: ['copy-editor'] };
const journal = {
  authorRoles: ['author'],
  reviewerRoles: ['reviewer'],
  publisherRoles: ['publisher'],
  templates: [
    { id: 'brief', label: 'Correction', stages: [copy] },
    {
      id: 'article', label: 'Research article',
      stages: [
        { id: 'methods', label: 'Peer review', roles: ['scientist'],
          reviewers: 3, quorum: 2, dueInMs: 604_800_000, remindBeforeMs: 86_400_000 },
        copy,
      ],
    },
  ],
  resolveReviewers: input => directory.eligibleReviewers(input),
} satisfies LiveWorkflowOptions;
```

The directory receives `templateId` during both search and exact checks.
Use the same access policy for both. The server returns available templates
to participants with `capabilities.submit`. The first is the draft default.
The selected template determines its own `reviewPolicy`, including its ID,
label, seat counts, thresholds and timing. When switching templates, clear
selections and ignore outstanding lookups from the previous template.

```ts
const state = await lumen.getLiveWorkflow({ docId });
const route = state?.templates?.find(candidate => candidate.id === 'article');
if (!state?.capabilities.submit || !route) throw Error('Route unavailable');
const reviewerIds: string[] = [];
for (const stage of route.stages) {
  const page = await lumen.listLiveReviewers({ docId, stageId: stage.id, templateId: route.id });
  if (page.templateId !== route.id || page.reviewPolicy !== route.reviewPolicy ||
      page.headRevision !== state.headRevision || page.headHash !== state.headHash ||
      page.version !== state.version) throw Error('Reload the assignment form');
  for (let i = 0; i < (stage.reviewers?.length ?? 1); i++) {
    reviewerIds.push(await chooseReviewer(stage.label, page.targets, reviewerIds));
  }
}
const submission = {
  docId, action: 'submit' as const, operationId: crypto.randomUUID(),
  templateId: route.id, reviewPolicy: route.reviewPolicy, reviewerIds,
  version: state.version, baseRevision: state.headRevision, baseHash: state.headHash,
};
await lumen.writeLiveWorkflow(submission);
```

For this route, `reviewerIds` holds three scientists followed by the copy
editor. Once submitted, the server records `templateId`, `templateLabel` and
the exact stages on each decision. Include that template ID when looking up
a replacement. Only `submit` accepts it on a write. A contributor, repeated
ID, missing seat or stale policy cannot start a round.

Each stage can have 1–8 reviewers. The default is one. The quorum defaults
to all seats and can range from one to the number of seats. Single-reviewer
stages retain the original wire shape. For a group, `stage.reviewerId` is
null and `stage.reviewers` contains one entry per seat, each with
`reviewerId`, `status` and `version`. An active seat also has `activeSince`,
the workflow version that first activated this particular assignment.

| Decision | Effect |
| --- | --- |
| Vote below quorum | The seat becomes `approved` with its decision version. The stage stays `current` with a null version. |
| Vote reaching quorum | The stage becomes `approved` with that version. Remaining seats revert to `pending`. The next stage starts immediately, or the document becomes `approved`. |
| Request changes | One current reviewer can end the round with a note. That seat and stage become `changesRequested`. Other undecided seats return to `pending`. |
| Transfer | Supply `previousReviewerId` for a group in addition to `stageId` and the new `reviewerId`. Only an undecided seat can move. |
| Withdraw | The history retains votes already cast. The next submission starts a new round. |

The server accepts simultaneous votes from different members of the same
active group. An intervening approval can advance the counter while the
reviewer reads the same text. The returned version can therefore be greater
than the submitted version plus one. A transfer, even one later reversed,
a completed quorum or a new round invalidates the old decision. After a
lost response retry the identical request with its original version and
operation ID. A successful retry describes the original decision. Reload
the workflow to display the latest overall status.

## Choose a review path from the saved revision

A named template can route a paper containing formulas to a mathematical
reviewer and a paper without formulas directly to a copy editor. Put the
complete first path in `stages` and the complete alternative in
`branch.otherwise`. The server chooses the first path when the measured
value meets or exceeds `atLeast`.

```ts
const article = {
  id: 'paper',
  label: 'Research paper',
  stages: [
    { id: 'math', label: 'Verify calculations', roles: ['mathematician'] },
    { id: 'copy-full', label: 'Copy editing', roles: ['copy-editor'] },
  ],
  branch: {
    when: { metric: 'formulaCount', atLeast: 1 },
    otherwise: [{ id: 'copy-short', label: 'Copy editing', roles: ['copy-editor'] }],
  },
} satisfies LiveReviewTemplate;
```

| Metric | Measurement on the saved Markdown |
| --- | --- |
| `sourceLength` | UTF-16 code units, including frontmatter and original line endings. A CRLF counts as two. |
| `tableCount` | Lumen AST `table` nodes, one per table regardless of row count. |
| `formulaCount` | The sum of `mathInline` and `mathBlock` nodes. A theorem container itself adds no formula. |

The two structural metrics ignore literal examples in code spans and
fenced code. The parser runs once for all structural conditions in a
preview. If parsing fails or reports an error, the server refuses the
preview and submission. Fix the source before resubmitting. This prevents
an invalid document from being treated as an empty one.

Use integer thresholds from 1 through 2,147,483,647. Each final path
requires 1–8 stages and at most 16 seats. Stage IDs must be distinct
across the whole template. Saved templates require distinct stage labels
within each path. Every path must satisfy the host's role and scheduling
rules, including paths the current revision does not reach.

`getLiveWorkflow` reports only the selected stages in each available
template. Its `branch` contains `when`, the measured `actual` and
`selected` (`primary` or `otherwise`). A document with two formulas in
the example requires two reviewers. Use their IDs in the returned order.
Manual search and automatic suggestions both operate on that path.
Send the normal template submission fields. The server rejects a
client-supplied branch choice.

### Refine either choice

When `reviewTools.nestedBranching` is true, a template designer can add
`matchedBranch` to refine a threshold match and `otherwiseBranch` to
refine a miss. Each child inherits the path its parent just chose. If
the child meets its own threshold, keep that path. Otherwise replace it
with the child's complete `otherwise` list. Stop at the first choice
without a further condition. Only the final list receives assignments.

```ts
const detailed = {
  ...article,
  id: 'paper-by-size',
  label: 'Research paper by size',
  branch: {
    ...article.branch,
    matchedBranch: {
      when: { metric: 'sourceLength', atLeast: 20_000 },
      otherwise: [{ id: 'math-short', label: 'Check calculations', roles: ['mathematician'] }],
    },
    otherwiseBranch: {
      when: { metric: 'tableCount', atLeast: 1 },
      otherwise: [{ id: 'prose', label: 'Read prose', roles: ['editor'] }],
    },
  },
} satisfies LiveReviewTemplate;
```

| Saved revision | Decisions in order | Final stages |
| --- | --- | --- |
| Formula, 20,000 UTF-16 units or longer | Primary → primary | `math`, `copy-full` |
| Formula, shorter than 20,000 units | Primary → otherwise | `math-short` |
| No formulas, at least one table | Otherwise → primary | `copy-short` |
| No formulas or tables | Otherwise → otherwise | `prose` |

The root counts as level one. A template accepts up to three levels,
seven conditions and eight final paths. Put conditions on branches only.
The server rejects unsupported fields, scripts and deeper trees. A preview
or historical decision uses `branch.next` for the next evaluated condition.
Follow `next` until it is absent. Every occurrence of the same metric has
the same measured value. The audit trail omits unvisited alternatives.

The policy digest covers every condition, its position and all paths. An edit during
reviewer lookup invalidates submission on the earlier revision. Reload
the preview and choose reviewers for the new text. After submission, each
decision records the original selection alongside the revision, hash
and stages. A policy change leaves history and withdrawal available.
New submissions evaluate the current rules against the saved source.
Templates with zero or one condition retain their original digest and
response shape. Existing decisions remain readable without a data migration.

## Delegate your own review

Set `liveEdit.workflow.allowDelegation: true` on the host to let an assigned
reviewer transfer their current seat once. This requires a reviewer directory
and either named templates or ordered stages. Delegation is off by default.
Turning the permission off blocks new delegations while preserving past
decisions and their acknowledgements.

When `capabilities.delegate` is true, open the directory for the active stage
with `purpose: 'delegate'`. The host receives the same purpose on searches
and checks of the proposed replacement. The server derives the outgoing
reviewer from the authenticated session. The request only names the new
reviewer. A reason is required and follows the 2,000 UTF-16 unit note limit.

```ts
const state = await lumen.getLiveWorkflow({ docId });
const current = state?.stages?.find(stage => stage.status === 'current');
if (!current || !state?.capabilities.delegate) throw Error('Delegation unavailable');
const page = await lumen.listLiveReviewers({
  docId, stageId: current.id, purpose: 'delegate',
  ...(state.templateId && { templateId: state.templateId }),
});
if (page.purpose !== 'delegate' || page.stageId !== current.id ||
    page.version !== state.version || page.reviewPolicy !== state.reviewPolicy ||
    page.templateId !== state.templateId || page.headRevision !== state.headRevision ||
    page.headHash !== state.headHash) throw Error('Reload the assignment');

const command = {
  docId, action: 'delegate' as const, operationId: crypto.randomUUID(),
  stageId: current.id, reviewerId: await chooseReviewer(current.label, page.targets, []),
  note: 'On leave until next month', version: state.version,
  baseRevision: state.headRevision, baseHash: state.headHash,
};
const receipt = await lumen.writeLiveWorkflow(command);
```

The server checks both participants against the directory, stage roles and
full document access. A replacement must be independent of the text, cannot
be the submitter and must never have held a seat in this submission.
Each seat can be delegated once per submission. A later author transfer
does not reset this limit. The author can still use `reassign` to resolve
an unavailable replacement. Delegations and author transfers share the
limit of 16 changes per submission.

Success retains the current stage, existing votes, quorum and deadline.
The new reviewer receives a personal task. The old reviewer loses the right
to vote on that seat. The history records `author` as the outgoing reviewer,
`reviewerId` as the incoming reviewer, the `stageId`, reason and resulting
assignments. A competing vote or transfer invalidates a stale delegation.
Reload before choosing again. After a lost response retry the exact command.

## Save a reusable route

Enable the designer on a host with at least one static template. A creator
needs an author role and one of the designer roles, the document write
permission and full access to the document. A saved route becomes available
to authors throughout the corpus. Grant this permission to people trusted
to choose the review requirements for future submissions.

```ts
const editorialPolicy = {
  ...journal,
  routeDesigner: { roles: ['editor-in-chief'], scheduling: false },
} satisfies LiveWorkflowOptions;
```

On an eligible draft, `getLiveWorkflow` exposes the catalogue version and
approved role names in `designer`. Templates can reuse the reviewer pools
from static templates. They cannot introduce new roles. Each stage must have
a distinct label within its path. Use a unique template ID and label. The catalogue holds
up to 16 static and saved templates combined. Hide the create action when
`designer.full` is true. To schedule reminders for
saved routes enable `routeDesigner.scheduling` and start Titan Scheduler.
Escalations also require a configured `resolveEscalations` directory.

```ts
const state = await lumen.getLiveWorkflow({ docId });
const designer = state?.designer;
if (!designer?.reviewerRoles.includes('scientist')) throw Error('Designer unavailable');
const request = {
  docId,
  expectedVersion: designer.version,
  template: {
    id: 'replication', label: 'Replication study',
    stages: [
      { id: 'evidence', label: 'Verify results', roles: ['scientist'], reviewers: 3, quorum: 2 },
    ],
  },
};
const receipt = await lumen.createLiveReviewTemplate(request);
const refreshed = await lumen.getLiveWorkflow({ docId });
```

The catalogue version covers the entire corpus. Two creators starting from
the same version on different documents can save only one new route. On
conflict, inspect the refreshed catalogue before deciding whether to submit
another definition. Retry a lost acknowledgement with the original document,
template, version and user. Definitions are immutable. To change a route,
create a new ID and label. Existing submissions retain their own decisions
and stage snapshots.

Create a template from a draft or a revision returned for changes. Once
the draft enters review, new definitions from that document are refused.
An authorized creator may still recover the acknowledgement of a previously
saved request. Concurrent identical requests record a single definition.

When a host removes a reviewer pool or a scheduling permission, affected
saved templates leave the active list. Their IDs, labels and storage slots
stay reserved. A static definition that gives a saved ID a different
meaning suspends both definitions until the host resolves the collision.
If a host expands the static list beyond the combined limit, static routes
take priority and eligible saved routes fill remaining slots in creation
order. Creation stays disabled at or above capacity.

Existing history remains readable and an author can withdraw a frozen
submission even if its route is suspended. Restore the original configuration
to reactivate the route. If no active routes remain, the server disables
submission and omits the template list and designer. Unrelated drafts
remain editable.

## Assignments, deadlines and reminders

Each active reviewer receives a personal [inbox task](INBOX.md) even without
a separate recipient resolver. A peer's vote or a transfer in a later stage
keeps the original task, deadline and read status intact. For submissions
from migration 009 the first transfer preserves the latest active assignment.
Returning a group seat to its previous reviewer creates
a new assignment. Earlier entries remain historical. The host can still
request separate decision notifications via `resolveRecipients`.
`stageLabel` indicates a current task. Always reload the workflow and
check capabilities before offering an action.

Use `dueInMs` for a deadline relative to first activation. It must be a
positive integer up to 365 days. An optional `remindBeforeMs` is a positive
integer smaller than `dueInMs`. The activated stage exposes `dueAt` and,
when configured, `remindAt` in Unix milliseconds. Transferring a seat or
casting a partial vote keeps the original deadline. Missing the deadline
does not cast a vote or change the approval threshold.

Register and start Titan Scheduler before a Lumen module configured with
reminders. The server checks due tasks on startup and every
`reminderIntervalMs` (1,000–3,600,000 ms, default 60,000). Workers share
the schedule in the authoring database and revalidate the current reviewer,
policy and revision before delivery. Each reviewer can receive one reminder
per stage and round. A reminder is a separate inbox entry with
`reminder: true`. Browser clients use the existing inbox subscription.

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

## Measure review time

Call `getLiveReviewAnalytics` for one document. The service applies the
same access checks and verifies the same revision hashes and decisions as
the workflow history. The report omits reviewer identities, notes and
document text. Each round includes the saved revision, selected branch
when present, stage times, votes towards quorum and transfer counts.

```ts
const page = await lumen.getLiveReviewAnalytics({ docId });
const beforeVersion = page.rounds.at(-1)?.first;
if (page.more && beforeVersion !== undefined) {
  const older = await lumen.getLiveReviewAnalytics({ docId, beforeVersion });
  showEarlierRounds(older);
}
```

Read newest first. Each page covers up to ten rounds within a budget
of 50 verified events and the history reader's source size limit. A page
never splits a round. Use the oldest submission version as the exclusive
cursor. A vote or transfer version is invalid. A decision in an older,
restricted revision stays subject to its own access check.

Measure a decision from `startedAt` to `decisionAt` and publication delay
from approval to `publishedAt`. Exclude withdrawals and ongoing rounds
from decision averages. A stage opens once, even if a reviewer delegates
or someone casts a vote below quorum. Future stages have no elapsed time
and stay out of the report. Compare deadlines only for stages closed by
approval or a request for changes. Use `observedAt` for ongoing work.
If recorded timestamps run backwards, `clockSkew` marks the round.
Keep its counts and omit its durations and deadline comparisons.

## Compare reviews across the corpus

The [Netron subscription guide](OVERVIEW-PUSH.md) covers live delivery
and reconnects. The [Prism editor](../prism/src/components/research-editor/WORKFLOW.md#compare-all-documents)
provides the publisher view, date and route filters and CSV and JSON exports.

Use the authenticated Netron client with `lumen.documents.write` and a
configured publisher role. The service obtains the corpus and identity
from the host. Pass `{}` for all submissions or narrow the report by
submission date and route. A client cannot choose another corpus, provide
roles or select arbitrary document IDs.

```ts
const report = await lumen.getLiveReviewOverview({
  from: Date.UTC(2026, 0, 1),
  until: Date.UTC(2026, 1, 1),
  templateId: 'scientific-review',
});
const decisions = report.published + report.awaitingPublication + report.changesRequested;
const overdueShare = report.active ? report.overdue / report.active : null;
```

The example follows January submissions through their latest decisions.
Each submission starts a separate round. A February decision or publication
for a January submission remains part of this report. A February resubmission
starts a new round outside the period. Either bound can be omitted.
Use integer Unix milliseconds from zero through 8,640,000,000,000,000.
The server includes submissions at `from`, excludes those at `until`, and
requires `from < until` when both are present.

Omit `templateId` to include all routes. Pass `null` to select rounds
without a named template, including fixed stage sequences and independent
reviews. The string `"fixed"` selects a named template with exactly that ID.
An ID must begin with an ASCII letter or digit and may contain up to 128
characters from `A-Z`, `a-z`, `0-9`, `.`, `_`, `:` and `-`. An unknown or
inaccessible ID yields an empty selection. Check the returned `filter`
against the requested criteria before presenting or exporting the report.

The route picker stays available even if the selected period contains no
rounds. It includes only routes used in accessible submissions across all
dates. A retired template remains selectable. Each ID uses the latest
recorded label by submission time, with lexical order breaking ties.
The server returns up to 50 named routes sorted by ID, keeping the selected
ID if it is visible. A client can also request a known historical ID
outside that list. The cap affects only the picker.

| Field | Meaning |
| --- | --- |
| `filter` | The applied criteria, or `{}` for an unfiltered report. |
| `templates`, `moreTemplates` | Visible historical `{id, label}` choices and whether the list was truncated. |
| `fixed` | Whether at least one visible submission used no named template. |
| `documents` | Accessible documents in durable authoring storage, including drafts. Files never claimed for editing or review have no workflow record. |
| `reviewedDocuments` | Distinct documents with at least one visible submission matching the filter. |
| `rounds` | Matching visible submissions across all revisions, including resubmissions. Each contributes one outcome. |
| `active`, `overdue`, `pendingVotes` | Open reviews, the subset past its deadline, and votes needed to reach the current quorums. An independent review needs one vote. |
| `awaitingPublication`, `published` | Final approvals still waiting for publication and completed publications. |
| `stages` | Up to ten stage labels ranked by open reviews, then overdue count and mean decision time. Totals cover every stage. |

Decision and publication averages weight each eligible round equally.
Withdrawals and open work do not affect decision averages. A missing
measurement is null. Clock anomalies exclude durations and deadline
comparisons while preserving vote counts. Delegations and reassignments
are counted separately. The latter include automatic transfers.

The server reads one consistent database snapshot in bounded batches.
It verifies complete accessible rounds before applying the filter.
It checks access to all sections of each current source and each reviewed
revision against both the host and the authoring store. An inaccessible
head excludes the document. A restricted past revision contributes no
rounds or route choices to an otherwise accessible document. By default
the response excludes paths. Request [document details](REVIEW-DETAILS.md)
to identify the matching documents. Neither form returns reviewer identities,
comments or source text. Use `observedAt` to show when the snapshot was taken.

### Compare periods and chart submissions

Use `compare` to measure two sets of submissions on the same route.
The following request compares the first two weeks of January. Each
chart shows one point per calendar day in the caller's local time zone.

```ts
const day = (date: number) => new Date(2026, 0, date).getTime();
const edges = (start: number) =>
  Array.from({ length: 8 }, (_, i) => day(start + i));

const view = await lumen.getLiveReviewOverview({
  from: day(8), until: day(15), boundaries: edges(8),
  compare: { from: day(1), until: day(8), boundaries: edges(1) },
});
const changeInSubmissions = view.rounds - view.comparison!.rounds;
const firstDayApprovals = view.trend![0]!.awaitingPublication + view.trend![0]!.published;
```

The server scans authorized history once. Primary totals, `comparison`,
`trend` and `comparisonTrend` all use the same `observedAt`.
Both periods select by the original submission time and include the
latest outcome of each selected round, even when it arrived after the
period closed. Overlapping periods count a shared round once in each.
Both bounds are required in `compare`. The primary period can remain
open. A subscription wakes on the earliest pending deadline across
both periods, including rounds outside the plotted portion.

Each optional list of `boundaries` creates its own series. Provide
2–367 strictly increasing Unix millisecond values within that period.
Adjacent pairs delimit half-open intervals. Construct local calendar
edges individually so a 23-hour or 25-hour day falls in one interval.
Series can have different lengths. With just `{ boundaries: edges(8) }`
the totals cover all dates while the chart covers the second week.

Each entry carries `from`, `until` and the same `LiveReviewTotals` as
`comparison`. Empty intervals have zero counts and null averages.
Distinct document counts are local to each interval. One article
submitted twice on different days counts once on each day and once
in the period total. Use the period totals for means and distinct counts.
`documents`, route choices and the primary stage ranking remain at the
top level. Unrequested series and comparison fields are omitted.
The returned `filter` includes only the dates, route, comparison and
calendar edges. It excludes subscription and document paging parameters.

## Refresh across servers

Use the [live subscription](README.md) and the host's existing private bus.
After commit, `lumen:live-edit` delivers a `workflow` invalidation to admitted
peers. Fetch the state on that signal, on a text change and after reconnect.
The authoritative decisions are in the database. The signal carries no
review note or document text. When a template is saved, a private
`routes` signal with a receipt digest tells each host to refresh the
catalogue across the corpus. Hosts deduplicate recent receipts and send
the same `workflow` invalidation to editors of other documents. Each
editor fetches the templates available to its authenticated user.

Configure
[`workflow.resolveRecipients`](INBOX.md) to direct private inbox alerts.
The host receives the corpus ID, document ID, action, actor, revision, hash,
new version and a limit of up to 64. One slot is reserved when a reviewer
must receive a personal task. Return only participants eligible to receive
the decision. The server filters their roles and source access again before
committing the inbox entries.
