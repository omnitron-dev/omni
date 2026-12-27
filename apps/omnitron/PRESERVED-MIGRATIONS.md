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
   registry releases can start on a different verified SDK at A. The
   [direct registry profile](../../.xec/release/migrate-release.md#prepare-a-same-sdk-handler-return)
   reconstructs the CLI graph from Git and archive bytes when an older
   packer omitted it. An unprovable graph or unexplained difference stops admission.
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

On the execution node, run the owner under the execution account in a
supervised process outside the application set. Keep its home private
and inaccessible to workloads. The stock slave contacts only
`$OMNITRON_HOME/migration-owner/owner.sock` via Netron. The directory
requires mode 0700 and the socket requires 0600. The account is the
local trust boundary. Other processes with this UID can access the
socket. Reserve it for trusted platform software.

After a successful rehearsal, `xec migrate-release enrollment` supplies the
qualification and execution owner for independent inspection. Compare its
digest, recipient, manifests, preparation receipts, policy, pipeline and
generation pins with local evidence before accepting it. This read-only
output grants no authority. Bind one operation UUID before issuing review.
Keep that UUID and the exact enrollment available for restart.

```ts
import {
  createPostgresDataOwner, PostgresMigrationStore, serveMigrationDataOwner,
  type MigrationDataHost,
} from '@omnitron-dev/omnitron/recovery-review'

// These are local configuration and trusted host code. The controller
// supplies neither credentials nor a path to a driver.
const store = new PostgresMigrationStore(controlPool, schema, database, ownerRole)
const host: MigrationDataHost = installedSupervisor
const registration = createPostgresDataOwner({ context, operationId, host, store })
const owner = await serveMigrationDataOwner(home, enrolledControllerId, registration)
// Wait for work under supervision. Await owner.close() on orderly shutdown.
```

Use `store.install()` once at provisioning, on a separate management
database with a private schema owned by the control role and durable
commits enabled. Startup never provisions tables automatically. Pass
the verified `mesh:<controller>` subject, including its prefix. The
daemon checks an unexpired service principal on each request. A local
SQLite lock prevents a second listener and releases on process exit.
Restart only reclaims a private socket that refuses connection.

An embedded host can supply `DaemonStartOptions.migrationOwner` instead.
Both forms use the same execution journal and admission checks. A
missing owner prevents review. The management interface accepts no SQL,
program paths or driver registration.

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

## PostgreSQL execution profile

* Use a dedicated cluster with a single trusted administrator, an
  unprivileged migrator with one connection, and an explicit set of
  unprivileged writer logins. The administrator owns the data database
  and a private control schema outside the measured application schema.
  Remove PUBLIC database privileges at provisioning. Grant CONNECT only
  to the writers while serving. An existing shared application and
  migration login is ineligible. Check ownership of objects that require
  online DDL, references and default application privileges for new
  tables. Never grant these implicitly during deployment.
* On a shared cluster, set the same complete `cluster` list on each
  `PostgresMigrationFence`. Each entry names its `database`, `writers` and
  `migrator`. Use distinct logins across databases and one trusted
  administrator. Restrict access to the maintenance databases as well.
  Keep the owner's journal database outside that cluster. During a CLI
  window every other database must exclude all application connections
  and migrators. The cluster serializes admissions through the shared
  database catalog. Never open migration windows concurrently.
* Use a dedicated administrator pool of size one on each data database.
  `PostgresMigrationFence.initialize(key)` records the original open
  state once. Read the current revision and epoch with `read()`.
  `close(snapshot, key)` revokes CONNECT in the transaction that saves
  the transition. `drain(snapshot, timeoutMs)` watches outstanding
  sessions. It never terminates them. Save a restore point only after
  the drain. `beginMigration` and `endMigration` temporarily admit the
  migrator and keep the closed epoch. `open` requires the exact current
  drained revision. Use a different stable SHA-256 for every transition.
  On missing acknowledgement, read back the key and revision.
* The external authority must continuously hold admission for connections
  still authenticating, administrators, all HTTP and background writers,
  leaders, jobs and queues. The database ACL cannot prove that external
  fence. If several databases participate, hold all their barriers
  before issuing the first DDL. Keep partial transitions closed for
  reconciliation. The strict profile refuses replication, prepared
  transactions, unexpected sessions and unreviewed role memberships.
* Call `readPostgresMigrationBarrier(layout.databases, fences)` to obtain the
  complete epoch and the exact per-database revisions. Supply the other
  fences as `authority.peers` to the runner. Mixed states, missing members
  or changed revisions between reads prevent admission. For open barriers,
  report all sessions in `inFlight` and only confirmed idle connections
  outside transactions in `idleSessions`. Include all other outstanding
  writer work in `inFlight`. Closed barriers require zero sessions.
* Call `observePostgresMigration(pool, declaration, store, previous, inspect)`
  in the owner. Both migration journals, physical objects and protected
  rows share a repeatable read snapshot. The optional trusted inspector
  returns `extra` using sequential parameterized SELECT or WITH reads.
  Include domain invariants, extensions and outbox checks there. Return
  only their evidence to the control plane. The immutable projections
  use declared non-null unique keys, including composite keys. A
  previous prefix must be proved from durable membership even when new
  UUIDs sort before old ones. Mutable balances need independent ledger
  reconstruction in that snapshot or a closed write window. Missing
  evidence must stop the operation.
* Partitioned tables must use a single non-null timestamp with time zone
  and a single level of monthly RANGE partitions with finite UTC boundaries.
  The measured schema includes partition keys, boundaries, inherited indexes
  and triggers. If a partition is added after review, repeat the review.
* `createPreservedMigrationRunner(profile, authority)` binds a local
  installed script, manifest, runtime, database and split credentials.
  Use its `migrate` for the reviewed step and `verify` only during an
  admitted migration window. In `closed` or `open`, `inspectInstalled(role)`
  independently measures the approved program and live history and schema
  without granting CONNECT or starting a program. Its `complete` field
  describes physical agreement at the measured prefix. A prefix can still
  have pending migrations. Before admitting a new release, require the
  final index, the original successful CLI verification, the same physical
  state and proof of the exact closed revision and subsequent transfer.
  The runner never changes application
  credentials. The host remains responsible for verified application
  launch, native stop evidence, route transfer and live readiness.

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
The PostgreSQL owner reserves the step before calling the host. A trusted
`host.recover` may return the independently committed original receipt for
that key. The owner compares it with the reserved precondition and verifies
the entire transition before completing the reservation. Never reconstruct
a receipt from an exit code, elapsed time or the currently visible release.

A readiness check samples at most six times, at least five seconds apart.
It needs three consecutive healthy readings or three consecutive failures
of the same application. A generation change invalidates the readings.
On an inconclusive check, a repeated approved apply can resume the read-only
probe after comparing the original reserved precondition. It cannot repeat
a migration, a writer admission or an application launch.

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
pnpm --dir apps/omnitron exec vitest run --maxWorkers=1 test/unit/preserved- test/integration/preserved- test/unit/registry-cli-graph.test.ts test/unit/handler-recovery.test.ts
node --test scripts/ci/migrate-release.test.js scripts/ci/adopt-sdk.test.js scripts/ci/recovery-probe.test.js
```

The fixtures use real PostgreSQL transactions and separate SQLite journals.
They simulate the application owner, traffic routing and readiness. Native
qualification against the three actual releases remains required.
