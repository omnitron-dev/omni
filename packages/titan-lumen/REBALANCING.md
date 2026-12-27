# Reassign pending reviews automatically

Automatic reassignment is disabled by default. Enable it when a corpus
has a reliable directory for both reviewers and a dedicated service
account. An author can continue to choose reviewers manually or
[request an initial team](REVIEWERS.md). The worker revisits submitted
rounds after a configurable delay.

## Enable the worker

Pause workflow writes and apply [the authoring migrations](README.md#authorization-and-editing)
through `lumenRebalanceMigration` (`lumen_014_review_rebalance`).
Migration 014 verifies the recorded rounds and adds one queue entry per
open, transferable review. Upgrade all writers together. Writers keep
that queue current even when automatic reassignment is off. A downgrade
removes the queue only. The workflow history retains all decisions and
the workload projection remains in migration 013.

Register `SchedulerModule.forRoot({ enabled: true })` from
`@omnitron-dev/titan-scheduler` alongside `LumenModule` in Titan. Use
a consistent policy on every worker sharing this corpus. The following
example configures a proof review with a copy-editing stage.

```ts
import type { LiveWorkflowOptions } from '@omnitron-dev/titan-lumen';

const workflow = {
  authorRoles: ['editor'],
  reviewerRoles: ['reviewer'],
  publisherRoles: ['publisher'],
  stages: [
    { id: 'proof', label: 'Check proof', roles: ['math'], reviewers: 3, quorum: 2 },
    { id: 'style', label: 'Copy edit', roles: ['style'] },
  ],
  resolveReviewers: request => directory.reviewers(request),
  rebalance: {
    actorId: 'review-scheduler',
    intervalMs: 60_000,
    batchSize: 4,
    minLoadGap: 2,
    async resolveActor({ corpusId, docId, actorId }) {
      return directory.serviceAuthor({ corpusId, docId, actorId });
    },
  },
} satisfies LiveWorkflowOptions;
```

Pass this object as `liveEdit.workflow`. The directory methods are
application adapters. Reserve `actorId` for this non-interactive identity
only. Never use a submitting author's account. Ordinary workflow writes
from the reserved identity are rejected. The service account is excluded
from reviewer searches and cannot replace itself or act on its own
submission.

- `resolveActor` must verify the service account is active and has
  `lumen.documents.write` and permission to reassign on this document.
  Return `{ userId, roles }` with its current roles or `null` to deny.
  Lumen checks the exact ID, an author role, full access to the saved
  article and the ordinary `reassign` capability. It confirms the grant
  again after planning. Use a trusted server directory.
- `resolveReviewers` must support exact `userIds` checks as well as the
  bounded `purpose: 'auto'` search. Return an empty list for an ineligible
  reviewer. Return `available: false` when a person is temporarily away.
  Use `maxOpenReviews` for the total number of active and future places a
  reviewer can hold in this corpus. Keep these limits consistent across
  search and exact lookup calls.
- Throw on a directory outage. An empty exact result explicitly indicates
  that the person cannot review. On revocation, update the authoritative
  directory first and then call `live.revokeLiveEdits({ userId, docId })`
  to invalidate pending lookups on every server.

## Which seat moves

Within a document the worker considers unavailable and ineligible people
first. Next come reviewers over their configured capacity, then ordinary
load differences. Within each priority, current seats precede future
reservations. Heavier loads come first and ties use stable user IDs.
The worker considers up to 50 candidates per stage of the already chosen
route and uses the [team selection ranking](REVIEWERS.md#how-lumen-ranks-and-reserves-seats).
The submitter, contributors and current or former members of this round
are excluded. A decision already recorded for a seat remains final.

The worker moves at most one seat per document in a pass. For ordinary
balancing it requires a difference of at least `minLoadGap` outstanding
assignments, including future reservations. For example, moving one
assignment from a reviewer with four jobs to one with two leaves both
with three. A difference of one never triggers a load-only transfer.
An unavailable or over-capacity reviewer can be replaced even when the
counts are equal, provided the replacement has room.

The worker checks the workload again under the same database locks as
the ordinary reassignment. A concurrent vote, an expired claim, a
changed grant or a closed load gap prevents a stale move. A cancellation
or decision removes closed work. A successful reassignment preserves
the selected branch, quorum, deadlines and prior votes. It counts toward
the round's existing limit of 16 transfers. The history records the
`reassign` action, service identity, reason and resulting seats. The
usual Netron workflow refresh and private assignment delivery run after
commit. No per-user load or capacity appears in the event.

## Operate and stop

| Option | Default | Allowed integer range |
| --- | ---: | --- |
| `intervalMs` | 60,000 | 1,000 through 3,600,000 |
| `batchSize` | 4 | 1 through 16 documents per instance and pass |
| `minLoadGap` | 2 | 2 through 2,147,483,647 assignments |

The server requires a running Titan Scheduler. Each instance checks due
entries on startup and at non-overlapping intervals. A workflow change
starts a new interval for the document. The oldest due documents are
checked first. Every attempt has a ten-second directory budget. A
temporary failure defers that document while others can proceed. An
interrupted claim becomes eligible after that budget plus one interval.
Directory downtime and sustained demand can delay later attempts.

A host that constructs `LiveEditService` directly supplies its running
Titan Scheduler as the fourth argument and awaits `live.onInit()`.
The server-only `await live.rebalanceReviews()` processes the same
bounded set of due jobs and returns the number of committed transfers.
It is not a Netron operation. Await `live.onDestroy()` before stopping
the scheduler or closing the database. Remove `workflow.rebalance` on
all instances to disable the worker.
