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
