# Trusted storage jobs

Use `bindStorageJob` from `@omnitron-dev/omnitron/storage-batch` inside a trusted
scheduler. The scheduler owns the authorized `OmnitronInfra` client. An application
may request an operation by its previously authorized business ID. Keep the
client, callbacks, estimates, journal and reservation tokens private. Check the
caller and operation ownership before looking up an ID or returning a result.

This interface requires a controller that accepts `observedSettlement: true`.
It is new since 0.4.45. An older controller can ignore that field, so the
scheduler cancels an unsubmitted reservation missing the flag and stops. Never
fall back to an unprotected write. Existing users of `runStorageBatch` can keep
their current protocol.

## Checking destination coverage

Before requesting a reservation, the scheduler operator can run
`omnitron --json doctor --storage-job "$POLICY"` with the reviewed
`StorageJobPolicy` JSON. Use a local file owned by the operator, at most
128 KiB, without links or group or world write access. The policy stays on
the controller. The check requests a fresh observation, so run it outside an
in-flight admission or settlement. It neither reserves space nor sends a write.

Read `data.jobCoverage.complete`, `matched`, `expected` and `issues`.
Issue numbers refer to the destinations in file order starting at one.
A host scratch requirement counts as a separate target. A successful probe
of one database does not cover a second service with its own data and WAL.
When a destination is missing, ambiguous or changed, check the volume
mapping and the current generation before reviewing the policy again.
The general `data.complete` field describes the built-in checks only.
Even a complete match leaves `writeVerified` false. The job still needs a
fresh admission for its actual peak, including shared volume limits.

## Reading headroom without a reservation

Use the trusted scheduler's existing observation. `readStorageHeadroom` only
calls the control-plane `storageStatus` method. It cannot refresh a measurement,
reserve space, dispatch a job or prove that a write will succeed. Keep this
client and the policy outside application RPC and dependency injection.

```ts
import { readStorageHeadroom } from '@omnitron-dev/omnitron/storage-batch'

// snapshot is the original complete result of infra.observeStorage().
const view = await readStorageHeadroom(infra, approvedPolicy, snapshot)
if (view.state === 'observed') {
  const data = view.volumes.find(v => v.destinations.some(
    p => p.service === databaseService && p.role === 'postgres-data'))
  const wal = view.volumes.find(v => v.destinations.some(
    p => p.service === databaseService && p.role === 'postgres-wal'))
  // data === wal means both draws share a single limit.
  // Check view.host and every combinedPeak volume as well.
}
```

Both states carry `unit: 'byte'` and `writeVerified: false`. An observed
result identifies the `owner` and `snapshot`. Times are ISO 8601 strings.
`measuredAt` starts the inventory, `observedAt` is the earliest limiting
reading, `checkedAt` records the owner's debt check and `expiresAt` remains
the original deadline. The owner binds this reading to the latest exact
inventory and verified container destinations. A new observation, settlement
or change of owner can invalidate the result before expiry.

Each limit reports its own `observedAt`, `availableBytes` and safety floor
`reserveBytes` from the tightest reading. `beforeHoldsBytes` is their
difference. `heldBytes` includes every unsettled reservation on that capacity,
including expired, submitted or temporarily hidden holds. `marginBytes`
subtracts those holds from `beforeHoldsBytes`. Negative values are deficits.
`minimumMarginBytes` is the smallest signed margin across all reported limits.
It is a diagnostic value. A proposed job still requires separate admission
with the full simultaneous peak.

Never add these margins. One volume groups its `destinations` by engine,
device and filesystem ID. Data and WAL can share that group. Host roles
on one device share a single row. Different host devices can also draw on
one physical backing store. The combined peak must fit **each** host row
and every volume with `combinedPeak: true`. The latter can include a VM
volume protecting object storage even when no job destination is on it.
Scratch also counts against each potentially shared volume.

`state: 'unknown'` has no numeric result. It covers missing evidence, a
changed generation, stale or ambiguous readings, incomplete debt accounting,
an unverified physical host and older controllers including 0.4.46 and
0.4.48. On native Linux an independent host reading requires a verified
host root. Do not count missing figures as zero debt or free space.

### Checking a proposed peak

Pass a fourth argument to compare a concrete peak with these limits in
the trusted scheduler. The three-argument form still returns margins alone.
Both forms use one `storageStatus` read of the supplied observation.

```ts
// The policy here pins exactly these two database destinations and scratch.
const check = await readStorageHeadroom(infra, approvedPolicy, snapshot, {
  volumes: [
    { service: databaseService, role: 'postgres-data', bytes: 75 },
    { service: databaseService, role: 'postgres-wal', bytes: 42 },
  ],
  scratchBytes: 8,
})
if (check.state === 'observed' && !check.fitsPeak) {
  const blocked = [...check.volumes, ...check.host].filter(limit => limit.deficitBytes > 0)
  // Show the limiting pools and defer this page.
}
```

The package exports `StoragePeak` and `StoragePeakHeadroom`. Supply every
approved service and role exactly once and include scratch exactly when
the policy budgets it. Use positive safe integers in bytes within each
approved maximum. Missing, duplicate, extra or unsafe demands yield
`unknown`. The proposal carries no destination overrides or job identity.

Each pool reports `requiredBytes` and `deficitBytes`. The latter is the
additional space needed to cover the peak and any existing shortfall below
the safety floor after holds. Equality fits. In this example a separate WAL
pool needs 50 bytes and a separate data pool needs 83. A shared data and
WAL pool needs 125. Each host pool and every VM volume protecting MinIO
also needs 125, even without a PUT. An actual PUT adds twice its known
byte count to its destination and the combined peak. A hold consumes space
only once on each pool.

The owner checks the same outstanding reservations at the start of an
explicit observation and at the status read. A changed ticket or submission,
an unverifiable baseline or a scan shared with an internal admission check
yields `unknown` for this projection. The original inventory can still serve
the normal admission protocol. Neither the reading nor `fitsPeak: true`
reserves capacity or verifies a job's eligibility. Circumstances may change
after `checkedAt`. Always let the owner check the ledger and fresh inventory
again at reserve and before submission. The latter excludes only that
reservation's own hold.

## Binding

```ts
import { bindStorageJob, type StorageJobJournal } from '@omnitron-dev/omnitron/storage-batch'

// infra, approvedPolicy and the application journal belong to the scheduler.
const journal: StorageJobJournal = applicationJournal
const catalog = bindStorageJob(infra, approvedPolicy, journal)
const result = await catalog.run(authorizedPageId)
if (result.state === 'reconcile') {
  // Schedule a separate check by the original business ID. Never resend the page.
  await enqueueReconciliation(result.batch)
}
```

Pin the project, stack, job and `expectedOwner` from a reviewed storage
observation. Verify the application actually uses the observed destinations.
For each destination record `service`, `role`, full `containerId`, `startedAt`,
`mount` and a positive `maxBytes`. Include both `postgres-data` and `postgres-wal`
for PostgreSQL. For `minio-data`, specify the object growth once. The controller
accounts for the temporary copy. Add `maxScratchBytes` when temporary host
space is required. Each entry must cover precisely these destinations and
supply its own positive `bytes` and, if configured, `scratchBytes` within those
limits. Include peak index growth, journal overhead and temporary work.

Choose a unique ID for each operation in a job. IDs and versions accept 1–128
ASCII letters, digits, dots, underscores and hyphens, starting with a letter
or digit. Bind the version to the authorized principal, source version, body,
cursor, destination and estimates. Keep this immutable for the lifetime of
redelivery. Never approve a different operation under an old ID or replace
its revision with the current revision to force a retry.

## Attaching a local executor at application startup

Use `@omnitron-dev/omnitron/storage-bootstrap` only in a trusted, dedicated
owner process. It starts a **new** installed worker with the usual Titan
bootstrap. A regular process manager launch never opens a job or discovers
an executor from worker exports, dependencies or configuration. No active
worker can be upgraded to this mode by a request.

The owner must already hold the exclusive lease for the reviewed generation.
Use the original job object and the exact root constructor from the checked
worker graph. A second bundle of the same source has a different constructor
and private attachment state. Keep the job, approval, optional original
recovery ID and lease outside the application container.

```ts
import { startStorageBootstrap } from '@omnitron-dev/omnitron/storage-bootstrap'

// The owner has checked the immutable installed entry, its consumer, the
// destination and operation against its approved record before opening job.
const worker = await startStorageBootstrap({
  bootstrapPath: review.absoluteEntry,
  processName: 'reader',
  runtime: review.installedRuntime,
  root: ReaderModule,
  executor: job,
  approval: review.pin,
  ...(review.pendingId !== undefined && { recoveryId: review.pendingId }),
  current: () => lease.confirms(review)
})
try {
  await owner.superviseUntilDrained(worker.attached)
} finally {
  await worker.shutdown()
}
```

Here `review`, `ReaderModule`, `job`, `lease` and `owner` belong to the trusted
launcher. Supply the approved verified runtime from `verifyInstalledRuntime`.
The worker independently verifies the installed entry and compares producer,
consumer, entry, payload and executable. By default the bootstrap definition
must have the exact installed consumer name. If a release called `shop-reader`
installs a definition named `catalog`, pin `definitionName: 'catalog'`
alongside the separately reviewed `runtime.consumer.app === 'shop-reader'`.
Approve both names under the lease. Do not derive one by removing a prefix
or from the file currently on disk. A changed release alias still requires a
new review. Patterns and empty names are rejected.

`current()` must confirm the exact
review under the lease, including the job version and owner generation. It
is checked at startup boundaries. The job must continue to check authority
on every operation. The owner drains and stops the worker on lease loss.
This entry is for one active process instance. Standby, request-only,
after-ready and development launches cannot attach a writer.

After `Application.create`, the launcher calls
`job.prepareAttachment(app, RootModule, approval, recoveryId)`. The existing
`afterCreate(app, RootModule)` hook can consume only the staged connection for
that exact pair. The job handles reconciliation by the original ID. A
`{ staged: false }` result leaves the optional writer disabled. For
`{ staged: true, cancel, attached }`, the launcher always calls `cancel()`
in cleanup and waits for the `attached` promise, including when the hook
throws or returns while connection is in flight. Only confirmed attachment
keeps the executor open. An unresolved outcome never authorizes another
attempt. On failure or shutdown the launcher closes the executor once.
Do not wrap the job for another launch, close it separately or pass it to
the hook. This API does not supply a scheduler, credentials, peer topology
or an automatic process manager deployment.

## Local scheduler on one host

For workers sharing a private directory on one POSIX host, the same Node
entry point supplies `openStorageJournal`. It loads `node:sqlite` only on open.
Use Node.js 24.13.0 as the tested baseline. The journal requires SQLite
defensive mode and statement iteration. A runtime without those features
rejects the call before creating or opening the journal. Other schedulers
can implement the [journal contract](#journal-contract) on their own database.

Provision a physical directory owned by the scheduler with mode 0700 and
use umask 077. Supply a stable, independently stored random 32-byte
`integrityKey`. Create the file once with `create: true` during provisioning.
On every ordinary start omit `create`. Never replace a missing journal with an
empty one. The file must be private (0600), with one link and no path aliases.

```ts
import { bindStorageJob, openStorageJournal } from '@omnitron-dev/omnitron/storage-batch'

const store = openStorageJournal({
  file, integrityKey, policy, maxEntries: 1024,
  execute: deliverOnce, readReceipt: readApplicationReceipt,
})
const jobs = bindStorageJob(infra, policy, store.journal)

// Only when accepting a previously unseen, authorized job.
const key = store.approve(approval)
await saveApprovedKey(key)
const result = await jobs.run(key.id)
```

Generate `approval` in the scheduler from the authorized record. Persist that
record independently before calling `approve`. Supply its immutable `id`,
owner `revision`, and lowercase SHA-256 digests in `subjectHash`, `sourceHash`,
`cursorHash` and `intentHash`. Cover the principal, normalized input bytes,
starting cursor and complete operation, including the destination, expected
application version and estimates. Use an unambiguous encoding. Build
`volumes` in policy order, replacing each `maxBytes` with the actual peak
`bytes` from this same record. Supply `scratchBytes` exactly when the policy
includes `maxScratchBytes`. The journal stores digests and estimates. The
application retains the input and the evidence of its effect.

### Recovery after a worker restart

Reopen the same file with the same configuration. Reconstruct the approval
from the trusted record and verify the original key before reconciliation.
The worker can use a rejecting `execute` callback in recovery-only mode.

```ts
if (!store.matchesApproval(reconstructedApproval, savedKey)) {
  throw Error('Review the original approval')
}
const outcome = await jobs.reconcile(savedKey.id)
```

If saving the key lost its reply, use `store.journal.resolve(id)` to read
the original key and perform that same check. Missing or inconsistent data
requires review. Never call `approve` during recovery. After draining workers,
call `store.close()`. A change of file or directory identity, owner, policy
or key requires an independent review. A valid older copy cannot prove the
latest state without the owner's revision and the application's evidence.

### Inspecting an outstanding reservation

If the scheduler needs to recover the original operation proof after a
lost reply, include `evidence: { proofSha256, review }` in the initial
approval. Each value must be a lowercase SHA-256 digest. Both values are
part of that job's version and must also be supplied to `matchesApproval`.
Reopen the original journal and call `await store.readObligation(id, authority)`
with the owner's read-only `storageStatus` and `observeStorage` methods.

The result includes the key, policy, destinations, reserved bytes, both
digests, submission and claim states, and the original deadline in epoch
milliseconds. The owner must still have the same outstanding reservation.
An expired reservation can still be outstanding. A missing result or an
exception leaves the outcome unresolved. Never use this read as permission
to retry a write or release capacity. Only the application receipt can
establish the business outcome. Older approvals without evidence cannot
recover those two digests.

### Resolving a crash before approval

Before calling `approve`, the scheduler must durably save the complete
application intent and its capacity hold together. Retain the original
business ID, revision, owner, destinations, policy, hashes and both
`evidence` values. The journal and the application database commit
independently. An empty journal lookup cannot prove that a delayed
`approve` will never arrive.

Only the trusted scheduler can permanently refuse that original intent.
Reopen the same journal and reconstruct the exact approval from the
independent record. First verify the current owner, destination bindings,
revision and absence of competing obligations or a business receipt.

### Hold the accounting namespace through local commit

Use one `project/stack/job` for all writers sharing a quota and journal.
The controller serializes that scope. Independent jobs sharing a quota
need additional application exclusion. Unrelated jobs can continue.

In the trusted scheduler, derive `key = store.unapprovedKey(originalApproval)`.
This does not write the journal or prove refusal. Under the exclusive
scheduler lease, generate an independent lowercase UUIDv4 with
`crypto.randomUUID()`. Durably save this `attemptId` with the scope, key,
original evidence, verified owner, revision and physical destinations
**before** sending the request. Never accept the ID from the application,
copy it from a status reply or reuse it for another attempt. Acquire once.

```ts
await authority.guardStorageDecline({ action: 'acquire', key, attemptId, snapshot: checkedSnapshot.id })

// Also the only recovery path after an uncertain acquire. Reload attemptId
// from the scheduler's durable intent, even if the original process died.
const held = (await authority.storageStatus(scope)).declineGuard
if (!held || held.attemptId !== attemptId) throw Error('Unconfirmed decline attempt')
```

Before writing, also check the scope, ID, revision, owner, SHA-256 of the refusal
version string and topology against the original record. Import
`storageTopology` from `@omnitron-dev/omnitron/storage-batch` and compare
`held.topology === storageTopology(checkedSnapshot)`. The fingerprint
includes the observed owner, devices and physical destinations. It
excludes free space and sample time. Always check freshness, coverage
and available capacity independently. Save the controller's distinct
`guardId` beside the original `attemptId`. Compare both on every subsequent
read. Neither identifier grants authority. The guard blocks reservations
in that scope and planned handoff.
It creates no ticket and survives expiry, lost responses and process
restart. If acquisition is uncertain, read back the exact guard. A missing
method or inconclusive result leaves the hold in place. The guard does not
prevent a process crash or replace writer fencing.

```ts
// First decision for this ID, after the checks above.
const decision = store.declineUnapproved(originalApproval)

// On a lost response, read the existing decision without replaying it.
const saved = store.readUnapprovedDecline(originalApproval)
```

The refusal competes with `approve` in one SQLite writer transaction. It
consumes one lifetime slot in `capacity().used`. A winning refusal creates
no ready state. The returned `state` is `declined-unapproved`, accompanied
by the original `proofSha256`, `review` and a journal-derived `key` with
a version specific to the refusal. Persist that key verbatim. Older readers
cannot verify the refusal as an approval. Use a reader with refusal support
to reconcile this ID after a rollback. A delayed approval or claim cannot
use this ID. For this outcome `await store.journal.resolve(id)` returns
`undefined` and
`store.matchesApproval(originalApproval, key)` returns `false`.

If the ID is already occupied, including by a prior refusal, the write
returns `undefined`. Only an exact positive refusal read can recover a
lost acknowledgement. Invalid inputs, missing evidence, a failed integrity
check or an uncertain result leave the application hold in place.

Before accepting a refusal, recheck the independent owner and business
records. In one application transaction record the matching terminal ID
and release its local hold once. Never infer a rollback of a submitted
operation. This local decision cannot advance the controller revision,
settle a controller ticket or cover a different journal. Keep both
methods out of application RPC and dependency injection.

**If approval won**, another process committed `approve` while the guard
was active. The controller guard protects the accounting namespace. The
application journal has its own writer transaction. Keep the scheduler
lease throughout the following steps.

1. Read `await store.journal.resolve(originalApproval.id)`. Verify
   `store.matchesApproval(originalApproval, entry.key)` against the complete
   independent intent. An absent entry cannot establish approval.
2. Commit `approval-won`, the evidence, the guard identity and **both keys**
   in the application transaction. Retain the quota. The original
   `key = store.unapprovedKey(originalApproval)` and the approved
   `entry.key` have different versions.
3. Independently read that decision back. Release the guard once using
   the original `key` from acquisition. Confirm the exact release as below
   and durably save both fields of the acknowledgement with the decision.
4. Only then, for unused work still in `ready`, call
   `store.declineReady({ authority, key: entry.key, approval: originalApproval, release })`.
   Pass the same independently saved `release` when recovering a lost response.
   Only `true` permits consuming the local hold. Reconcile a started entry
   separately. The journal verifies the full approval. The controller
   independently rejects the original refusal key even without a reservation.

The owner keeps the winning approval's receipt through this revision. A
new guard cannot supersede it until the revision advances. Ordinary
authorized execution can still reserve, submit, claim and settle the
approved job. When withdrawing instead, the last settlement retains the
original receipt across a subsequent guard rotation.

For either decision, use a new checked observation of the same topology
after the local commit. The release key always comes from acquisition.

```ts
await authority.guardStorageDecline({
  action: 'release', key, snapshot: checkedAfterCommit.id, attemptId, guardId,
  result, // 'declined-unapproved' or 'approval-won'
  receiptDigest, // SHA-256 of the independent local decision
})
```

Confirm `storageStatus(scope).lastDeclineGuard` against every held field
including both IDs, the result and receipt digest. After a lost response
read this same record without reissuing release. Construct the
`StorageDeclineRelease` exported by `@omnitron-dev/omnitron/storage-batch`
from a single verified status and save it before another refusal.

```ts
import { isDeepStrictEqual } from 'node:util'
import type { StorageDeclineRelease } from '@omnitron-dev/omnitron/storage-batch'

const { declineGuard, lastDeclineGuard, declineAfterMs } = await authority.storageStatus(scope)
if (declineGuard !== undefined || !lastDeclineGuard ||
    !isDeepStrictEqual(lastDeclineGuard, { ...held, result, receiptDigest }) ||
    declineAfterMs === undefined || !Number.isSafeInteger(declineAfterMs) || declineAfterMs <= 0) {
  throw Error('Unconfirmed decline release')
}
const release: StorageDeclineRelease = { lastDeclineGuard, declineAfterMs }
```

Reload this pair from the durable application decision before withdrawal.
Never reconstruct it from the status being checked. A missing field or
different timestamp, attempt, guard or receipt digest leaves the hold in
place, even if every subsequent observation reports the same discrepancy.
The controller rejects reuse of
attempt IDs in active guards and the last confirmation of each scope.
Older requests also need the latest unexpired snapshot taken strictly
after release and the current revision. Keep the scheduler's own durable
record of attempts beyond that bounded history. The journal permanently excludes
refused IDs. Neither guard operation advances the storage revision.
If a recorded refusal attempt lacks a provable decision, leave the guard
in place. Never repeat a refusal to repair missing evidence.

After unplanned owner loss, only a controlled successor with a higher
execution epoch on the original roots can release. First exclude the
previous writer permanently and verify the original guard, journal outcome,
application commit and physical destinations. Supply the original key,
`attemptId` and `guardId` with `recovery: { successor, fenceDigest }`
identifying the retained fencing evidence. Resolve active guards before
changing controller versions. A legacy active guard without an attempt ID
still blocks admission and handoff. Its scoped status fails and no new ID
can release it. Reconcile it under the original protocol. A legacy completed
guard still fences stale observations and declined IDs, but cannot supply
`lastDeclineGuard` as evidence of a specific attempt.

### Inspecting a claim after settlement

The trusted scheduler can call `store.readClaim(key, approval)` on the
original journal even after the owner closes the ticket. Supply the exact
key and original approval, including both evidence digests. This local
read returns the original `deadlineMs` and the `dispatched` flag from a
single snapshot. Expiry does not erase a claim. A missing, withdrawn,
unclaimed, mismatched or unevidenced entry returns `undefined`. Treat a
failed integrity check as an unresolved operation.

The journal sets `dispatched` before invoking the executor. A live worker
can still dispatch after a read returns `false`. Neither value establishes
whether the application committed. Reconcile using the independent
application receipt and never infer permission to resubmit from this read.

### Confirming a settlement after a later batch

Use `retainCommit: true` on the same policy passed to `openStorageJournal`
and `bindStorageJob` when local confirmation may lag the owner's settlement.
Choose this when creating the journal. It changes the policy seal and job
version. Existing journals keep their original semantics. The owner must
advertise `commitReceipts`, and the original approval must contain both
`proofSha256` and `review`. Save the approval and returned key before dispatch.

The trusted scheduler can read an ordinary committed settlement after losing
the response, even while a later batch is outstanding. Both status reads
check the exact key and current owner. They leave the latest capacity sample
untouched. The journal also checks the dispatched claim, settlement claim,
approval evidence and independent application receipt. Never infer the
outcome from the last business ID or the absence of a reservation.

```ts
const proof = await store.readCommitted({ key, approval, authority });
if (!proof) return 'pending';
const { proofSha256, review, ...receipt } = proof;
await confirmInApplicationTransaction({ receipt, proofSha256, review });
await authority.acknowledgeStorageCommit(receipt);
```

Implement the application transaction to verify the exact original effect,
save this confirmation and clear only the matching pending entry together.
Keep the ACK payload durably until the owner confirms it. Repeat only the
last exact ACK for a scope after a lost ACK response. Serialize ACKs for
that scope. Never repeat the application effect or settlement. Neither
the authority nor the journal belongs in the application's RPC surface.

After an owner crash, reopen the journal under its original policy. Supply
an explicit `successor` from a verified current grant to `readCommitted`
only for a settlement that already completed. Both reads and the ACK check
the new instance, strictly greater epoch and unchanged roots. The receipt
keeps the original key and carries the successor through to the ACK. An
unresolved submitted ticket still requires the separate recovery protocol
and receiver fence described below. Missing, inconsistent or already
acknowledged evidence yields no new confirmation.

The controller reserves one of 256 slots before dispatch, shared across
all retained reservations and unacknowledged settlements. When full it
pauses new retained work without eviction. A rollback or cancellation
frees the reservation. An ordinary commit replaces it atomically with a
digest of the settlement. Confirm the local transaction and ACK before
a planned owner handoff. This index is separate from journal capacity.

### Capacity

`store.capacity()` reports `limit`, `used`, `remaining`, `maxDatabaseBytes`,
`settlementReserveBytes` and `quotaBytes`. Every ID consumes a slot for the
lifetime of the file, including after rollback. The default 1024 slots allow
8.25 MiB for the database and 17.5 MiB for rollback and filesystem overhead.
Protect the combined 25.75 MiB per journal on the underlying physical disk.
The local free-space check cannot exclude competing writers or reserve
capacity on a backing volume.

Only `approve` atomically claims a slot. Stop intake on
`StorageJournalFullError` (`code: 'STORAGE_JOURNAL_FULL'`, `reason` equal to
`limit` or `storage`). Ready jobs recheck free space before admission and
handoff. A failed handoff after submission leaves the original reservation
pending. Keep the journal available for reconciliation at capacity.

## Journal contract

Use the application's durable transaction mechanism. Every receipt and claim
must identify the same seven fields (`project`, `stack`, `job`, `owner`, `id`,
`version`, `revision`). Methods may be called from different workers.

1. `resolve(id)` returns the approved key, volumes and state. The state remains
   `started` once claimed, including after a terminal receipt. Keep the receipt
   separately available. A missing entry gives no authority.
2. `claim(key, expiresAt)` durably changes one matching `ready` entry to
   `started` only if its version and revision still match and the deadline
   has not passed. Return true only to the winner. Check the clock after
   obtaining the write lock. A crash after the claim leaves work for reconciliation.
3. `execute(key, expiresAt)` revalidates ownership, inputs and deadline immediately
   before the effect. Disable automatic retries of writes. Record the business
   change, cursor and definitive receipt in the same transaction when possible.
   For external effects use an authoritative application ledger. An object
   matching a key, size, content and version alone cannot confirm the entire job.
4. `receipt(key)` reads the exact key plus `outcome` (`committed` or `rolled-back`).
   Return undefined on uncertainty. Missing content or a lost response cannot
   establish rollback. `claimSettlement(receipt)` atomically claims the exact
   terminal receipt once before notifying the owner. Persist this claim across
   restarts without a ticket or token.
5. `confirmRollback(key)` records the exact successful owner reply for rollback.
   `rollbackConfirmation(id)` reads back that key. The owner's revision alone
   cannot identify the rolled-back operation.

## Recovery

Only `run(id)` can submit new work. It uses `runStorageBatch` for one bounded
admission. On `paused_capacity` stop fetching pages and inspect the reason.
An expired ticket prevents dispatch. Elapsed time cannot release an
outstanding reservation.

On an uncertain result call `await catalog.reconcile(originalId)` separately.
This path cannot reserve, submit or execute. With a complete application
receipt it can attach the outcome to that same submitted lease. Both normal
completion and recovery recheck owner, destinations, ticket and a fresh
observation ID before settlement. A competing claim or a lost settlement
reply stops automatic resends, even after restart.

A repeat can confirm completion only at the exact next owner revision, with
no outstanding work and the same authority and destinations. Commit requires
the matching last committed ID. Rollback also requires the saved acknowledgement.
Keep unresolved operations for trusted review, including an unconfirmed
settlement attempt, a changed owner, a missing rollback acknowledgement or
a later revision. Do not erase the journal, drop the reservation or replay
the effect to clear uncertainty.

### Withdrawing an approval before dispatch

An application can hold quota while its journal entry is still `ready`.
The owner may have seen no request, reserved space, or accepted a submission
whose response was lost. Only the trusted scheduler may withdraw a never
claimed entry. Reopen the same intact journal with the original policy and
verify the application record and its authorization before proceeding.

```ts
const declined = await store.declineReady({
  authority: infra, key: savedKey, approval: reconstructedApproval,
})
```

Only `true` permits releasing the application's hold. In its own transaction
recheck the original key, state, quota and binding, then consume the hold
exactly once. On `false` or error retain the hold. Never infer refusal from
an absent object, a timeout or a journal restored from an earlier snapshot.

While a decline guard is active, withdrawal cannot proceed. For the
ordinary call above the SDK requires explicit confirmation that the ID
has no release. After `approval-won`, supply the additional saved `release`
on every call, including readback. The SDK requests
`storageStatus({ ...scope, declineId: savedKey.id })`. Only this private
query returns `declineCheck` with the ID, `released` and `sampledAfterMs`,
and selects the receipt for that ID. An older owner without this evidence
cannot authorize the local withdrawal. Upgrade the owner before the SDK.

The release time `declineAfterMs` is immutable. Other settlements can
advance `declineCheck.sampledAfterMs` beyond that time. The SDK and
controller require a new withdrawal observation to start strictly later
than both. A shared scan that began earlier, even in the release
millisecond, is too old. Compare the owner's `measuredAt` with its own
timestamp. If the guard changes during the final business read, the SDK
stops before changing the ready entry. Check the current journal and
controller records before deciding whether a fresh observation is safe.
When reading an already confirmed withdrawal, a later observation floor
is valid. The saved release must still match exactly and the floor must
never regress during the check.

Withdrawal races `claim` in the same SQLite transaction. If withdrawal wins,
`resolve` returns `withdrawn` permanently. This alone cannot release quota.
The controller checks the existing lease and the proof committed at reservation,
or requires the original revision to be unused. It advances the revision
without dispatching work and records the precise refusal. A late reserve,
submit or claim cannot reopen the ID. Checking a withdrawn key again reads
the acknowledgement without repeating the request. Started work, changed
owners, missing acknowledgements and older leases without the withdrawal
commitment require separate review.

The local withdrawal and owner acknowledgement are separate commits.
If the owner refuses after the journal has already changed to `withdrawn`,
keep the quota and the permanent block on dispatch. Never restore `ready`
or resend the settlement. A lost reply can be confirmed by reading the
exact acknowledgement through `declineReady` again.

### Emergency recovery under a new execution grant

Drain all reservations before a planned handoff. After an unexpected owner
loss, keep all writers stopped until the **receiving application** has
permanently fenced the former writer and confirmed its transaction. Only
the trusted local scheduler may call `store.recoverCommitted`. Keep this
method and the operator client out of the application's ID interface.

Reopen the original journal with its original policy. Reconstruct the full
approval independently. Pin the successor from a reviewed observation.
The trusted receiver can import `storageSuccessor` from
`@omnitron-dev/omnitron/storage-batch`. Pass the original owner and the
new `observeStorage().owner`. The comparison returns the newer epoch for a
different instance on the same roots, even if the executor also changed.
Stop on `undefined`. The receiver still needs independent evidence that
the previous writer can no longer commit.
Supply a read-only lookup of an existing durable receiver record containing
the complete original key, `outcome: 'committed'`, `successor` and a lowercase
SHA-256 `fenceDigest` of the evidence excluding the old writer. The scheduler
must verify the evidence at its source. A timeout, a new UUID, a PUT response
or a digest generated by the caller cannot establish this fence.

```ts
const confirmed = await store.recoverCommitted({
  authority: infra, successor, key: savedKey,
  approval: reconstructedApproval, readFence: readVerifiedReceiverFence,
})
```

The original submission must have pinned the journal version. Recovery
requires an expired submitted reservation, a newer execution epoch, unchanged
root policy and identical storage topology. Standalone owners, older
unversioned reservations, unconfirmed writes and rollbacks stay blocked.
The scheduler can claim one emergency settlement even if the previous
acknowledgement was lost. It cannot reserve, submit or execute. Only a
matching receipt at exactly the next revision confirms success. On error
or a false result retain the evidence and the debt for review. A subsequent
check after an uncertain emergency attempt can observe the recorded outcome
but cannot send a second settlement.

### Assign one receiver session after a crash

Use the following additional steps when the receiving session is created
during recovery. Only a trusted scheduler with control-plane access performs
them. Keep its client, journal, session identity and database credentials
outside the application. The scheduler independently verifies the original
approval and committed effect before it requests an assignment.

1. After the submitted ticket expires, collect a fresh observation under the
   successor. Save a new UUIDv4 for this attempt and the entire permit in
   durable storage **before** sending anything. Use the original business key
   and evidence. The receiver supplies lowercase SHA-256 digests of the effect
   and exact session, including the database instance and session start time
   at full precision. A login name or PID alone can be reused.

   ```ts
   const permit = {
     key: savedKey, proofSha256, review, effectDigest, sessionDigest, permitId,
     successor: observation.owner, snapshotId: observation.id,
     measuredAt: observation.measuredAt, expiresAt: observation.expiresAt,
   }
   await persistAttempt(permit)
   await infra.guardStorageRecovery({ action: 'acquire', permit })
   const decision = await infra.readStorageRecovery(permit)
   ```

2. Require `assigned`, the exact permit and a matching
   `storageRecoveryDigest(permit)`. Check that the successor and session are
   still current. Both timestamps are UTC strings copied from the observation.
   Its expiry limits acquisition. It never frees a session or authorizes work
   on stale evidence. Keep all writers stopped if the session is lost.
3. Under the receiver's transaction lock verify the assignment, original
   evidence, effect and actual session. Permanently exclude the old writer
   and commit the fence with the assignment digest. Include that digest as
   `permitDigest` in the independent `readFence` result. Pass the same
   `permit` to `recoverCommitted` with the original approval. A new observation
   must be later than acquisition. The assignment alone cannot prove a commit.
4. Confirm the exact recovery at the next revision and `settled` through
   `readStorageRecovery(permit)`. Persist the confirmation at the receiver.
   Admission and handoff still remain blocked. Only after that commit, use
   a fresh observation taken after settlement to release the assignment.

   ```ts
   await infra.guardStorageRecovery({
     action: 'release', permit, recovery: verifiedRecovery, snapshot: fresh.id,
   })
   const confirmation = await infra.readStorageRecovery(permit)
   ```

5. Require `released` with the exact permit, digest and recovery. The owner
   retains the most recent release per project, stack and job across new
   reservations. Save it before the next recovery in this scope. Persist
   any missing or conflicting response as unresolved. Resolve a lost reply
   with the original lookup only. Never acquire, settle or release again on
   the strength of a timeout.
