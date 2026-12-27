# Preserved migrations

An application can outlive the schema it was installed with. Prepare three
immutable releases for a single registered recipient. A is serving now.
B adds migrations. C is a distinct return application which understands
B's schema, writes and replay keys. If A cannot read the expanded data,
restoring A's binaries alone could corrupt later writes.

[Plan, qualify, review and apply with Xec](../../.xec/release/migrate-release.md).
This path interrupts application traffic. It does not recreate infrastructure
or downgrade the database. A change that removes or edits an existing
migration, changes the execution owner or lacks a compatible C is ineligible.

## Admission

1. Reopen all three prepared stores. Check ancestry, release identities,
   manifest and application hashes, committed migration inputs and SDK
   inventories. B and C must retain the same static files and migration
   history. For [approved handler differences](./README.md#rehearse-reviewed-handler-changes-in-isolation)
   verify the exact approval bytes and both compiled closures. Direct
   registry releases can start on a different verified SDK at A. Missing
   program graphs and unexplained archive differences stop admission.
2. Run the exact approved native Pipeline on a separate QA node. Include
   [protocol 3 retry evidence](./HOST-UPGRADES.md#retrying-a-write-after-the-response-is-lost)
   for complete and interrupted upgrades. The review binds this successful
   run, the pinned probe commit, all release pins, current placement revision
   and generation of every application.
3. Compare the returned preview with independent restore evidence, writers,
   database identities, protected sets, route plans, schema histories
   and physical object fingerprints. Inspect each allowed repair against
   its own rehearsal. The administrator supplies the digest of this exact
   review and a fresh operation UUID. The controller requires working audit
   storage before it sends the first effect.

## Enroll the data owner

A trusted host integration supplies `DaemonStartOptions.migrationOwner` at
startup on the enrolled execution node. The stock daemon refuses migration
review until this integration exists. The management interface accepts no
SQL, program paths or driver registration. The public types are exported
from `@omnitron-dev/omnitron/recovery-review`. Implement
`DataOwnerRegistration` against the existing application, storage
and process authorities.

| Method | Obligation |
| --- | --- |
| `authorize` | Check the authenticated controller, registration, stack, operation, review and local policy on every call. For `settle`, authorize the original controller and exact committed decision. |
| `admit` | Recheck the local grant, recipient and pinned release plan before reserving a command. Keep readback of this operation possible after its own effects. |
| `driver.layout` | Return a stable plan. Include every database, the ordered primary endpoint for each one and all known aliases, including container IDs and host/port bindings. Include background, external and scheduled writers. |
| `driver.observe` | Independently measure physical inventory, histories with checksums, strict verification, writer epoch, outstanding work, protected records, replay ledger, serving route and generations. When writes advance, reread the previous committed prefix too. |
| `driver.issue` | Compare the live precondition and command key under exclusive local authority. Reserve the key durably before issuing the effect. Bind the outcome to that key. Never execute a replayed key. |
| `driver.status` | Read an immutable outcome by the same key. Return no receipt for an uncertain result. Do not infer completion from a process exit, current schema or transport error. |
| `driver.retainedStop` | Return the original full application stop, exact deployment review and operation ID, matching stopped process handles and generations, and retained infrastructure evidence. |

Close the entire writer set and drain outstanding work before recording the
checkpoint for that epoch. Hold the barrier across DDL and strict checks.
Include every migration prefix in execution order. Compute a separate
fingerprint for each known interrupted online build. For example, distinguish
a valid index, a known invalid index still maintained by writes and an unrelated
object with the same name. A repair requires its own positive proof.

Use [Titan Database](../../packages/titan-database/README.md) with
`afterMigrationPrefix: { through, run }` when the first committed addition
requires online work before the next transaction. Set `through` to the
registered migration name without its extension. Recheck existing objects
on retries, including when `up` skips all files. Use `afterMigration` for
the final checks. Test `verify` against history and the physical database
under the same session lock. A valid prefix can still have pending files.
For final admission require the complete expected history, no pending files
and all expected physical objects. Successful `up` alone cannot open a writer.

## Return decisions

| Observed outcome | Next action |
| --- | --- |
| Fence refused and the before and after state is identical | Cancel without starting another release. |
| Migration refused with unchanged original verified schema | Reopen A with a new generation. |
| Only the rehearsed first addition committed, or the exact interrupted physical state was qualified | Under the same fence, let C complete the remaining work once. Require full verification. |
| New schema verified but B refused to start without any writes | Open C. |
| B accepted writes and the same application fails at least three consecutive checks, five seconds apart | Fence B, drain all writers, verify continuity including new writes and open C. |
| Unknown result, unexpected drift, unrehearsed intermediate state, failed C or contradictory evidence | Retain the reservation. Investigate using the original operation ID. |

A return requires stable health of the same generations and independent
confirmation from the supervisor. A refusal includes evidence of what
committed. A timeout alone never triggers a second command. No path
performs automatic `down` or restores a pre-write backup over later writes.

## Reconcile an interruption

The controller and recipient each reserve the stack, databases and endpoint
aliases in their own SQLite operation journal. Each records issuance before
a mutation and the digest of its outcome afterwards. A repeated apply
reads the original durable outcomes. If a crash happened between issuance
and delivery, the operation stays held until there is conclusive evidence.

On a successful check the controller commits the placement and `selected`
event in one transaction. The recipient keeps its reservation until it gets
the matching decision. It records `finished` and acknowledges that exact
decision. The controller then records `finished` and releases its claim.
If the acknowledgement is lost, repeat the original approved apply. Only
the acknowledgement exchange can run at this point. Check status even
after a failed final audit response. A confirmed return deliberately exits
the CLI with a nonzero status so automation cannot mistake C for B.

## Payment and replay contract

Persist the operation key and a fingerprint of the request alongside the
business transaction, ledger entries, pending delivery and outcome.
Matching retries must read the original result. Reject a changed request
under the same key. Preserve that contract across B and C. Include pending
outbox work and external references in the continuity checks. For external
payment providers, use their stable idempotency identity and reconcile any
unknown response before retry. A deployment journal alone cannot prevent a
provider from performing a second charge.

## Exercise the protocol locally

From the repository root set `TITAN_TEST_PG_BIN` to the absolute directory
containing PostgreSQL 17 server binaries. The integration fixtures create
and stop their own clusters with private Unix sockets and TCP disabled.
They skip when the variable is absent.

```sh
pnpm --dir packages/titan-database exec vitest run --maxWorkers=1 test/migration/cli-session.postgres.spec.ts
pnpm --dir apps/omnitron exec vitest run --maxWorkers=1 test/unit/preserved- test/integration/preserved-postgres.test.ts
node --test scripts/ci/migrate-release.test.js
```

The fixtures use real PostgreSQL transactions and separate SQLite journals.
They simulate the application owner, traffic routing and readiness. Native
qualification against the three actual releases remains required.
