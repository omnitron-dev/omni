# Suggest a review team

An author can ask Lumen to fill every seat of the selected route, inspect
the proposed names, and change them before submitting. The suggestion is
a read. It does not claim the document, change a manual selection, notify
reviewers or reserve capacity. Submission remains an explicit decision.

## Install the workload projection

Pause workflow writes and apply `lumenReviewerLoadMigration`
(`lumen_013_reviewer_load`) in the same transactional migration system as
[the preceding migrations](WORKFLOW.md). Upgrade all writers together.
Migration 013 reads the latest recorded round for each document in bounded
pages. It reconstructs active assignments and future reservations, including
those that have never generated an inbox item. It preserves decisions and
notification receipts. Downgrading removes the derived counters. Reapply
013 and [`lumenRebalanceMigration` (014)](REBALANCING.md) before resuming
writes with this version. The reassignment worker runs only when configured.

## Supply current eligibility

The existing `liveEdit.workflow.resolveReviewers` directory serves both
manual and automatic selection. Automatic selection calls it once per
stage of the actual route with `purpose: 'auto'`, an empty search string
and a limit of 50. For a conditional template only the branch selected by
the server for the saved article participates. Use the same visibility
rules for a proposed team as for authorized manual searches.

```ts
import type { LiveReviewerResolver } from '@omnitron-dev/titan-lumen';

const resolveReviewers: LiveReviewerResolver = async input => {
  const people = await directory.findEligible(input);
  return people.map(person => ({
    userId: person.id,
    roles: person.currentRoles,
    available: person.acceptsNewReviews,
    maxOpenReviews: person.reviewCapacity,
  }));
};
```

Implement `directory.findEligible` in the host. Check the authenticated
requester's right to discover people in this corpus, document and stage.
Return only authorized, non-recycled identities with current roles. Honor
the requested limit and exact `userIds` queries. Exact checks also run on
submission, reassignment and delegation. Supply the same capacity policy
for those checks, including across server instances.

- Omitting `available` allows new assignments. Set it to `false` to decline
  new work while preserving existing seats.
- `maxOpenReviews` is an optional integer from 0 to 2,147,483,647. It caps
  outstanding assignments across this corpus. Zero declines new work.
  Omit it for no host-defined cap.
- An existing reviewer can still record a decision while at capacity.
  Removing review rights requires revoking authorization through the host.
- Return an empty list when there are no eligible people. Throw if the
  directory is temporarily unavailable. Inconsistent grants for the same
  identity on a single page cause the lookup to fail.

## Ask for the complete team

Call `suggestLiveReviewers` from the author's explicit selection action
using the same workflow snapshot currently shown on screen. A template
selection needs its own policy digest. For a fixed route omit `templateId`
and use the top-level `reviewPolicy`.

```ts
const workflow = await lumen.getLiveWorkflow({ docId });
if (!workflow?.capabilities.submit) return;
const route = workflow.templates
  ? workflow.templates.find(candidate => candidate.id === selectedTemplateId)
  : workflow;
if (!route?.reviewPolicy) return;
const request = {
  docId,
  version: workflow.version,
  baseRevision: workflow.headRevision,
  baseHash: workflow.headHash,
  reviewPolicy: route.reviewPolicy,
  ...(workflow.templates && { templateId: selectedTemplateId }),
};
const proposal = await lumen.suggestLiveReviewers(request);
if (!proposal.success) {
  if ('conflict' in proposal) await refreshWorkflow();
  else showNoCompleteTeam();
  return;
}
showProposedTeam(request, proposal.reviewerIds);
```

The host callbacks should discard late replies after changing the
document, user, route or revision. Keep the author's previous choices
when a proposal is incomplete or stale. A successful result contains
only reviewer IDs, in stage and seat order. The server does not return
roles, capacity, load, other document paths or rejected candidates.
An unavailable result means that no complete match exists within the
bounded directory pages. A manual search can find someone outside them.

Use the reviewed list with the ordinary workflow command. Keep the same
operation ID and request if the acknowledgement is lost.

```ts
const result = await lumen.writeLiveWorkflow({
  ...request,
  action: 'submit',
  reviewerIds: confirmedIds,
  operationId: crypto.randomUUID(),
});
if (!result.success) await refreshWorkflow();
```

## How Lumen ranks and reserves seats

The server excludes the submitting author, contributors since publication,
people without the stage and reviewer roles, and anyone without full
document access. It orders candidates by outstanding assignments, then
active assignments, then stable user ID. A matching algorithm moves
flexible candidates between eligible seats to fit specialists while
keeping the least loaded feasible team. Every parallel seat must be filled
even when a smaller quorum can approve the stage.

Submission checks the document version, policy and access again.
Reservations and the workflow event commit together. If two requests race
for the same final place, only one succeeds. The losing command returns a
conflict and leaves no partial reservations. An acknowledgement replay
does not increment a counter twice.

For a route with three first-stage reviewers and one copy editor, the
initial load is three active places and one future reservation. A vote
releases that person's place. At a two-vote quorum the remaining unused
seat is also released and the copy editor's reservation becomes active.
A transfer moves only its seat. Withdrawal, a request for changes or final
approval releases the remaining load. Opening or reading an inbox entry
does not affect these counters.
