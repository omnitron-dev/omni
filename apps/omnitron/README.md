# @omnitron-dev/omnitron

Omnitron runs and manages classic Node applications and Titan services. Its CLI and Console use Netron to control application lifecycle, inspect runtime state and review deployment operations.

## Capabilities

- Projects, stacks, application processes and worker pools.
- [Cluster capacity, placement holds and backup checks](CLUSTER-CAPACITY.md).
- Project interviews, multi-provider team rooms, shared memory and delegated work through local subscriptions. [Agent Studio](AGENT-STUDIO.md)
- Visual event flows for host observations, notifications, project pipelines and Studio assignments. [Event flows](FLOWS.md)
- Logs, health, metrics, pipelines and operational receipts.
- Immutable application releases with verified runtime provenance.
- Independent backend and resident-owner upgrades.
- Local source SDK development through the workspace build graph.

## Quick start

```sh
pnpm add -g @omnitron-dev/omnitron
omnitron --help
omnitron status
```

`omnitron status` and `omnitron remote status <node>` show the requesting CLI first, followed by the backend, owner and guardian observed on the target. Each reports its own package version and Git revision when available. With `--json`, `data.cli` identifies the requester, `data.roles` identifies the running processes, and `data.version` is the backend version.

The applications table lists each reported child directly under its application with its own status and PID. An application with several workers can have a dash in its PID column while its children are online. A pool row shows one representative PID and the observed pool size. When the size differs from the declaration, `×2/3` means two of three declared workers are running.

`omnitron doctor` checks write capacity on the local MinIO container's
single writable `/data` mount. A healthy MinIO can still reject uploads with
`507 XMinioStorageFull`. The `infra.minio-capacity` finding reports an error
at or below the 1% free-space floor and warns when a known 1 GiB part or an
unknown-size write would cross or reach that floor. MinIO budgets twice the
known PUT or part size and 1 GiB for an unknown size. The reported limit
reflects shared filesystem capacity. Other writers can consume it immediately.

`omnitron --json doctor --volumes-only` reads managed local MinIO and
PostgreSQL filesystems on demand through Xec, without a test upload, SQL,
log reads or changes to health checks and restart policy. For PostgreSQL
17 Alpine and PostGIS 17-3.5 Alpine it checks the postmaster's working
directory against the data mount and follows `pg_wal` to its filesystem.
For recognized storage services, unsupported images, layouts, generations,
remote endpoints and unavailable `stat` readings appear in `data.skipped` and
set `data.complete` to false. An application that embeds a database in its own
image may have no built-in probe. Use [the job coverage check](docs/storage-jobs.md#checking-destination-coverage)
to confirm that the observation includes the intended destinations.

`data.volumeCapacity[]` groups observations by local socket fingerprint,
device and filesystem ID. Each group reports the earliest `observedAt` and
the lowest observed `availableBytes` paired with the same reading's
`totalBytes`. When `capacityVaries` is true, a virtual device or a change
in quota exposed different totals. Inspect each reading before sizing
a write. Its `uses[]` retain individual readings, project, stack, service,
container ID, start time and role (`minio-data`, `postgres-data` or
`postgres-wal`). Count shared space once. Before a large write, check for
fresh readings for every expected role and generation, even if `data.ok`
is true. A sample reserves no space. For VMs, also check the host disk
holding the VM image.

A complete observation can still report `infra.storage-reserve`. This
warning means the smallest measured margin on a filesystem leaves no
room for new background writes. The scheduler keeps 1/64 of capacity
rounded up to MiB, with a minimum of 1 GiB and a maximum of 8 GiB.
On filesystems shared with MinIO it also preserves room for one 1 GiB
part above the 1% floor, using whichever reserve is larger. A specific
MinIO limit or a completely full volume takes precedence for the same
reading. Console shows the constraint for visible mounts in **Check space**.
These readings precede any deduction for outstanding work. Neither a
scheduler warning nor a successful health check establishes a PUT result.

Compare a second observation with a complete saved JSON report using
`omnitron --json doctor --compare-volumes before.json`. Compare only matching
engine, device, filesystem, mount, role and container incarnation. A decrease
in available bytes can reflect both a change in exposed capacity and growth
in occupied space. Repeated views of shared space must not be added.
`data.complete` covers the current observation. A comparison with no readings,
skipped checks or any non-comparable use sets `data.comparisonComplete` and
`data.ok` to false and exits with code 1. Check `data.volumeChanges[].reason`
for `missing`, `added`, `replaced` or `not-newer` before interpreting deltas.

### Admit a bounded background write

Identify the directories that actually contain the VM image and its backing
store. Use canonical absolute paths. For jobs with temporary files include
the scratch directory. Preview the local policy on the host that owns the
storage, then confirm the same arguments with the returned digest.

```sh
omnitron --json storage roots --vm "$imageDir" --backing "$backingDir" --scratch "$scratchDir" --check
omnitron --json storage roots --vm "$imageDir" --backing "$backingDir" --scratch "$scratchDir" --review "$digest"
```

Virtualized hosts, including macOS, require both `--vm` and `--backing`.
On native Linux replace those two options with `--native`. The operator
verifies the storage layout. The command checks the directories and records
their device and inode locally under the instance policy lock. The owner
reads the policy on storage requests without a restart. A changed policy,
missing mount, unresolved role or expired observation prevents a new grant.
Review the paths again after moving storage or replacing a device.

Before a local policy has been saved, the running daemon can take its initial
directories from `OMNITRON_STORAGE_VM_ROOT`, `OMNITRON_STORAGE_BACKING_ROOT`
and `OMNITRON_STORAGE_SCRATCH_ROOT` in its own environment.

On a managed virtual host with configured storage roots, the controller
checks both host volumes before opening a metrics write transaction.
It subtracts unsettled reservations on each volume and leaves an extra
sixteenth of its reserve for in-flight writes. Missing or stale observations
defer the write. The bounded queue reports overflow as `droppedSamples`.
Retention can still run while new metrics writes are deferred.

The controller starts by archiving repeated process and application gauges
once per minute. It resumes full frequency when the remaining margin on
each volume reaches three times its reserve, and reduces frequency again
below twice the reserve. Current values still update between archive ticks.
`sampledOut` counts these intentional omissions separately. State changes,
traffic deltas, caller IDs and durable writes bypass sampling. A failed
automatic flush waits for the scheduled retry. Each Prometheus request
refreshes the live application gauges. Repeated requests archive each
series at most once every five seconds with ample space or once a minute
under pressure. Status transitions, restart counts that change and
uptime resets are recorded immediately.

For application requests, [bind a storage job](docs/storage-jobs.md) in the
trusted scheduler. The application supplies a business ID. The scheduler
owns the destination policy, durable journal and controller connection.
After dispatch, the controller requires a fresh observation of the same
destinations before releasing the reservation.

The trusted local scheduler can use `runStorageBatch` from
`@omnitron-dev/omnitron/storage-batch` with its authorized `OmnitronInfra`
client. Keep controller permissions with the scheduler. Use one stable job
name per stream and a unique durable batch ID per transaction. Give the
owner the full peak growth in bytes, including indexes and journal overhead.
When verifying job destinations, pin `(await infra.observeStorage()).owner`
as `expectedOwner` with the job. It binds the running owner and the reviewed
root policy. Reuse it for every page. After a change, verify that the actual
writer uses the new destinations before pinning a new value.

```ts
const result = await runStorageBatch(infra, {
  project, stack, job: 'catalog', batch: page.id, revision, expectedOwner, scratchBytes,
  volumes: [
    { service: 'postgres', role: 'postgres-data', bytes: dataAndIndexes },
    { service: 'postgres', role: 'postgres-wal', bytes: wal },
  ],
}, async (id, expiresAt) => persistPageAndCursor(id, expiresAt))
```

For objects supply the exact service and `minio-data` bytes. The owner
reserves twice that growth and keeps a separate safety margin. It sums
requirements on shared devices, honors the smallest observed quota headroom,
and starts a fresh observation for each wave of reservations and handoffs.
When a filesystem contains MinIO, the controller protects the MinIO margin
on each reading of that filesystem. Different totals can reflect a changing
VM capacity. This conservative check can also pause a job when a smaller
mount quota is independent.
Different filesystem device numbers can share an APFS capacity pool. Budget
the combined temporary and container growth on each candidate host device
until physical independence is established. This can pause work even when
the disks really are independent. In a VM the MinIO margin also protects
against writes to other guest volumes backed by the same host. One
SQLite ledger covers this controller's cooperating writers. Other programs
can still consume disk space. Handle read-only filesystems, ENOSPC and 507.

Return `committed` or `rolled-back` only after confirming the outcome.
Stop acquiring pages on `paused_capacity`. On `reconcile`, a lost reply,
or an expired ticket, read `storageStatus({project, stack, job})` and verify
the original operation in the application before `settleStorage`. Use
`cancel-unsubmitted` only for an outstanding ticket with `submitted: false`.
The owner atomically rejects that cancellation after handoff. A missing
record while a transaction may still commit cannot prove rollback. An expired
reservation still counts toward usage. Use the updated revision and the
application's last confirmed cursor for the next page. Console → Containers
shows paused and outstanding work without exposing settlement tokens.
A refusal for another batch of the same job appears separately with its own
observation time. A duplicate request cannot hide an unconfirmed write.
Outstanding tickets survive controller restart. Refusal details are transient.

Use **Containers → Check space** on a local scope to request one measurement.
Compare MinIO, PostgreSQL data and WAL at their own mounts. Check the time and
coverage before acting. The dialog flags the MinIO reserve, unknown-size PUT
and 1 GiB part limits using the same calculation as doctor. **Check again**
requests a new sample. The lowest visible margin shows how much room remains
above the reserve before pending writes. A filtered view may omit a stricter
quota. Expired and future observations hide positive margins. Neither check
writes objects or reserves capacity.

### Reading a container's latest check

Docker can still report **healthy** after a failing check. In **Containers**,
use **Not ready** to find discrepancies between the engine verdict and the
latest completed probe. The full doctor report flags these as
`infra.health-probe`. The volume-only report reads capacity separately.
A negative exit code alone cannot identify a timeout. Check the reported
duration, age, consecutive failures and configured threshold. Commands and
probe output stay private.

Before preserving a running container with a native check, confirm a successful
probe for its current ID and start time. The default observation window is
60 seconds. Longer configured intervals allow one interval plus its timeout.
A missing, stale or failed result blocks admission. It does not authorize a
restart. Application readiness is checked separately.

The CLI and daemon require Node.js 22.14+ on 22.x or 23.6+, including the Node-API support needed by SQLite. Configure an ecosystem before starting applications. `omnitron up` starts the daemon and may start configured stacks.

In **Console → Projects → Create project**, choose automation, persistence and
service supervision independently. Review the destination, dependencies, commands
and complete file contents. An administrator can then create and register a new
directory under `$OMNITRON_HOME/workspaces/<name>`. The operator chooses when to
install dependencies and run the generated commands.
**Add existing project** registers a directory you already own.

| Need | Generated program | Operation |
| --- | --- | --- |
| Automation | Xec task | `npm run automation` checks the syntax of each program using the local Node runtime and runs the database command if selected. |
| Persistence | Kysera with SQLite, PostgreSQL or MySQL | `npm run data` creates `starter_events` if needed, inserts an event and reads it back. SQLite uses a project-local file. For external databases, the generated README names the project's connection variable. |
| Service | Node or Titan worker | `npm start` starts the worker directly. Its **dev** stack can supervise the same entry and observe its IPC readiness. With persistence, startup also records one event. |

The generated `omnitron.starter.json` records the selected composition and the
README lists its commands. Xec and Kysera standalone projects work with their
own dependencies and commands. Run `npm install` in the project directory when
the manifest lists dependencies. The default Node worker uses the standard library.
Titan starters pin the exact Titan version installed with the Omnitron CLI or
controller that generates the project.

An automation or database project also includes `npm run --silent pipeline`.
It prints a manual Pipeline definition for the working directory on the
controller. The generated README walks through checking it, saving it and
starting the reviewed run. Its receipts appear in the system workspace's
Pipelines page, including for projects without a supervised application.

When asking Agent Studio about a project, describe the intended operation, the
database it may use and an observable success condition. A SQLite starter
records a single local event. Existing-schema migrations, tenant isolation,
schedules and business rules each need their own implementation and acceptance
checks. If a starter covers part of the request, the agent should identify the
remaining work and ask whether to create that starting point.

`omnitron init` generates the same starter locally. For example, from an empty
directory run `omnitron init --name notes --automation --database sqlite --service none`
to create an independent Xec and Kysera project. Register an existing directory
with `omnitron project add <name> <absolute-directory>`.

For an existing Xec or Kysera package, run these commands from the directory
you intend to register. The preview lists framework declarations by package
manifest and dependency section, including development dependencies. At a
workspace root it follows the package patterns in `pnpm-workspace.yaml` or
the npm/Yarn `workspaces` field. Inside an individual member it inspects that
member and its own declared workspace.

```sh
omnitron init --existing --check
omnitron init --existing
omnitron project add my-project "$PWD"
```

The write creates only `omnitron.config.ts` with empty `apps` and `stacks`.
The controller can read this TypeScript configuration in CommonJS and ES module projects.
Existing configurations can be reviewed and registered directly. Project
scripts and database connections are managed by their existing tools. The
operator can also register the same directory in **Projects → Add existing project**.

```sh
omnitron start project/stack/app
omnitron logs project/stack/app
omnitron stop project/stack/app
```

The execution owner keeps captured application output in its private SQLite journal. It syncs each record to the application log and, for errors, to the error log as well. It commits file delivery acknowledgements in batches of up to 100 records and before rotating a log. After an interruption it checks the bytes at the recorded file offsets before resuming. Database delivery has its own acknowledgement.

`stop` requires a responsive daemon and fails when completion cannot be confirmed. `stop all` stops managed applications; `down` explicitly shuts down the daemon. Inspect the current process and operation state after a lost acknowledgement before issuing another mutation.

### Running a separate local daemon

`OMNITRON_HOME` selects an instance's `daemon.pid`, `daemon.sock` and private
supervision record. For local lifecycle commands, an explicit
`OMNITRON_SOCKET` must point to that same `daemon.sock`. For a private
foreground session, use an empty working directory, a fresh absolute instance
directory and two unused loopback ports. This example runs an unpaired slave
with local SQLite storage.

```sh
export OMNITRON_HOME="$(mktemp -d)"
export OMNITRON_SOCKET="$OMNITRON_HOME/daemon.sock"
cd "$OMNITRON_HOME"
printf '%s\n' '{"role":"slave","initialized":true,"host":"127.0.0.1","port":49701,"httpPort":49702,"webapp":false}' > config.json
omnitron up --foreground --no-infra --no-watch
```

Stop with Ctrl+C, or run `omnitron down` in another shell with those same two
exported paths. An unregistered instance uses its own socket and PID file.
`service install` explicitly registers the selected instance for native
supervision. `up`, `down` and `service uninstall` match the installed
definition, supervisor domain and loaded job. Independent owner/backend jobs
also have to match both roles and sealed artifacts in the private record.
A label collision, a changed loaded definition or an unrecognized systemd
override reports the affected registration for reconciliation. Site-owned
resource-limit drop-ins can stay in place.

To exercise both platforms with a disposable registry and fake managers, run
`pnpm exec vitest run test/unit/service-instance-lifecycle.test.ts` from `apps/omnitron`.

## Runtime ownership and releases

Build application releases on a host matching the execution owner's OS,
architecture, Node binary, ABI and libc. The executable's SHA-256 is part of
the release target. `omnitron release build <project> --for <stack>` also builds
the static frontend with that stack's environment.

### Deploy to one stack

Use the runtime project and stack shown in the registered workflow. The command
never guesses a recipient from a project name. In a terminal, review the source,
operator revision, artifact and recipient before confirming.

```sh
omnitron deploy acme --stack prod --logs
```

Omit `--logs` for compact progress. Use `--dry-run` for a read-only preview.
In CI, prepare one request and pass its
returned `runId` and `review` to the same command. Save the ID before dispatch
so the original operation remains observable if the connection drops.

```sh
omnitron --json deploy acme --stack prod --prepare
omnitron --json deploy acme --stack prod --run-id "$run_id" --review "$review"
omnitron pipeline status "$run_id"
```

If there are multiple recipients, use the same `--node-id` for both calls.
The admission pins the workflow and registered node, including its host key.
A changed registration requires a fresh review. A lost reply never authorizes
a second start. Check the original run before initiating another deployment.

With the standard maintenance gateway, both host activation and application
rollout check `/` and `/api/main/health`. The latter must return the Titan
listener's JSON with `status: "online"`. A page returned by a frontend
fallback fails this check. Both routes must answer on one gateway generation
with one probe token. A token change during the final check requires another
complete pass. A failed final probe leaves the hold to expire. The listener
response does not attest application dependency health.

In Console, administrators can use **Review deployment** in **Pipelines →
Automations**. **Projects → Deployments** also offers the action for a single
registered workflow that matches the exact runtime project, stack and node.
Review saves a request. **Deploy** follows that run and its logs across reloads.
Open **Pipelines → Runs** to inspect or cancel an outstanding review.

For a successful issuer build with captured declarations, prepare its controller
source and verify the return plan in one call. This writes a preparation
receipt while the applications keep serving. Pass `--file-transfer` only when
linking an existing completed Files transfer.

```sh
omnitron --json deploy acme --stack prod --prepare --build-run "$build_run" \
  --source "$clean_source" --release-root "$store"
```

Use the returned `release` and `review` to approve the exact replacement.
If preparation returns an error, inspect recorded attempts before retrying.

For a native immutable replacement, use the release ID. Preview the stop
scope, return release and migration evidence. Execution uses the exact
deployment digest and waits for stable health and matching launch receipts.

```sh
omnitron deploy acme --stack prod --release "$release_id" --dry-run
omnitron deploy acme --stack prod --release "$release_id" --review "$digest"
```

If the migration changes the write schema, include the qualified
`--recovery-release`, `--recovery-run` and `--recovery-probe` in both calls.
An initial installation or a deployment without a validated return plan still
requires its own stack review.

#### Register an application workflow

Use one unconditional Xec step without retries. Set its `nodeId` to the registered
recipient UUID. Set the step's `OMNITRON_DEPLOYMENT_TARGET` environment value to
the JSON encoding of exactly six public fields. The project and stack are runtime
names, `operator` and `revision` are full lowercase Git SHA-1 commits of the
deployment code and application, and `artifact` is the lowercase SHA-256 of the
immutable artifact. Keep private settings out of this object.

The workflow must independently verify the recipient, source, artifact, rollback
and live result. Only after acceptance, write the last stdout line with
`console.log(JSON.stringify({ deployment: target, status: 'confirmed' }))`.
An unmatched receipt fails even if the worker exits zero. A parameterized staging
or restoration run cannot confirm deployment. This is a workflow receipt.
Native launch evidence still comes from the execution owner.

### Choose checks before a build

Start in **Projects → Deployments**, select the stack and choose **Build release**.
Choose **Preview tests** to see which checks will run. The next build uses the
previewed project revision and comparison commit. Changing the selection clears
the preview. You can also preview the committed checkout from the CLI.
The preview reads Git without installing dependencies or running the project.

```sh
omnitron release build acme --for prod --tests affected --preview-tests
omnitron release build acme --for prod --tests affected --detach
omnitron release job "$build_id" --follow
```

| Mode | Checks |
| --- | --- |
| `all` | All configured checks |
| `affected` | Required checks, changed packages and packages that depend on them |
| `none` (default) | Only the always-on checks and the stack's `release.requiredGates` |

The CLI, build planner, daemon and Console default to required checks only.
Choose `--tests affected` or `--tests all` to run optional suites. A custom
Pipeline controls the commands it runs. Existing reviewed plans retain their
original choices. Integrity, migration, readiness and rollback checks still apply.

For the default or affected mode, commit a complete catalog in the workspace's `package.json`.
An unclassified runner is refused before execution. To run every check on a
project without a catalog, select `--tests all` explicitly.
Each test maps to one or more directories in the pnpm lockfile. For example, a
change to a shared package runs the API tests if the API imports that package.

```json
{
  "omnitron": {
    "release": {
      "testSelection": {
        "always": ["build", "typecheck"],
        "tests": {
          "unit:api": ["apps/api"],
          "unit:web": ["apps/web"],
          "integration": ["apps/api", "apps/web"]
        }
      }
    }
  }
}
```

Keep the catalog aligned with the gate names in your scripts. A custom
`scripts/gates.mjs` must honor `--only=name1,name2` and report each selected
result. The build evaluates the actual stack configuration. The preview reports
`deferred` if it cannot resolve the policy from the static stack declaration.
The finished manifest records the selection, omissions and outcomes.

`affected` compares the candidate with the selected release's verified Git
commit. Use `--test-base <full-sha>` to pin another ancestor. The issuer needs
history through that ancestor. If its checkout is shallow, fetch the missing
history before running the job or choose `all`. Changes to shared root files
such as the lockfile select every test. Use the same source commits for preview
and build. A scoped issuer plan also pins the Git-relative project and workspace
directories. Moving the registration to another subproject stops the run before
installation. Custom Xec workflows own their build flags.

To ship a qualified build again, select its existing immutable release and
review it on the destination. This skips the entire build. Diagnostic
`--skip-gates` output remains ineligible for deployment.

### Require checks on imported applications

For a stack whose applications all use `releaseFrom`, declare the producer's
checks separately from the consumer's own checks in the stack configuration.

```ts
release: {
  mode: 'required',
  requiredGates: ['build', 'test'],
  requiredProducerGates: ['build', 'unit', 'integration'],
}
```

The consumer runs `build` and `test`. The original release of every imported
payload must already record successful `build`, `unit` and `integration` outcomes.
This includes disabled applications mounted through `artifactVolumes`. Each
intermediate import must still have passed all its recorded checks. An omitted
producer test blocks the import even if the consumer ran a test with the same
name. Rebuild the producer with the missing checks and pin its new manifest.

The builder checks the target stack selected with `--for`. Without a target,
each application must satisfy every stack that selects it. Admission repeats
the checks against the pinned producer manifests embedded in the release.
The policy requires a nonempty list of distinct gate names and verified origins
for all selected artifacts. Omit it for stacks that build their own applications.
Use a builder and controller supporting this field before relying on it.

### Inspect a web payload or a native asset offline

Use the manifest and archive SHA-256 values recorded at issuance. For a
consumer, use the consumer's manifest and the selected artifact's archive
digest. The SDK verifies the origin chain and frozen payload in a private
directory. It does not start the application.

```ts
import { inspectReleaseArtifact } from '@omnitron-dev/omnitron/release-archive'

const web = await inspectReleaseArtifact(release, 'web', {
  releasesRoot,
  subtree: { directory: 'dist/public', manifestSha256, artifactSha256 },
})
console.log(web.subtree)
```

`subtree` reports the file count, total bytes and SHA-256 of an inventory.
To reproduce the digest, sort the slash-separated paths relative to the
directory in JavaScript string order. For each file append the UTF-8 bytes
of `JSON.stringify([path, fileSha256]) + '\n'`. The directory must be
physical, nonempty and free of links and nested dependencies. Disabled
applications with a sealed payload are supported. This check establishes
archive contents only. A `preparedArtifactVolumes` receipt still requires
the execution owner to prepare the release on its host. Mounting, serving
and HTTP responses need separate checks.

For a native application, request
`sourceStamp: { path: 'dist/native/asset.json', manifestSha256, artifactSha256 }`.
Keep the original file digest (`sourceStamp.sha256`) and the producer's full
`sourceCommit` for each release. Compare `sourceStamp.outputsSha256` across
the two results. It covers the extracted tree including file modes, links,
dependencies, executables and model metadata. Only the single literal
top-level `sourceCommit` verified against that producer and the resulting
verified `payloadSha256` in the closure are normalized. Other byte changes
including JSON formatting remain visible. The stamp must be a physical
`asset.json` of at most 64 KiB, outside dependencies. An ambiguous or
duplicate field fails inspection. Matching digests establish output
equivalence under this rule. Check the two Git histories separately.

### Follow the build

For package scripts listed in `omnitron.release.gates`, commit an optional
`omnitron.release.gateTimeoutMinutes` map in the same package.json. For instance,
`{"build": 300}` gives the build script five hours. Other scripts keep 120 minutes.
Preview and execution reject unknown names and values outside 1–1440 whole minutes.
Each package outcome records its effective `timeoutMs`. Required checks, cancellation
and the independent `scripts/gates.mjs` runner keep their existing rules.

To watch a build on this controller, submit `omnitron release build <project> --for <stack> --detach`.
For an enrolled Linux issuer with the project registered there, submit its pinned revisions to the controller.

```sh
omnitron release build <project> --for <stack> --issuer <node-id> --project-commit <full-sha> --omni-commit <full-sha> --run-id <uuid-v4>
```

Retain the run ID to recover a lost reply. For a separate definition review, `omnitron release plan-build`
can write the same graph for `pipeline check`, `pipeline save` and `pipeline run`.

Open **Projects → the project → Deployments**, then choose the stack. The build's phases appear under **Build** while it runs.
The issuer and controller must support the journal option. The Pipeline runs the foreground builder once on the reviewed issuer.
For a native issuer, Pipeline verifies the serving managed Linux installation through Fleet at review and again before dispatch.
It uses the Node executable and CLI from the serving backend artifact, with that instance's home and service account.
The SSH login's default CLI and the project and framework revisions being built do not select this executable.
If the registration, SSH identity, serving artifact, process or owner generation changes, review a new run.
Runs reviewed before the installation was pinned also require new approval. A workflow with its own loopback
issuer check uses the separate workflow contract described below.
The final receipt identifies the exact manifest. The preparation, recovery check and launch can then refer to the same release.
The controller waits for the issuer's output stream to finish before checking the manifest.
A confirmed exit with a missing, truncated or mismatched receipt fails the build. An unconfirmed
exit interrupts the run. Both outcomes block continuation of the dispatched step. Check the original
run and issuer before starting any new build. A long diagnostic stream on stderr is independent
of the receipt on stdout.
A standalone foreground build becomes visible when its verified manifest and logs reach the controller.

### Prepare a remote release from its build

For a remote stack with one registered recipient, add `--capture-for` to the issuer build
or `release plan-build`. Specify the **destination** node ID. The issuer evaluates the
portable declarations in its qualified checkout before cleaning up. This requires a
clean Git tree after the build. Exclude generated dependencies and outputs in the
project's committed ignore rules. Changed tracked files stop capture.

```sh
omnitron release build acme --for prod --tests affected \
  --issuer "$builder" --capture-for "$destination" --run-id "$run_id" \
  --project-commit "$project_commit" --omni-commit "$sdk_commit"
```

The successful Pipeline binds the release, both Git commits, recipient and SHA-256
digests of the manifest and declarations. The build does not move files or interrupt
the stack. Stage the release directory and the issuer store's
`.remote-sources/<declarationsSha256>.json` in the same layout on the controller.
Use a separate clean project checkout at the build commit. If you have an existing
Files publication, supply its ID with `--file-transfer` to verify it on the recipient.

```sh
omnitron stack prepare-release acme prod "$release_id" --build-run "$run_id" \
  --source "$clean_project" --release-root "$controller_store"
omnitron stack start acme prod --release "$release_id" --dry-run
```

The controller checks the release against the recipient, registered project and
stack policy. Preparation preserves the live selection. Review the proposed change
and the return release before starting. For custom workflows, capture on the producer
and use explicit preparation inputs. Only the native issuer Pipeline binds the two
digests for `--build-run`.

An existing controller-side Xec Pipeline can build on a dedicated VM through its local SSH forward.
Use the port assigned to that VM and the host fingerprint from its trusted inventory.

```sh
omnitron release plan-build <project> <stack> --workflow workflow.json --issuer <name> --issuer-port <port> --issuer-fingerprint <SHA256:fingerprint> --project-commit <full-sha> --omni-commit <full-sha> --output reviewed.json
```

Save the reviewed definition and prepare the run as usual. **Deployments → Build** shows the two Git revisions and the run journal.
Before dispatch, the controller checks that the builder presents the pinned SSH key. If the check fails, restore the builder
and use `omnitron pipeline resume` with the same run ID and the current recovery digest. The controller checks again and
continues from its recorded steps. A lost response after a build command was dispatched requires evidence from that command
before another attempt. The build workflow and the verified release manifest have separate records.

Preview local release retention with `omnitron release prune --project sample --keep 5`.
The command counts the newest five builds within that project and retains releases
referenced by deployment history or an active build. Pass `--protect <id>` to retain
an additional rollback release. Review the listed candidates before adding `--yes`.
Reported sizes count release files. Filesystem clones can share their physical blocks.

In Console, open **Releases → Prune** and check the scope above the form. A project
preview covers that project's releases across all its stacks, even with a stack
filter selected. The system workspace covers all projects on this controller.
Enter the number of newest releases to keep, choose **Preview**, then review
the protected and selected release IDs. Editing the number or leaving the
workspace discards the preview.

The Console sends the returned `review` digest when confirming removal.
The controller checks the selection and release protections again before deleting
the first directory. A changed plan requires a new preview. If the response is
lost, refresh the release list before deciding whether to start another review.
An older controller that does not confirm the scope and digest cannot be used
to remove releases from this dialog.

For a stack with `release.mode: required`, a failed or incomplete gate run ends before application archives and the static frontend are packaged. The same rule applies to a build submitted for publication. The diagnostic manifest retains each gate outcome, source revision and machine load, and the logs remain in the release directory. An explicit `--skip-gates` build can still produce artifacts for local inspection.

On local cold updates, `omnitron backend select <sha256> --check` previews changes to the host database and stack containers. If the host PostgreSQL was created on a project bridge, the preview identifies its SQL cluster and the required PostgreSQL process restart. Moving the retained container to the platform bridge rebuilds host port forwarding. Startup checks the cluster through both the container and its published SQL port before applying migrations. The named volume and container ID survive this transition.

The management backend and resident execution owner have separate identities. A backend handoff can retain the owner and application processes. Application release identity is distinct from either runtime's build commit. Status and operation receipts expose those identities; compare the actual target rather than assuming one commit describes the entire node.

Before stopping a live user service, run `omnitron backend select <sha256> --check`. For controller-managed applications, `infrastructure.ownerActions` lists any work needed if the candidate also becomes the execution owner. For `redeliver`, retain the current owner for the backend update and arrange delivery from the source controller for the new owner. Matching Node versions alone cannot move a release between owner packages. For `inspect-receipt`, check the installation on the node before changing owners. This preview leaves selection and recovery unchanged.

On a macOS development installation, finish a batch on `main` with `pnpm exec xec update local-sync`. It prepares the committed runtime and reports the affected local stacks, their launch selections and the installed versions available for rollback. Pass the returned digest with `--review` to update the backend, guardian, owner and Console and verify the stacks that the owner restarts. `--status` reads the durable outcome. See [local development rollout](HOST-UPGRADES.md#local-development-rollout) for recovery and the backend-only workflow.

Use the ordinary stack release lifecycle to prepare and select installed artifacts. A backend source upgrade takes the compiled backend directory, `<runtime-root>/packages/0/dist`; runtime installation and `backend guardian prepare` take the sealed runtime root. Reviewed rollback resolves these paths separately when restoring different backend and guardian releases. Read-only checks and reviewed plans precede activation. Older peers that cannot enforce a required capability refuse the operation instead of falling back to another execution path.

For a single [automatic stack update](HOST-UPGRADES.md) from a published branch ahead of the running checkout, include `builder.publishedSource` in a separate private policy. Set `localCommit` to the full clean registered branch SHA, `commit` to its published descendant and `remoteSha256` to the lowercase SHA-256 of the approved fetch URL, without a trailing newline. The remote must expose one identical fetch and push URL. The remote-tracking ref and the live branch at that URL must both point to the published commit.

Use the same policy with `xec update stack-auto` for review, build, preparation, activation and recovery. The issuer creates its own clean snapshot from the verified local tracking ref. The registered checkout and its dependencies stay in place. A change to either branch or the remote before dispatch blocks the operation. Keep the original policy for reconciliation of a dispatched operation. This mode excludes `--watch`. Omitting the pin selects the local branch as usual.

Backend preflight loads the actual daemon dependency graph with a 30-second child deadline. Failures include a machine-readable code and details with the verified runtime hash, elapsed time, child PID and last reported loading phase, while retaining the original cause. Bounded progress records appear on stderr only for `--check-backend`; they do not establish readiness or replace a successful protocol/build response. A successful standalone preflight does not qualify a transition or rollback.

Before draining a backend, the candidate inspects the live controller's reviewed infrastructure snapshot without starting a daemon or changing Docker. This read-only review can run during owned backups and does not certify recovery. It must support adoption preflight protocol 1 and confirm the exact snapshot digest. The guardian repeats this check on the frozen handoff checkpoint before retirement; a refusal there aborts the handoff. Targets and guardians without this capability are refused, including an ordinary upgrade targeting an older runtime. Automatic restoration of the original backend retains its separate recovery checks; it is not reported as a successful candidate adoption probe.

Container fingerprint schema 2 includes enforced resource limits. Handoff can migrate a schema 1 fingerprint only for the recorded native container, with the exact historical hash, matching ownership labels and verified Docker resource limits. The recovery state records both hashes and the full container ID; Docker labels and containers remain unchanged. Later reconciliation rechecks that binding, so a changed declaration or native resource is still rejected as drift.

During creation, Omnitron records the full Docker ID before starting the container. If Docker loses a reply, Omnitron checks the creation label, image, resource limits and port bindings against that allocation. The inspection requests only the fields needed for this check. Environment variables and command lines stay out of the response.

At cold start, a running container carrying the original schema 1 hash is inspected against its image, ownership, command, environment, ports, networks, volumes and health checks. When only a previously unset memory limit or reservation is missing, Omnitron applies it to the existing container ID and verifies the same process generation and mount identities. An unexplained mismatch stops reconciliation for that service.

When the execution inventory changes after the candidate accepts its grant, automatic rollback refuses the stale checkpoint. If the candidate published a ready recovery certificate before it exited, [review a rollback with the resident guardian](HOST-UPGRADES.md#rollback-after-a-candidate-publishes-its-own-certificate). The inspection uses `backend recover <original-checkpoint> --certified-candidate --check`.

Use `omnitron --json backend recover <original-checkpoint> --check` to inspect a pending activation while the public API is down. The command reads the resident owner's current processes and generations, the recorded grant and the last certified configuration. It neither grants control nor requests a restart. Compare the application list to the operational baseline. Pause edits to watched entry points **and their imported dependencies** during recovery. A rebuilt module or a scheduled pool rotation can invalidate a reviewed inventory.

If the journal still points to the original backend certificate, `backend guardian prepare <runtime-root> --recovery-checkpoint <original-checkpoint>` prepares a reviewed recovery through the existing guardian transition. It requires the original grant, certified controller configuration, unchanged registry, native owner lifetime and a new exact execution baseline. The plan explicitly records that historical execution differences are unknown; it does not claim that all changed workers or definitions are equivalent. Inspect the plan, then use `backend guardian apply <plan> --check` before approving its application.

On managed macOS user installations, follow the [recovery procedure for an exit before grant transfer](HOST-UPGRADES.md#recovery-when-the-previous-backend-exits-before-grant-transfer). The owner must still report `prepared`, the original ticket and the previous grant. The daemon marker must be absent and the prior PID must be provably dead. Only a guardian advertising prepared source recovery protocol 1 can proceed. After reviewing the plan, approve the guardian change separately. Under the durable hold, the guardian cancels exactly that uncommitted ticket, checks the unchanged owner, generations and watches, and requests one new ticket for the previous backend. A lost acknowledgement leaves the attempt unconfirmed. Inspect the held activation before taking further action. Never edit the original checkpoint or replay the request.

The previous runtime must pass its own read-only infrastructure adoption check against the frozen checkpoint. Omnitron runs it during inspection of an eligible source, before replacing the guardian, and again under the new guardian before ticket cancellation. If the response to ticket cancellation or preparation is lost before a new checkpoint is saved, use `backend recover <original-checkpoint> --check`. The reported `preparationOutcome` distinguishes the original pending ticket, a returned source grant with no ticket, the planned replacement ticket, and an unconfirmed outcome. The command never retries a lost request.

Reviewed recovery installs a capable guardian and restores the original backend while the resident owner continues running applications. A durable hold blocks ordinary recovery and cold start during the attempt. Successful restoration requires public RPC readiness, a certificate from the restored backend, and a final match against the reviewed owner, registry, checkpoint and execution inventory.

When the admitted writer has exited, `omnitron backend recover --current-state --check` reads both checkpoints, the writer grant, the last certified receipt, the current project registry and stack selections from local storage. If the operator accepts the reported unverified interval, a controlled stop followed by `omnitron backend recover --current-state --review <digest>` records that decision. The command requires the same reviewed state, a clean shutdown receipt and no surviving managed processes. An interrupted caller can repeat the same review. The prior selection and historical receipts remain available for recovery.

If the restored backend exits after the owner commits its grant, inspect `omnitron backend installation --json`. The activation identifies the original checkpoint, the held plan and the admitted writer's checkpoint. A hold in phase `unconfirmed` survives a repeat invocation. The recovery journal retains the last certified writer and records the first 16 distinct reasons for subsequent invalidation. Older writers only stored the first reason. An invalid certificate leaves changes after its last valid snapshot unverified. Before authorizing another controller, reconcile the committed owner grant, that writer's native process, project ownership and both checkpoints.

Plan reviewed recovery between scheduled pool rotations. A worker reaching its configured lifetime can change the execution inventory while the guardian is preparing the plan. When the owner provides sufficient identity evidence, the refusal names the affected application or pool. Check the live membership and the outcome of the attempted operation before scheduling another transition.

During final verification, the guardian can wait up to 15 seconds for an operation on the restored owner to finish. It rereads the recovery certificate, registry, grant, ticket and execution inventory before selecting the backend. A change of ownership or inventory ends verification immediately.

Stops use durable execution intent. Starting a stack does not silently clear a separately stopped child application's fence. Native process lifetimes and generations distinguish a current process from a reused PID.

Installed bootstrap applications repeat release and runtime verification before every supervised spawn, including pool recycling and resizing. A refused replacement leaves the old pool worker in place. Membership changes make the release observation unreported until the owner re-verifies the artifact and a stable set of live process handles. A late check cannot confirm a changed definition, stopped generation or different membership. Confirmation identifies the actual verified composition; it does not assert that a failed resize reached its requested count. Bootstrap applications declare their processes explicitly, with pools selected by each process's `instances` field.

Application entries do not replicate a whole application with `instances`. Author configuration and activation targets containing a value other than `1` are refused before infrastructure changes, owner stop fences or launch. This includes imported releases. Historical process observations remain readable. Configure `process.instances` in `defineSystem()` and resize a declared pool with `omnitron scale <app> <count> --process <pool>`. The application's instance count remains `1`; process observations report the actual worker counts.

### Verify a private group of installed services

For an installed application that relies on a private Docker bridge, declare
`docker.network: { name: 'sandbox', internal: true }` on every service in the
group. Use one complete group per consuming application, dedicated named
volumes, and TCP ports bound to `127.0.0.1`. The bridge belongs to the
project and stack. A change of service network mode needs an explicit variant
for the selected provisioner. Where the original variant supplies the command
or entrypoint, supply the replacement too.

All members must be required. Set `critical: true` in the stack's service
override to require an otherwise optional service on this stack alone.
Allocate new named volumes on the local rootless engine. The owner checks
each new volume for emptiness and exclusive use and disables image data
copying. It checks the original allocation on subsequent starts. A volume
with the same name and a different backing directory fails verification.
Retain the verified predecessor for a managed container replacement.

Use the verified bootstrap adapter and execution owner from the same qualified
delivery. During dependency initialization the application can query the
injected `RUNTIME_CONTEXT` before opening a connection.

```ts
if (runtime.state !== 'verified' || !runtime.observeInternalGroup) {
  throw new Error('This worker cannot confirm its service group');
}
const reading = await runtime.observeInternalGroup('sandbox');
if (reading.project !== expectedProject || reading.stack !== expectedStack) {
  throw new Error('Unexpected service owner');
}
```

Compare the returned `consumer` with the intended release and the
`observation.containers` with the application's reviewed service inventory.
Check the application protocol and effective network at the verified endpoints
before beginning work. An internal Docker network cannot establish the
application's ledger identity or prove a transaction succeeded.

Before spawning any worker, the execution owner checks group membership,
the effective entrypoint and arguments, mount identity, privileges and port
bindings. It probes each loopback listener and reads the group again. Each
subsequent request repeats these checks against the same launch, including
container IDs and start times. Restart the application through the orchestrator
after replacing or restarting a group member. The application receives only
the verified inventory. Command arguments stay with the owner. Some
engines cannot publish loopback ports on an internal bridge. An unreachable
listener, a changed generation or a lost parent connection fails the check.
Keep dependent operations disabled on failure. Repeat the observation after
an interruption and before a new operation. A reading grants no lease or
access to the engine. Each worker can have one request in flight.

Use a common service override on the controller when deploying a group to a
remote node. The recipient gets the selected application, service and group
names. Its bootstrap adapter must match the owner. Every supervised process
in this group must start successfully, even if normally optional. Replacement
workers repeat launch admission. For delayed jobs the owner rechecks the
group before the claim and activation phases described below.

During startup the application can inspect the group while `workersReady`
is false. Keep request handlers and job dispatch closed until a fresh reading
returns `workersReady: true`. The owner requires the requesting process, its
peers and their release to be confirmed across the reading. Never wait for
this flag inside startup, claim or activation. The application must first
finish those steps. Recheck before taking new work. The flag describes
the workers at the time of observation and cannot guarantee atomic effects
across processes.

For private groups Docker restart policy is `'no'`. The owner verifies the
allocation before it can restart a container. Use `docker.publishPorts` for a
list of named loopback listeners. For example, `['rpc']` requires only RPC
on the host even when a service also declares a peer port. Application
connection templates must reference only published listeners.

A stack with an authenticated JSON-RPC check can keep the declared method,
path and port and use the owner's local probe account for this stack.
The following fragment belongs under the service name in `serviceOverrides`.

```json
{
  "critical": true,
  "internalProbeAuth": "digest",
  "docker": {
    "network": { "name": "sandbox", "internal": true },
    "publishPorts": ["rpc"],
    "volumes": {
      "probe-netrc": { "source": "probe-netrc", "target": "/run/probe", "readonly": true }
    }
  }
}
```

Choose `basic` or `digest` to match the service. Provision the recipient's
probe file with `secret sync-probe-netrc` for the resolved container name.
This requires the tools for `strict-v1` and UID 0 inside the rootless
container. The owner checks the probe command and dedicated volume before
startup. A missing account, changed file or failed native health check blocks
application admission. The previous network's cookie or inline login cannot
serve as the private probe credential.

### Bind a worker-local port

In `defineSystem()`, a process or application can declare `async afterCreate(app, RootModule)` in its hooks. Omnitron calls it after `Application.create` and before startup. For a class entry, `RootModule` is the exact constructor passed to Titan, including for named exports. Use it to bind a private application port in the worker's module. Importing the same source from an independently bundled bootstrap can give you a different class with separate state.

Existing `afterCreate(app)` hooks still work. For a factory or namespace fallback the second argument is absent. If the binding is required, reject startup when the class or its expected binding method is missing. The hook receives no module namespace, authorization or activation grant. Keep external effects in the approved activation path.

### Start background work after readiness

Set `activation: 'after-ready'` on the process that owns a job. Supply `hooks.prepare(app, signal)` in place of `afterStart`. Keep module startup and preparation passive. Return a `PreparedOperation` from `@omnitron-dev/titan/lifecycle` with a durable `operationId` and three asynchronous methods.

- `claim(id, signal)` reconciles the same operation across restarts and atomically reserves it. Return `claimed` for an exclusive reservation, `committed` to skip a confirmed effect, or `unknown` to block activation.
- `activate(id, signal)` starts the reserved work. The owner checks all workers and configured readiness probes before claim and again before activation. Listeners need an `onHealthCheck` hook when no probes are declared.
- `drain()` waits for outstanding work after cancellation, before provider disposal. Size `shutdown.timeout` for the full PM shutdown budget, including signal escalation and exit confirmation. The default for this mode is 15 seconds.

This mode supports single-instance processes in one supervised group. It excludes pools and standby handoff. Reload replaces the group after shutdown. A new edit can repair a failed launch after cleanup. A lost reply requires durable reconciliation by the application. Use idempotent receivers for external effects that can survive transaction rollback.

### Limit requests to a managed process

Set `rateLimit` on an entry in `defineSystem().processes`. HTTP and WebSocket listeners in the same worker share one `TransportRequestLimiter`. Each worker instance maintains its own counters. Use an upstream gateway for a shared limit across replicas.

```ts
import { defineSystem } from '@omnitron-dev/omnitron';

export default defineSystem({
  name: 'example',
  version: '1.0.0',
  processes: [{
    name: 'api',
    module: './api.js',
    transports: {
      http: { port: 8100 },
      websocket: { port: 8101, path: '/ws' },
    },
    rateLimit: { windowMs: 60_000, maxRequests: 120, globalMaxRequests: 2_000 },
  }],
});
```

Omitting the policy preserves the existing behavior. Supplying it enables the limiter unless `enabled` is explicitly false. A zero request limit denies admission. The policy accepts only serializable options. Keep `trustProxy` disabled unless a trusted proxy overwrites client forwarding headers and direct access to the listeners is blocked.

HTTP reserves one unit before reading the body. A batch reserves the remaining units after parsing and before any item runs. WebSocket upgrades and incoming calls use the same budget. A refusal returns HTTP 429 on a request or upgrade. Public HTTP health and metrics requests also count. Process manager health checks use an independent management channel. Admission limits do not replace session validation or authorization on custom routes.

### Require a framework source for project releases

Set `omnitron.release.frameworkInput` in the workspace root’s committed `package.json` to require a delivery channel for the SDK. Use `registry` for published packages with SHA-512 integrity in the frozen lockfile. Use `vendored` for SDK archives committed alongside the project. Omitting the setting lets the build select the channel from the lockfile.

Run **Prepare vendored SDK** with the package version and full Git commit. By default the workflow verifies the published GitHub Release and its tag. To deploy before publication, select `from_main`. The workflow verifies that the commit belongs to `main` and passed push CI. To reproduce that build on Linux, fetch `origin/main` and run `pnpm exec xec vendored-sdk --from-main --revision <commit> --out <new-directory>`.

Both modes independently build two clean checkouts and compare every packed public workspace byte for byte. The artifact includes the source selection in `QUALIFICATION.json`, the package inventory in `sdk/framework-manifest.json`, and the archive checksums in `sdk/SHA512SUMS`. Run `sha512sum -c SHA512SUMS` inside `sdk/` before committing the required archives to your project. Pass the same full commit to `omnitron release build --omni-commit`.

To refresh an existing vendored pnpm workspace, run the following from the Omnitron checkout. Take the inventory SHA-256 and revision from the successful producer job.

```sh
pnpm exec xec adopt-sdk --project "$CONSUMER" --qualification "$ARTIFACT" \
  --revision "$COMMIT" --manifest "$MANIFEST_SHA256" --scratch "$BUILD_DIRECTORY" --dry-run
```

The command verifies the two-build receipt, archive checksums and package set. It resolves the distribution lock in a separate scratch directory. Omit `--dry-run` to write the archives, manifest, workspace overrides, package references and lock to a clean checkout. Review and commit those inputs together. Running applications and local SDK links remain untouched.

On a managed controller, use `--managed-registry` for both the preview and the update when pnpm needs private metadata. Only the isolated lockfile resolver receives a temporary read-only registry session. It runs with scripts and pnpm hooks disabled. Use `--offline` separately when the local cache is complete.

After that session closes, Xec checks the distribution lock offline. If the repository tracks a root pnpm hook, its bytes must match the checksum in the committed lock. pnpm runs that hook in the scratch workspace without the development profile. The dependency graph must match the isolated resolution and a frozen install must leave the lock unchanged. Qualify changes to a hook separately before adopting an SDK.

For a vendored release, commit the `.tgz` files and the pnpm lockfile that resolves every framework package to its project-relative `file:` archive. Supply the full upstream commit when building on the target platform.

```sh
omnitron release build "$PROJECT" --project-commit "$PROJECT_COMMIT" --omni-commit "$SDK_COMMIT"
```

The producer checks each committed Git blob against the lockfile’s SHA-512, builds the selected framework commit in a clean checkout, and packs its workspaces again. Each reproduced archive must match the original bytes before the producer installs the project. The release records the verified source commit, tree and package integrities.

For repeated releases, use a running builder through Console or `omnitron release build … --detach`. It remembers up to 64 successful SDK reproductions. A subsequent application commit can reuse one when the upstream commit and tree, archive integrities, build environment, Node executable and ABI, pnpm, Git and target platform match. Every build still checks the selected upstream ref, rereads the committed archives and verifies the installed package files. Restarting the builder starts a fresh set of proofs.

### Build on a Linux x64 issuer without registry access

For a registry-based project, prepare the inputs on the controller with the managed reader. Use the reviewed checkout at the project commit. Set `WORKSPACE` to its Git-relative pnpm workspace directory or `.` for the repository root. Choose a new private output directory outside both checkouts.

```sh
pnpm exec xec registry-bundle --project "$REPOSITORY" --workspace "$WORKSPACE" \
  --revision "$PROJECT_COMMIT" --framework-commit "$SDK_COMMIT" \
  --managed-registry --output "$OUTPUT"
```

Transfer the returned `directory` to a private writable location on the issuer. Preserve the producer's `sha256` separately for the build. It covers the exact bytes of `bundle.json`. Use the pnpm 12 version pinned by the committed `packageManager` and a fresh copy of the store and cache for each build.

```sh
omnitron release build "$PROJECT" --for "$STACK" --json --journal \
  --project-commit "$PROJECT_COMMIT" --omni-commit "$SDK_COMMIT" \
  --registry-bundle "$ABSOLUTE_DIRECTORY" --registry-bundle-sha256 "$BUNDLE_SHA256"
```

The issuer checks the receipt, both revisions, workspace, lockfile, platform, pnpm and complete framework inventory. It verifies the archives against the lockfile and their packed source commits, installs with `pnpm install --offline --frozen-lockfile` and verifies installed files as usual. Missing inputs fail the build without a registry retry. Source publication checks, Git ref requirements and project gates still apply. The final JSON receipt includes `registryBundleSha256`.

This mode requires foreground execution with the committed framework settings. It rejects linked and vendored inputs, `--issuer`, `--detach`, `--publish`, `--preview-tests`, `--skip-gates` and framework source overrides.

## After a local Docker restart

The controller checks enabled local checkout stacks that were running when Docker
went away. It keeps applications running while Docker restores their preserved
containers. Stopped or disabled stacks stay inactive. A change in a container's
native fingerprint requires a later Docker `StartedAt` for the same ID. Unchanged
members must still have their approved start times. The controller waits for the
whole inventory to pass its native checks before accepting a new observation.

One Docker restore failure can leave a previously running container exited with
code 255. For a retained `always` or `unless-stopped` member, Omnitron can start
the existing ID if its start time still matches, Docker reports no OOM or
error, and a sibling restarted after that exit within the two-minute startup
window. It verifies the allocation, declarations, images, ingress and ownership
again before starting the member. An isolated exit or a failed probe does not
authorize a start. No containers are recreated.

For a previously reloaded checkout gateway the controller also verifies the
read-only mounted tree, the confirmed Lua bytes and the rendered configuration
against the new worker group. It keeps the original source and target commits
in the receipt. Changes outside the gateway tree can be present in the checkout.
Recovery sends no reload signal and does not grant permission to run changed
application code.

### Inspect or confirm a pending observation

If the same preserved containers are healthy again but a backend handoff reports
a changed generation, an administrator can review them on the running controller.

```sh
omnitron stack revalidate acme dev
omnitron stack revalidate acme dev --review <digest-from-preview>
```

The first command only inspects. Review the stack, container IDs and launch
decision before confirming. The second command checks Docker again and updates
the running monitor. Neither command starts applications, provisions containers,
runs migrations or changes a release selection. Replacement containers, changed
ownership, a different ingress binding or a configuration mismatch block confirmation.

With `--json`, `data.launch` describes the saved startup approval. `unchanged`
means it is current. `renew` means the previous approval matches with only the
container observation replaced. For `separate-review-required`, confirmation
updates monitoring alone. Review the launch separately with
`omnitron stack start acme dev --infrastructure preserve --dry-run` before
any restart. The running backend must support `stack revalidate`.

### Upgrading a controller that predates gateway recovery

An older controller may refuse the inspection because its confirmed gateway
workers belong to the previous Docker start. From a clean primary `main`
checkout, set `OMNITRON_DEV_CACHE` to the absolute development cache directory.
Use the sealed CLI from the commit being installed to verify the current owner.

```sh
pnpm exec xec update revalidate acme dev --reader-commit <full-commit> --dry-run
pnpm exec xec update revalidate acme dev --reader-commit <full-commit> --review <digest-from-preview>
```

The first command runs `stack revalidate acme dev --checkout-restart` through
the sealed CLI. Check the project, stack, owner, epoch, backend PID, container
IDs and start times. Confirmation rechecks that authority, archives the
previous gateway receipt and records the verified workers. The running controller
then confirms the new observation through its own revalidation API. If the
gateway receipt was recorded but confirmation was interrupted, inspect ordinary
`omnitron stack revalidate acme dev` before continuing. Once the monitor agrees,
prepare the local update with `pnpm exec xec update local-sync`.

## Reloading a gateway Lua module from a local checkout

Use `stack reload-gateway` when the working tree already contains the new
module but the preserved gateway still has its original Docker label.
The command requires an administrator, a CLI and backend with checkout reload
support, and a running, independently owned local stack using the working tree.
It does not write the checkout, restart applications, provision containers or
change the selected release.

1. Identify the approved source commit A from the previous deployment or Git
   history. Supply its full lowercase commit ID. Omnitron reads A from the
   local object database. The creation label proves the mounted bytes, but
   cannot distinguish commits with identical mounted content.
2. Confirm B is the current HEAD of the registered project. The index, file
   modes and bytes under the gateway directory must match B. Only one existing
   `lua/*.lua` module with mode `0644` and unmounted test scripts may differ.
3. Preview, verify the exact gateway ID, module, generation and direction, then
   pass the returned digest to the same command. Keep other lifecycle work
   and source edits paused for this stack during the operation.

```sh
omnitron stack reload-gateway acme dev --from "$A" --to "$B"
omnitron stack reload-gateway acme dev --from "$A" --to "$B" --review "$DIGEST"
omnitron stack start acme dev --working-tree --infrastructure preserve --dry-run
```

The preview sends no signal. A reviewed `reload` checks the running owner,
applications, watchers, native inventory, mount permissions and actual Lua
bytes. It tests the OpenResty configuration before recording intent and
sending one HUP. Confirmation requires the same master, complete retirement
of the old worker group, stable replacements and a fresh preservation check.
If the launch decision is `separate-review-required`, the saved application
start approval remains unchanged. Review any new start separately.

If a reply is lost, inspect the stack and request a fresh preview. A confirmed
reload awaiting a monitor update appears as `adopt` and requires its own
review. It sends no signal. An unresolved dispatch blocks further reloads.
Keep the private journal and reconcile the actual gateway before proceeding.
For rollback, first restore the approved A content through the project's
normal Git workflow. Use B as the source and the resulting HEAD as the target.
Preview and review the return independently, then repeat the preserve dry run.

### Reviewing a retained gateway after a cold boot

When a local checkout has no active infrastructure monitor, first confirm
that the controller is idle. Check the owner's intent as well as the process
list. An empty list can coexist with an automatic start in progress. Both
the CLI and the running backend must support `--retained-stop`.

```sh
omnitron --json stack stop acme dev --keep-infrastructure --dry-run
```

For a cold stop, require `coldGateway: true` in the local target. Compare
`inventorySha256` with an independently recorded inventory of every retained
container ID and name. Check the checkout, applications and execution
revision before submitting the stop digest. This operation disables
automatic launch and can stop listed applications.

```sh
omnitron stack stop acme dev --keep-infrastructure --review "$STOP_DIGEST"
omnitron --json stack status acme dev
omnitron stack reload-gateway acme dev --from "$A" --to "$B" --retained-stop "$STOP_ID"
```

Use the UUID of the completed stop. Check that its intent was committed
and that it has not been superseded. A cold gateway receipt binds the
registration, declaration, execution revision and retained inventory.
It grants no database, backup or SDK migration authority. A changed owner,
missing peer, unhealthy container or mismatch in either Git tree blocks
the gateway review. Check each current start time, the old and new Lua
hashes and the proposed operation before confirming it separately.

```sh
omnitron stack reload-gateway acme dev --from "$A" --to "$B" --retained-stop "$STOP_ID" --review "$GATEWAY_DIGEST"
omnitron stack start acme dev --working-tree --infrastructure preserve --dry-run
```

The stack stays disabled until a separate start. For a return, follow the
Git procedure above and review the reverse change against the same valid
stop. If the confirmed worker group or native generation changed again,
halt and reconcile the gateway before requesting a new review.

### When Docker restarted while the checkout changed

If the gateway and its peers have the same container IDs but new native
observations, request one joint review. Both the running backend and the CLI
must support `--revalidate`. Use the same flag for preview and confirmation.

```sh
omnitron stack reload-gateway acme dev --from "$A" --to "$B" --revalidate
omnitron stack reload-gateway acme dev --from "$A" --to "$B" --revalidate --review "$DIGEST"
```

Compare every changed ID and exact UTC start time with the expected restart.
Check both infrastructure digests and the launch decision. A legacy receipt
stores a fingerprint covering several Docker fields. It cannot establish that
only the start time changed. This mode reviews the entire current inventory
against the retained declaration, creation label, ownership, ingress, mounts
and health. It rejects replacement containers and requires a changed gateway
observation. When an earlier checkout reload exists, the gateway must have
a later start and the same rendered OpenResty configuration.

The review binds the original inventory, current observations, commits and
worker group. An updated module may already serve traffic after a restart.
The response alone cannot confirm the reload. The gateway must pass the same
worker checks as a normal transition. The journal retains previous receipts.
An interrupted confirmation requires a new preview with the same flag.
Adoption requires the exact confirmed inventory and workers. A return to A
keeps the current native lifetime. Omit the flag on the return unless another
restart requires a new joint review.

An older running controller can refuse a backend handoff before the replacement
can run this command. Version 0.4.39 cannot revalidate a changed checkout and
version 0.4.40 requires an unchanged native inventory for checkout reloads.
If either blocks the handoff, preserve the running installation and receipts.
Changing a label, editing a receipt or manually signalling the gateway cannot
establish a reviewed transition.

## SDK retention progress

During SDK selection the CLI reports completed regular files, symbolic links and logical MiB copied. It updates at most once every two seconds during retention and once when verification begins. Counts include discarded cache candidates and cloned bytes. They do not measure physical disk use.

## Bounded Docker JSON-RPC probes

For new services, set `healthCheck.jsonrpc.boundedProbe` to `true` to make curl the health-check process. The following example expects an existing port binding named `rpc`.

```json
{
  "type": "jsonrpc",
  "target": "ready",
  "timeout": "10s",
  "jsonrpc": { "port": "rpc", "method": "ready", "boundedProbe": true }
}
```

The check uses 80% of the Docker timeout for the whole transfer, rounded down to milliseconds. Connection setup can use half that budget, up to two seconds. A ten-second check therefore allows two seconds to connect and eight seconds in total. The minimum supported outer timeout is two milliseconds. The probe disables curl configuration files, proxying and URL globbing. By default it discards response bodies and uses curl's HTTP failure status.

For an image with curl 8.4+ and jq, add `"requireResult": true` to `jsonrpc` to check the reply as well. This mode pipes a bounded transfer to jq and requires curl success, HTTP 200 and one JSON-RPC 2.0 object with ID `health`, no error field and a non-null result. Both `false` and `0` are valid results. A missing parser fails the check. Keep replies within 64 KiB and budget for parser startup. Service-specific readiness conditions still require a custom check.

For new Linux images that need a deadline for the entire response check, opt into the following profile.

```json
{
  "type": "jsonrpc", "target": "ready", "timeout": "30s",
  "jsonrpc": {
    "port": "rpc", "method": "ready", "boundedProbe": true,
    "requireResult": true, "resultProfile": "strict-v1"
  }
}
```

`strict-v1` requires a timeout of at least one second, a POSIX `/bin/sh`, curl 8.4+, jq 1.7+ with streaming support, GNU coreutils `timeout` with process-group signalling and a container init that reaps exited descendants. Keep these tools on the image's trusted PATH. Check the actual image before changing the declaration. The profile changes the immutable health command and requires a reviewed container replacement. Omitting `resultProfile` preserves existing commands byte for byte. A custom `docker.healthCheck` still overrides generation.

The transfer gets 70% of the outer deadline. An independent watchdog sends SIGKILL to the whole pipeline group at 80%, including a blocked parser. At 30 seconds those budgets are 21 and 24 seconds. The remaining margin covers launch and teardown. Killing only the outer shell leaves the watchdog in charge until the group exits or its deadline expires. This assumes normal scheduling and interruptible operations. No in-container deadline can cover a frozen VM, an unscheduled watchdog or uninterruptible kernel I/O.

The streaming validator rejects duplicate top-level fields, including escaped equivalents, before jq can collapse them. It accepts reply paths up to 64 components deep and keeps the same 64 KiB transfer limit. It checks a non-null result and the transport envelope. If a successful result can indicate a busy or unready service, supply a service-specific check. The existing `requireResult` mode alone bounds curl and leaves parsing outside that budget.

For a dedicated Basic or Digest account, store one JSON object with `user` and `password` in the controller vault using hidden input or stdin. Use printable ASCII tokens without whitespace, double quotes, backslashes or hashes. The username cannot contain a colon. Install the file on the Docker host with the active local controller.

```sh
omnitron secret sync-probe-netrc readiness --key health.account
```

Bind the printed directory (`$OMNITRON_HOME/probe-netrc/readiness`) to `/run/probe` using an absolute host source and `readonly: true` in `docker.volumes`. Use `"probeNetrcAuth": "digest"` or `"basic"`, `"probeNetrcFile": "/run/probe/health.netrc"` and `"boundedProbe": true` without inline auth. Only the owner and container users permitted to read the private directory (0700) and file (0600) can use the account. The directory contains a plaintext localhost credential. Keep it out of project trees, backups of artifacts and unrelated mounts.

After changing the service account and its vault record, run the command again. It reads one generation and replaces the file atomically in the mounted directory. A direct file bind would keep pointing at the previous inode. The command does not change the server account or restart the service. An interrupted writer leaves a private pending directory that blocks another sync until the operator verifies the old writer has exited and removes its staging files. Existing deployments with an externally supplied netrc can still use their declared auth scheme. Cookie authentication requires a custom check. An explicit `docker.healthCheck` takes precedence.

Existing declarations keep their original commands. Enabling or disabling this option changes the immutable Docker health check. Both directions require a reviewed replacement of the affected container. The preserve workflow refuses a mismatching check.

## Starting with existing infrastructure

For a newly built or previously published release on an independently owned local
stack, run `omnitron stack prepare-release acme prod <release-id>` on its controller
while the current applications serve. If it reports `declarations: "refresh-required"`,
an administrator runs `omnitron topology refresh acme prod --release <release-id>`.
This records the installed candidate's declarations for the operator's review.
The response can also report `state: "requires-stop"`; capture the declarations
and review preservation before scheduling that stop. Console's Releases view
offers the same operations according to the signed-in user's role.

When moving a release store to another service account, copy the release manifests
and archives with the store. Each installed receipt identifies its original
physical directory. Run `stack prepare-release` under the new account to extract
and verify the release there, then repeat `stack check-release`. For a static
artifact mounted by a running container, review the new read-only mount and
verify the served files before switching that container. The original directory
remains available to the running container throughout preparation.

With the OpenResty gateway, select `GATEWAY_UPSTREAM_TRANSPORT=unix` when the template connects to host applications through private Unix sockets. Mount the receiving node's socket volume read-only in that gateway. Omnitron opens the stack-to-host TCP firewall rule only for a declared OpenResty gateway using TCP. The socket units and their application endpoints belong to the node's provisioning configuration.

### Preparing the MinIO image

A fresh node builds the default MinIO image from the Dockerfile shipped with Omnitron. Docker downloads the pinned multi-architecture Alpine base and `apk` verifies the signed MinIO server and client packages at the exact versions in that file. The resulting image provides `minio` and `mc`. Allow access to Docker Hub's official Alpine repository and the Alpine package mirrors for the first build. Subsequent starts reuse the local tag for that recipe after checking its label.

To keep a particular MinIO image, set the service's `image` or `docker.image` in its preset declaration. Preparing an image leaves running containers in place. Changing an existing service's image requires the normal infrastructure replacement review.

### Confirm remote application startup

A remote release registers its boot definitions and starts the selected stack on the receiving node. The node records a single startup request and its result in the private `.registration-<operation>` directory alongside the project configuration. If the SSH reply is lost, the controller reads the result for that same operation and checks it against the published configuration and expected applications. Console shows **Awaiting confirmation** when the result is unavailable or incomplete. The controller preserves both definitions and the existing processes. Before submitting another deployment, compare the receiver's application generations, selected release and registration identified in the diagnostic.

The registration diagnostic distinguishes a pending result, a CLI timeout, a lost daemon connection and a changed configuration. If the daemon reports a partial or failed start, the receipt includes its count of online applications when available. The controller can read these diagnostics after a lost SSH reply. Raw CLI output stays on the node.

### Keep public assets available across releases on a Fleet node

Use this before switching the gateway on a managed Linux node that owns a local
stack. Prepare each release on that node and keep the verified
`preparedArtifactVolumes` entries. The gateway may mount a disabled web payload
while the API application owns the public URLs. Use the API's registered
project, stack and application for `owner` and the payload's read-only binding
for each source.

```sh
omnitron --json fleet publish-assets "$node_id" --request assets.json
```

The file lives on the CLI machine. Replace the example pins with the release
manifest and artifact SHA-256 values from preparation. Supply every file under
the bound directory's `assets/` tree, using relative names and lowercase SHA-256
digests from the reviewed build. A request can include the previous and next
releases together.

```json
{
  "owner": { "project": "site", "stack": "production", "app": "api" },
  "sources": [{
    "releaseId": "site-20261214",
    "binding": "web",
    "manifestSha256": "<64 hex digits>",
    "artifactSha256": "<64 hex digits>",
    "files": { "chunks/home-7e31.js": "<64 hex digits>" }
  }]
}
```

An operator or administrator can also call
`IOmnitronNodesService.publishStaticAssets({ nodeId, owner, sources })` on
`OmnitronNodes`. The `@omnitron-dev/omnitron/operations` entry point exports
`FleetStaticAssetRequest` and `FleetStaticAssetReceipt`. The daemon resolves the
registered connection, holds the deployment lease, checks the installed owner
and obtains fresh volume evidence with the node's installed CLI. The node must
support `stack check-release` and `stack prepare-release` with artifact volume
receipts. A verified `requires-stop` result permits asset publication while the
old gateway serves. Release selection, gateway mounts and applications stay
unchanged.

The receipt reports the pool's `manifestSha256`, total `files` and `bytes`, and
the distinct URLs `added` or `reused` by this request. A different digest at an
existing URL blocks publication. If confirmation is lost, verify the registered
node and repeat the identical request. Keep the receipt with the release review.

#### Publish from the managed Linux host

If the controller predates asset publication, an enrolled Linux administrator
can run the operation on the host itself. Open the audited terminal from the
controller with `omnitron node ssh <node>`. On that host, check that the
installed CLI lists `--local` in `omnitron fleet publish-assets --help`.
Use the same reviewed JSON file, available locally on that host.

```sh
omnitron --json fleet publish-assets --local --request assets.json
```

The Linux CLI needs this command. The running node daemon needs the existing
stack status, release check and preparation operations with verified volume
receipts. The controller can keep running its current version. Use the
administrator's default managed instance with its enrolled application account.
The host command checks the resident owner and invokes the live backend's CLI
as that account. No SSH credential or service account selector belongs in the
request. The SDK equivalent is `publishLocalAssets({ owner, sources })` from
`@omnitron-dev/omnitron/operations`.

Choose either a node ID or `--local`. Neither mode retries in the other
location. A local receipt has `nodeId: "local"`. Keep it with the terminal's
node record. A competing deployment, unresolved execution, unfinished host
operation or changed owner blocks publication. Resolve the pending operation
through its normal recovery procedure before trying again.

#### Verify a previously published local pool

Keep the original local request and successful JSON output. Pin both files'
SHA-256 digests in the same approved delivery record, together with the host
identity and the releases' verified artifact inventories. On that host run

```sh
omnitron --json fleet verify-assets --local \
  --request assets.json --request-sha256 "$approved_request_sha256" \
  --receipt publication.json --receipt-sha256 "$approved_receipt_sha256"
```

The SDK equivalent is `verifyLocalAssets({ request, requestSha256, receipt, receiptSha256 })`
from `@omnitron-dev/omnitron/operations`. Supply both JSON files as raw bytes.
The reader checks the saved manifest digest and all retained files, including
older URLs. A pending publication, changed pool, missing receipt or mismatched
inventory stops verification. This command cannot publish, prepare or recover.
Keep the deployment fence across the observation and release switch. Verify
the host, release bindings, mounted gateway and public responses separately.
The receipt alone identifies neither the original release archives nor the host.

### Prepare a remote replacement from its own release source

A controller can keep serving the registered project checkout while an administrator prepares another commit of the same project for one registered remote node. On a credential-free build machine, use the qualified checkout with its build dependencies and the canonical release store. This command evaluates the configuration in release mode and captures bootstrap infrastructure declarations. Its readers have a private home and receive synthetic values for symbolic stack bindings.

```sh
omnitron release capture-source acme prod "$release" --source "$qualified_checkout" --release-root "$producer_store" --json
```

Transfer the returned `.remote-sources/<declarations-sha256>.json` to the same relative path in the controller's release store. Supply a separate physical checkout at the manifest's exact commit. The controller can keep both on an external volume. Authenticate the declaration digest through the producer's delivery channel along with the manifest digest. A source capture is independent of the canonical release manifest. Projects whose topology depends on secret values must make their release declarations independent of those values.

```sh
omnitron stack prepare-release acme prod "$release" --source "$checkout" --release-root "$store" \
  --manifest "$manifest_sha256" --declarations "$declarations_sha256" --node-id "$node_id" --json
omnitron stack check-release acme prod "$release" --prepared "$prepared_digest" --json
omnitron stack review-host-bindings acme prod --release "$release" --node-id "$node_id" --prepared "$prepared_digest" --json
omnitron stack start acme prod --release "$release" --prepared "$prepared_digest" --infrastructure preserve --dry-run --json
```

Preparation checks the current project registration, both stack release policies, Git history, source and verified archive bytes, stable node ID, approved SSH host key and the recipient's execution runtime. Subsequent checks repeat admission. Changing the registration, source, manifest, declaration bytes or recipient invalidates the receipt. Operators can inspect an administrator's digest. The prepared source is scoped to this release and logical stack.

Deployments records each remote source preparation for the selected project and stack. Operators can see the producer's gate results even when the receiver subsequently refuses the release. Administrators can read the listed build logs. A retry creates another attempt. If the controller restarted before recording an outcome, the earlier attempt shows as interrupted.

When a Files transfer delivered the release, add `--file-transfer "$transfer_id"` to `stack prepare-release`. The controller checks the completed directory publication, its registered destination node, the release directory in the transfer plan and the SHA-256 of its manifest. The recipient's runtime then performs its own admission checks.

Files automatically overlaps writes when it sends a sealed local directory archive to a remote node. The recipient can advertise support for two 2 MiB frames in flight. Otherwise Files sends up to six 256 KiB frames. Progress counts only the contiguous bytes the recipient has synced and recorded. If a reply is lost, Files checks the same upload's journal before continuing serially. A pause drains outstanding writes. Resume uses the verified offset, and publication still requires the full archive digest and a completed directory restore.

For plain TAR transfers, Files can reuse matching data from the same member in a previous publication by the same account in the same directory. During sealing, Files records up to 256 SHA-256 digests for complete 8 MiB ranges. A recipient advertising `archiveReuseBytes` can copy a matching range locally and acknowledge it in one durable write. A mismatch leaves the cursor unchanged. Files then checks the smaller frames so it can still reuse an identical prefix. The `reusedBytes` counter includes only acknowledged local copies.

If the mesh disconnects during the initial directory check, Files marks the existing transfer as interrupted. Automatic delivery resumes that transfer after reconnection. A denied check fails before packaging begins. Check access to Files on the receiving node before resuming.

The host-binding review identifies expected units, public template hashes and the recipient. A preservation review also needs a positive observation of each resource from that recipient. For a native host service this includes the running process and service identity, executable, unit, protected configuration and storage bindings. A successful source check alone authorizes no cutover. The prepared start command supports inspection. Switching an existing deployment requires a separately verified handoff from its current owner.

### Verify an existing Monero wallet before moving a stack

A stack administrator can compare the active mainnet wallet with a ledger of previously issued deposit addresses. Supply a private JSON request on standard input.

```sh
omnitron --json stack verify-wallet-addresses acme prod < wallet-membership.json
```

| Request field | Value |
| --- | --- |
| `nodeId`, `fingerprint` | Registered source node ID and its approved SSH host fingerprint |
| `unit`, `port` | Active Linux unit (`monero-wallet-rpc.service` or `monero-walletd.service`) and its numeric RPC port |
| `userRef`, `passwordRef` | Names of the two vault references declared in the mainnet `monero-wallet-rpc` service override |
| `nonce` | A fresh 32-byte random value encoded as 64 lowercase hex characters |
| `members` | One lowercase SHA-256 per distinct issued subaddress, computed over the ASCII text `nonce + ":" + address`, with 1 to 8,192 entries |
| `lookup` | Optional `node-ledger` for checking up to 256 previously issued addresses across accounts |

For a wallet managed by Omnitron, the two references come from the service override's `secrets`. For a wallet already installed on the registered node, use `external.secrets` and declare its IP address and port in `external.host` and `external.ports.rpc`. The node checks that the Linux unit owns the listener and that the declared address is local before opening the connection.

The default query reads the materialized addresses in account zero. The controller answers the wallet's HTTP Digest challenge over the registered SSH connection. Its receipt gives the fingerprint of the primary address, the number checked and the number matched.

Use `node-ledger` when the wallet history spans accounts or a restored wallet has an incomplete address list. On the registered source, have the ledger exporter create `/run/omnitron-wallet-members-<nonce>` exclusively as a regular file owned by root with mode `0600`. Write one 95-character public mainnet subaddress per line with a final newline. Compute `members` from the same snapshot. The wallet reader accepts the file for 15 minutes and verifies every fingerprint before authentication. Remove the file after the check. For longer histories, use batches with distinct nonces. The addresses stay on the source node.

The indexed check looks up missing addresses with `get_address_index`, reproduces the full address from its account and index, and rechecks the primary address at the end. If addresses belong to other accounts, one `get_accounts` response ties their base addresses to that primary. `indexed.otherAccountMatches` counts those matches. `indexed.indexOnly` counts recognized indices beyond the wallet’s materialized addresses. These entries still require investigation. A successful CLI exit requires a full match for every supplied address. Keep the nonce and ledger observation privately with the receipt. Use the same input when comparing `indexed.matchedSetSha256` across a restoration, before enabling payouts.

### Move one stopped remote stack to its prepared recipient

#### Prepare the disabled receiver allocation

Run this while the original registered recipient still serves the stack. Keep the native `stack prepare-release` JSON receipt and its producer declarations. For a configured artifact store, the normal transfer is `omnitron release push "$RELEASE"` at the producer and `omnitron release pull "$RELEASE"` under the receiving daemon account. The prepared allocation also accepts the same verified bytes already present in that account’s canonical release store. The receiver needs a registered administrative SSH route, the serving backend and execution-owner artifact digests, a running independent Linux owner, its private daemon socket, and a working container inventory.

```sh
xec passive-allocation prepared.json producer-declarations.json \
  --expect-prepared "$PREPARED_DIGEST" --from-node "$ORIGINAL_NODE_ID" \
  --user "$RECEIVER_USER" --uid "$RECEIVER_UID" \
  --backend "$SERVING_BACKEND_ARTIFACT" --owner-artifact "$EXECUTION_OWNER_ARTIFACT" \
  > prepare-allocation.pipeline.json
omnitron pipeline check prepare-allocation.pipeline.json
omnitron pipeline save prepare-allocation.pipeline.json
```

Review and run the resulting Pipeline through the controller. It confirms the original placement and registered SSH fingerprint. The daemon UID checks the existing allocation, owner and canonical manifest. During this initial inspection, a connection reset or timeout triggers one fresh read of the complete inventory. The journal identifies the failed inventory or owner check. Once the deployment lease is acquired, an interrupted attempt requires reconciliation.

The administrative login uses the native deployment lease in `/opt/omnitron/locks` and holds its execution guard while the service UID verifies and registers the release. A missing `/opt/omnitron` is created root-owned. A missing `locks` is created root-owned at 0700. Existing lock files must be physical root-owned regular files with one link in that private directory. Only missing `artifacts` and `projects` parents are created at 0700 for the reviewed daemon UID and primary GID. A foreign owner, symlink or unsafe mode causes a refusal. Existing permissions are preserved.

The receiver verifies the complete manifest, archives, dependency closures, tree digests and owner target using the installed release SDK. It publishes a new `/opt/omnitron/projects/<project>` directory exclusively, registers it through the live daemon, and requests a native full-stop review. Its receipt includes each installed tree, the source-stack definition fingerprint, the observed owner revision, and zero handles and containers. The final controller step rechecks the original placement. A wired controller and receiver at revision `57eb4ad9` expose the necessary operations.

The generated local `deployed` stack records the logical `managedOrigin`, sets controller-owned infrastructure and requires an immutable release. Every admitted application has `enabled: false`. The empty owner may initially report phase `running` at revision zero. The source handoff and any subsequent return require their own reviewed full stops with the revision and empty physical inventory observed at that time.

On an interrupted run, inspect the Pipeline and the node's normal deployment lease. Repeat the same declaration after the previous attempt has ended and its lease has settled. An exact passive publication can complete a missing registration or verify the existing one. An occupied directory, different artifact set, enabled project, retained application handle, physical stack container or replaced publication requires reconciliation. Normal deployment writes the active configuration before starting the release. The operator can verify its data, host-service and execution-account prerequisites separately.

#### Replace a disabled allocation before selecting the receiver

Prepare the new release for the same project, logical stack and registered node. Keep the successful receiver step’s JSON receipt from the previous preparation. Run `xec passive-allocation` with the new prepared receipt and declarations, the same receiver options shown above, and `--replaces previous-allocation.json --expect-replaced "$PREVIOUS_TICKET"`. Check, save and review the emitted Pipeline. The replacement ticket binds both releases, the previous configuration and full-stop fingerprints, and the expected execution owner. If a separately approved management upgrade changed the owner ID, verify its successor with the native host inspection and pass `--expect-owner "$CURRENT_OWNER_ID"`. The backend and owner artifact arguments must identify the currently serving installation.

The receiver requires the previous registry entry at its canonical path, an empty execution and container inventory, and the previous release’s manifest and installed origins. It compares the sealed files, disabled applications, managed origin and full-stop review to the previous receipt. Under the normal deploy lease, it installs the new frozen trees and exchanges the two complete private project directories atomically on Linux. The project service rereads the original registered path and must acknowledge zero redefined handles. Its fresh managed full-stop fingerprint must match all launch paths in the newly published bytes. The receipt identifies the previous ticket, the resulting configuration, its full-stop revision and the installed trees. The deployment still has zero enabled applications.

The SSH transport sends large installation commands and their lease guards through a checksum-verified input frame. The receiver verifies the entire frame before executing the command. Application stdin, exit status and the usual treatment of diagnostic output are preserved.

If delivery loses its acknowledgement, wait for the previous lease to settle and retry the same reviewed Pipeline. The receiver verifies the two complete publications before completing the same-path reread. The previous configuration and durable acknowledgement are retained under `/opt/omnitron/projects/.passive-replacements/<replacement-ticket>/`. A changed file, foreign registration, owner change, application handle or container requires operator reconciliation. Selecting a placement and starting a release have their own admissions.

To rehearse the receiver boundary, use a disposable Linux host with its own container engine. Mount the producer release read-only under a writable release store and point `OMNITRON_HOME` at a new empty directory. Run the installed runtime's Node with `.xec/passive-allocation/linux-qualification.mjs <installed-package> <release-store> <release-id> <declarations.json> <empty-home>`. Set `PASSIVE_FIXTURE_CONTAINER_IMAGE` to a local image ID to exercise a full stop after partial container provisioning. Set `PASSIVE_ACTIVE_SMOKE=1` for a separate run that builds and starts two synthetic programs through the normal publisher and CLI. For a replacement rehearsal, also set `PASSIVE_REPLACEMENT_SMOKE=1` and supply an empty `/opt/omnitron` writable by the fixture UID inside the disposable host. The rehearsal builds two synthetic releases, obtains a fresh native stop on the replacement and checks that the normal publisher can start its synthetic programs. The producer's real applications stay disabled during release verification.

Before the maintenance window, retain the source capture, canonical release store and exact checkout on durable controller storage. Enroll both nodes with stable IDs and approved SSH host keys. Prepare the release above. At the receiver, verify each restored named volume against its data-adoption receipt and its declared mount target. A first `reconcile` creates missing containers on the declared volumes. A missing volume can be created empty by the container engine. Verify protected host configuration with its native installer, including the expected file owner, mode and content digest. The host reconciler also checks the binary, unit, activation state and data directory.

On `main` after 0.4.17, run the placement preflight while the source still serves traffic. It checks the prepared release, enrollment and current allocation through the pinned source connection. The JSON identifies both nodes, the SSH fingerprint, the registered declaration and the source execution revision. The post-stop review below issues the digest that authorizes selection.

```sh
omnitron stack select-placement acme prod --from-node "$old_id" --release "$release" --prepared "$prepared_digest" --preflight --json
```

After ordinary reviewed `stack stop` completes on the source, an administrator can review and select the replacement. Use a full stop that records the logical allocation, definition and execution revision on the recipient. A stop with `--keep-infrastructure` retains ownership and cannot be used for this handoff. Supply the registered ID even if the original single-node declaration predates stable IDs.

```sh
omnitron stack select-placement acme prod --from-node "$old_id" --release "$release" --prepared "$prepared_digest" --json
omnitron stack select-placement acme prod --from-node "$old_id" --release "$release" --prepared "$prepared_digest" --review "$placement_digest" --json
omnitron stack start acme prod --infrastructure reconcile
omnitron stack status acme prod --json
```

When the initial health wait expires, the recipient reports each container's observed state and ID. If only the first Docker probes are pending, the controller follows the same containers on the authenticated connection for up to two more minutes. During this interval Docker may mark a newly created container unhealthy while it loads its data. The controller continues observing that container only when its ID and start time match the recipient's creation record. Installation requires a successful probe and a fresh complete provisioning result. A replacement, restart, failed host service or expired wait keeps the applications stopped.

For a service that ships a `configDir`, declare the permissions its container needs in `configFileModes`, alongside `configDir`. For a preset, both fields go in its `config` block. Each key names a regular file relative to the directory. For example, `{ 'modules/reader.js': '0644', 'private.conf': '0600', 'start.sh': '0755' }` gives the worker access to its module, restricts the private file to its owner and preserves the executable entry point. Release admission checks that each declared file is tracked by Git. Remote provisioning applies the declared modes independently of the checkout's umask. Preservation compares the actual bytes and permissions on the node. Files omitted from the map retain their source permissions.

Selection rechecks the stopped owner on its enrolled connection and commits the placement to this stack’s existing target journal. The receipt binds both node identities, the confirmed stop, the release source and the journal generation. The old applications must still be stopped when the first deployment takes its lease. An accepted selection survives controller restarts. Status, stop and automatic attachment use the selected recipient. Deployment uses its verified archives and producer declarations. The registered development stack retains its own configuration. Existing cluster-managed allocations continue to require their recipient-fenced deployment adapter.

For a return to the original registration, first complete a reviewed full stop on the replacement. Run `select-placement acme prod --from-node "$new_id" --restore-registration --json`, then repeat with its `--review` digest. A return checks the original stable endpoint, SSH enrollment and clean Git commit. To deploy there, specify a release at that exact commit. Data promotion, recovery and signer custody each require their own positive evidence before enabling writers.

#### Replace a release on its selected node

After a node acknowledges a stack start, the controller reads the owner's application inventory once for the group. Each confirmed launch identifies its generation, release manifest, artifact and consumer. If a prior generation is still running with a changed release or configuration, the controller restarts that application and checks its new generation. An unavailable or incomplete observation appears as `unconfirmed` in deployment progress. Use `omnitron stack status <project> <stack> --json` to inspect each replica before retrying.

A full stop ends the previous infrastructure hold when Omnitron commits the stop receipt. A stop with `--keep-infrastructure` retains the hold. Application-only receivers can also read full-stop receipts written by older daemons. The receipt must belong to the same source stack and runtime allocation and postdate the hold. A preserved launch on such a receiver reviews the application entries. The controller owns the container review.

Use `omnitron stack diagnose PROJECT STACK` to check the enrolled receiver's start policy. The same check runs before provisioning on a returning node and before stopping the current release in the deploy dialog. Use `omnitron stack progress PROJECT STACK` for the receiver's registration result and `omnitron stack status PROJECT STACK` for current application health. The registration result distinguishes a required preservation review, changed resources, missing declarations and a lost connection. It records each start request once.

Both management backends must support the Netron method `OmnitronProject.inspectNodeStartPolicy`. The controller sends the registered source and runtime stack names over its pinned mesh connection. The receiver checks which source owns that allocation and, for preserved infrastructure, compares the saved approval with a fresh review. A receiver missing this capability leaves deployment admission pending while the current release continues serving.

When a release returns to the same node, the receiver records the Docker container IDs together with the placement and full-stop operation. It can record a new allocation during startup when Docker confirms the complete declared configuration and every ID matches a container created by that operation. If health checks time out, registration fails or the reply is lost, retry the selected release with the ordinary stack start command. The controller compares the live inventory and stopped execution generation with the receipt, then requires all container, setup and host checks to pass. A missing receipt or a changed inventory requires a fresh full-stop review and release selection.

If a standalone start lost its reply after the applications began serving, confirm that launch while the original generations are still running. Use the release ID, manifest SHA-256 and node ID from the selected deployment. Omnitron checks every running application's archive and generation against the immutable release and the enrolled node's execution owner. A successful confirmation records the launch and preserves the processes and infrastructure policy.

```sh
omnitron stack confirm-start acme prod --release "$release" --manifest "$manifest_sha256" --node-id "$selected_id"
```

Open **Deployments → Launch** to see the confirmed application generations, their health, the time of observation and earlier start requests. The Build tab lists the producer's retained logs. Launch includes paginated application output from the full stop through confirmation. If an administrator used additional Pipelines during the rollout, pass their completed run IDs with `--journal-run` to include their step output in the card. Access to each journal follows its existing Netron permission.

On `main` after 0.4.17, open **Configuration & actions → Deploy release** in the stack workspace. Choose an immutable release prepared for the selected recipient. While the current applications are still running, Console verifies their launch evidence, both release archives and migration histories, the enrolled node, and the exact scope of the stop. If the registered node declaration changed, Omnitron finds its previous fingerprint in the project's Git history. Commit the current declaration before reviewing the change.

The dialog shows the recipient, how many applications and containers will stop, and which release it verified for return. An administrator can press **Stop and deploy** once. In the CLI, review the release and confirm its digest.

```sh
omnitron stack start acme prod --release "$next_release" --dry-run --json
omnitron stack start acme prod --release "$next_release" --deployment-review "$digest" --wait-healthy 120 --json
```

With `--wait-healthy`, the CLI requires two different healthy observations of the
same application generations and checks the deployment receipt and manifest.
The timeout starts after the start reply. A timeout leaves the running services
alone. Resume observation without issuing a second start with
`omnitron stack status acme prod --deployment-review "$digest" --wait-healthy 120`.
For a local stack, use `omnitron stack status acme dev --wait-healthy 30`.

Use the `deployment.digest` from the first command. The controller records the stop, selection and start. After a disconnect, reopen the dialog and choose **Continue deployment**, or repeat the CLI confirmation with the same release and digest. The controller checks the running generations before confirming an unacknowledged start. To return, review the previous release and confirm its new digest. A partial start permits a return to the recorded previous release when the recipient accounts for every remaining process.

For a local working tree already stopped with `--keep-infrastructure`, review the
retained services, then use the returned digest to start once and wait.

```sh
omnitron stack start acme dev --working-tree --infrastructure preserve --dry-run
omnitron stack start acme dev --working-tree --infrastructure preserve --review "$digest" --wait-healthy 120
```

The CLI checks the same stop, runtime scope, review and acknowledged process
generations through two distinct healthy observations. JSON includes the prior
`stopOperationId` and `infrastructureReview`. If the reply is lost or waiting
times out, inspect `omnitron stack status acme dev --json` before any further
action. A later status describes the current processes and cannot prove a
missing start acknowledgement.

Both the deploy dialog and explicit placement changes require a migration history the candidate and return release can each preserve. `omnitron stack check-release acme prod "$next_release" --json` reports the migration paths and the reason in `migrationHistory`. Editing or removing a recorded file invalidates the candidate. An added file permits forward migration but can prevent the previous application from handling later writes. A mismatch between a release's inventory and its Git source leaves the comparison unverified. For a move from or back to the original registered working tree, the controller compares every conventionally named migration in both exact Git revisions, including workspace packages outside `apps/`.

On `main` after 0.4.18, prepare a distinct return release when the incumbent predates the candidate schema. An administrator can generate the native qualification Pipeline for the prepared releases, the application probe at its full Git commit, and an enrolled isolated QA node. Run it through the ordinary Pipeline workflow. Retain the successful run ID with the release and probe commit.

### Apply reviewed additions while retaining infrastructure

For an immutable stack on one enrolled recipient, use the
[operator procedure](../../.xec/release/migrate-release.md) and the
[data owner contract](./PRESERVED-MIGRATIONS.md). The controller can
return applications to a verified compatible release after new writes.
It keeps the existing databases, volumes and containers. Writers pause
during the change. A backup and a successful isolated rehearsal are
prerequisites. Ordinary deployments still reject incompatible history.

### Check three issued releases offline

Use the SDK to check source eligibility before reserving a QA node. The
review reads local Git objects, manifests and archives without starting an
application or connecting to a controller.

```ts
import { reviewPostWriteRecovery } from '@omnitron-dev/omnitron/recovery-review';

const review = await reviewPostWriteRecovery({
  registeredRoot,
  apps: ['api', 'worker', 'web'],
  incumbent, candidate, recovery,
});
console.log(review.kind, review.addedMigrations);
```

Each release input contains `release`, `manifestSha256`, `storeRoot` and
`sourceRoot`. Use the digest of the exact manifest bytes from issuance.
The store contains the release directory named by `release`. Supply absolute
physical paths. Each clean source checkout has the same project configuration
prefix as `registeredRoot` and is separate from the registered checkout.
Include every artifact alias in `apps`, including payload-only applications.

For nested `releaseFrom` inputs the review supports one direct producer in
the same repository. Keep all producer and consumer commits in the registered
repository, with the recorded origin and full history. Each consumer must
descend from its pinned producer. Both candidate and return must descend
from the incumbent on each side of the import. The nearest committed
`pnpm-lock.yaml` determines each workspace. The registry SDK inventory,
package manifests, migration files and declared migration programs are
checked at their own commits, including packages outside the import.

Commit `selected-release.json` beside the consumer configuration. Its fields
are `producer` (exact `release` and `manifestSha256`), `sourceCommit`,
`frameworkCommit`, `target` (`platform` and `arch`) and `nativeRevision`.
Only the verified producer reference and source commit may change between
the two otherwise equivalent registry consumers. Their native revision
and framework commit must match. Changing producer application code
between candidate and return fails with `producer-source-changed`.

For a history mismatch, the rejected promise exposes `reason` and an
`inventories` object keyed by affected role. Each comparison counts
`observed` Git files, `recorded` manifest entries, `unrecorded` Git files,
`absent` sources and `changed` checksums. The review covers the whole
workspace, including conventionally named migration files in test directories.
Moving those files later cannot repair an earlier manifest. Keep historical
evidence intact and treat any unresolved discrepancy as a refusal.

#### Reconstruct the scope of an earlier producer

`reviewHistoricalMigrationScope(request)` takes the same three pinned
inputs as `reviewPostWriteRecovery`. Use it to explain a discrepancy in a
directly imported release packed by clean Omnitron 0.4.30 at
`8632fdf3b8fd014e27e063ab5a2f1a30125ce3f7`. The packer's identity comes
from `builtWith.omnitron`. The application SDK has its own lockfile and
registry evidence. An unknown, abbreviated or dirty packer fails the check.

The comparison rebuilds the packer's list from the exact Git objects.
It includes migration files owned by the selected packages and those
under the workspace's `apps/*` convention. It also computes the complete
workspace inventory. A test filename never exempts an in-scope file.
For each role, `recorded` and `outside` count the two disjoint sets.
`outsideSha256` covers the canonical map of extra relative paths to file
digests. The method verifies migration source entries and the compiled
members of their sealed archives without executing them. Use a private
`TMPDIR` with space for one archive and its expanded payload.

An exact reconstruction can still report `migration-graph-unavailable`.
The 0.4.30 closure binds the payload and entry bytes but does not record
all transitive imports of a migration program. It cannot prove that an
extra source never contributed to the executable. A null `unresolved`
means that there were no extra files for that role. This diagnostic
compares roles independently and always returns `deploymentAuthorized: false`.
The ordinary whole-workspace and application source checks still apply.

#### Audit a captured replay locally

Use `verifyRecoveryTranscript` from the same SDK export with an independently
retained native Xec qualification request and its evidence.

```ts
import { verifyRecoveryTranscript } from '@omnitron-dev/omnitron/recovery-review';

const audit = verifyRecoveryTranscript({
  expected, priorMigrations, verifier, challenge,
  transcript, transcriptSha256, receiptSha256,
});
```

- `expected` is the exact `RecoveryQualificationExpected` sent to the worker.
  Use the committed protocol 3 policy with a protected replay record set.
  Supply the original incumbent source inventory as `priorMigrations`.
  Compiled database checksums are compared across observations.
- Supply the installed verifier digest and the original run challenge from
  the independently retained run. Pin `receiptSha256` to SHA-256 of the
  canonical JSON of its `output.data` object (protocol 2, recursive UTF-8
  key order and no whitespace). Do not derive trusted pins from the input
  being audited.
- `transcript` contains at most 6 MiB of UTF-8 JSON bytes. Its fields are
  `protocol: 1`, `receipt` (the same data object) and `observations` (ten
  ordered pairs of the original `request` and raw `observation`). Pin the
  exact bytes with `transcriptSha256`. The standard receipt carries only
  phase digests. Missing observations cannot be reconstructed from it.

The verifier checks candidate write and return retry, return write and
retry, persistence across restart and the separate interrupted migration
trial. A successful result establishes consistency of the supplied evidence
only. It does not run code, establish who executed a probe, qualify a new
application handler or authorize a deployment. A changed application still
requires a separately authorized rehearsal and a supported admission policy.

#### Capture original observations on a private QA host

For an Xec protocol 3 probe, the QA operator can provision the physical
`~/.omnitron/recovery-transcripts` directory with mode `0700` before
starting qualification. The QA user must own it, its parent and the home
directory. Neither parent may be writable by other users. Without this
directory the worker returns only the normal receipt. Earlier probe
protocols do not capture pairs.

The worker retains the ten parsed request and observation pairs in order,
reopens the incumbent from `~/.omnitron/recovery-inputs` and verifies the
transcript against the receipt before publishing it. It writes a private
mode `0600` file named `<receiptSha256>.<transcriptSha256>.json` without
replacing existing evidence. The maximum encoded size is 6 MiB. A failure
to save a requested capture fails qualification. Raw pairs stay off the
CLI and RPC responses. Treat the files as sensitive test records. Preserve
the run challenge, receipt and trusted digests independently. Use matching
controller and QA builds because the installed verifier identity now binds
the transcript verifier and canonical serializer as well.

#### Rehearse reviewed handler changes in isolation

The builder records `migrationPrograms[].graph` for supported static ESM
programs. It derives a source graph and a separate staged graph, with
package-relative names, original file hashes and import edges. The review
checks source evidence against Git and emitted modules against the frozen
archive. Each graph allows up to 256 modules, 256 KiB per file, 4 MiB
total, 1,024 edges and 512 file probes. Only explicit relative imports and
re-exports within a package are supported. Type-only syntax is stripped for
parsing when Node supports it. The original bytes are always hashed.

An unsupported graph is recorded as `null`. Older releases may omit it.
Neither qualifies for protocol 1 changed-handler rehearsal. External packages,
cross-package imports, dynamic loading and direct use of `process` fall
outside this profile. A connection factory using an SDK, environment
variables or a database driver needs additional evidence. Static graphs
alone cannot attest arbitrary runtime behavior or bundler transformations.

```ts
import { prepareHandlerRecovery, reviewHandlerRecovery } from '@omnitron-dev/omnitron/recovery-review'

const request = { registeredRoot, apps, incumbent, candidate, recovery, approval, approvalSha256 }
const plan = await prepareHandlerRecovery(request)
// The independent QA operator retains the receipt, challenge and original transcript.
const result = await reviewHandlerRecovery(request, {
  receiptSha256, transcriptSha256, transcript, challenge,
})
```

Supply the three issued inputs as for `reviewPostWriteRecovery`. An
independent reviewer supplies `approval` as at most 128 KiB of strict
UTF-8 JSON and separately pins its exact bytes with `approvalSha256`.
The document has `protocol: 1`, `project`, `stack`, `nodeId`, `probeCommit`,
the three consumer manifest digests under `incumbent`, `candidate` and
`recovery`, and a nonempty `changes` array. Each change names the consumer
`app`, an existing package-relative `file` under `src/`, and the source
file hashes `candidateSha256` and `recoverySha256`. List at most 256
changes and 64 outputs per application. An optional `sourceStamps` array
uses the same four keys with the path and exact hashes of one `asset.json`
per otherwise unchanged application. These applications must be distinct
from the changed handlers and pass the output comparison described above.

For applications imported through `releaseFrom`, both producer and
consumer Git comparisons must account for every reviewed edit.
Each changed handler needs a changed compiled counterpart under
`dist/`. All migrations must be covered by the declared program inputs.
The graphs must retain their edges and one-to-one module layout from
`src/` to `dist/`. Migration inputs, package boundaries, native revision
and static inventory remain protected.

For directly issued applications, submit the same three pinned releases
and approval using their own application names. All three must be direct
registry builds, with complete passing gates, matching execution targets,
verified Git history and an exact SDK package inventory from each committed
pnpm lock. Both the candidate and the return release must descend from
the incumbent. They must use the same SDK and preserve the same expanded
migration history. The incumbent can use a different verified registry SDK.
Mixing direct and imported applications in one rehearsal is unsupported.

The direct review compares the whole candidate and return Git trees.
Every difference must match a named handler and its two reviewed hashes.
For protocol 1, the verifier checks each changed compiled output and
compares every other archive member, including dependencies, file modes,
empty directories, links and launch metadata. Only the verified payload
digest in the closure seal can vary with those outputs. Unreviewed
generated files such as changed source maps cause a refusal. Protocol 2
requires the independently sealed esbuild evidence described below on
all three releases. An absent migration graph cannot be reconstructed
from a closure digest.

Preparation returns the pinned `verifier` and `input` for the existing
`omnitron pipeline qualify-recovery --json <verifier> <input>` worker.
An authorized Linux QA operator stages the verified objects and protocol 3
probe as described below and supplies the digest-pinned local image separately.
Neither SDK call contacts a node or runs that command. Review reopens the sources
and archives and checks the native receipt, all ten phases and both replay
pairs against the prepared inputs. Both results carry
`deploymentAuthorized: false`. The deployed post-write policy is unchanged.

#### Stage a reviewed handler rehearsal offline

Save the full result of `prepareHandlerRecovery` as UTF-8 JSON. Retain
the SHA-256 of those exact bytes independently of the transfer, along
with the original approval and its independently reviewed SHA-256.
The QA operator needs the same build, all three issued stores and clean
source checkouts, and the registered repository with the committed probe.
Commit the Xec probe at `.xec/rehearse-post-write.ts`. The policy at
`.omnitron/recovery-qualification.json` must use protocol 3 with a
digest-pinned image and a `replayRecordSet` included in `recordSets`.
Regenerate the plan whenever the verifier changes.

On the isolated QA machine, use local physical paths in `request` and
read the unchanged plan bytes into `planBytes`. The SDK requires an
explicit, existing, owner-only physical directory (mode `0700`) as
`qaHome`. Use the QA account's private home for the subsequent worker.

```ts
import { stageHandlerRecoveryInputs } from '@omnitron-dev/omnitron/recovery-review'

const receipt = await stageHandlerRecoveryInputs(request, {
  plan: planBytes, planSha256, qaHome,
})
```

The matching Linux Xec command accepts a local JSON document containing
exactly `registeredRoot`, `apps`, `incumbent`, `candidate` and `recovery`.
Each role supplies `release`, `storeRoot`, `sourceRoot` and `manifestSha256`.
Keep the original approval in its own file. Request and approval files
are limited to 128 KiB each and the plan to 512 KiB.

```sh
pnpm exec xec recovery-inputs --handler-request local-inputs.json \
  --approval approval.json --approval-sha256 "$APPROVAL_SHA256" \
  --handler-plan handler-plan.json --plan-sha256 "$PLAN_SHA256" \
  --qa-home "$HOME"
```

Both paths recheck the approval, source history, release archives,
probe and installed verifier. They reconstruct the entire plan before
writing any QA objects. The operator may use distinct stores for each
role. The only outputs under `qaHome/.omnitron` are the verified
content-addressed files in `recovery-inputs` and a private
`recovery-transcripts` directory for the worker. Repeating the operation
rechecks existing objects and refuses damaged files. A failed copy may
leave verified objects in place. Require a successful
`handler-rehearsal-staged` receipt matching both pins and the verifier
before starting the worker. The receipt always has
`deploymentAuthorized: false`.

Staging neither runs the probe nor creates a Pipeline. Use the reviewed
`verifier` and `input` from the original plan for the separate worker
invocation. Keep the challenge, native receipt and original transcript
for `reviewHandlerRecovery`. The existing `--definition`, `--source`
and `--store` options are exclusively for the controller's Pipeline.

To check this path offline from a prepared Omnitron checkout, run the
following fixture tests. They create local Git repositories, seal sample
archives, check tampering and substitute an in-memory transport for
container execution. Linux also exercises the worker's descriptor-based
reader. These tests provide no evidence for a production release.

```sh
node --test scripts/ci/recovery-inputs.test.js apps/omnitron/test/runtime/recovery-input-store.test.mjs
GIT_ALLOW_PROTOCOL=file pnpm --dir apps/omnitron exec vitest run --maxWorkers=1 \
  test/unit/handler-recovery.test.ts test/unit/esbuild-recovery.test.ts \
  test/unit/offline-recovery-review.test.ts test/integration/recovery-qualification.test.ts
```

#### Replaying a bundled bootstrap and config migrators

For new releases, the esbuild profile accepts a shared bootstrap or a
literal process module selected by the default `defineSystem` export.
After workspace preparation, `omnitron release build` checks the pinned
Git inputs of local bootstraps that declare `omnitronEsbuildRecovery`
before running the project's release gates. An unsupported runtime
reference reports the application, input kind and workspace-relative file.
An ordinary method such as `this.process(id)` does not read Node's
`process` global. A shorthand `{ process }`, a computed key `[process]`
or a call to `process.exit()` still fails the check. At packaging time
the issuer independently replays the graph again and verifies the staged
output and dependencies before writing the receipt.

Use the offline `reviewEsbuildInputs` API to check feasibility before
issuing three new releases. It reads Git objects, runs the verifier's own
compiler in memory and never executes the application, SDK imports or
drivers. Its result always has `archivesVerified: false` and
`deploymentAuthorized: false`.

```ts
import { reviewEsbuildInputs } from '@omnitron-dev/omnitron/recovery-review'

const profile = {
  bootstrap: 'src/bootstrap.ts',
  handler: { process: 'http', entry: 'src/app.module.ts' },
  externals: ['@omnitron-dev/omnitron', '@omnitron-dev/omnitron/migration', 'pg'],
}
const report = await reviewEsbuildInputs({
  repository, commit, comparisonCommit, workspace: 'workspace', directory: 'apps/server',
  ...profile, migrations: ['src/database/registry.ts'], changes: ['src/http/handler.ts'],
})
```

Use a physical Git root and full commit IDs. Omit both `comparisonCommit`
and `changes` for one revision. Use `.` for a root workspace or package.
Omit `handler` for a change bundled directly into the bootstrap. Keep
the bootstrap source fixed and declare no alternate launch. For a
separate entry, the selected process must have exactly one literal name
and the corresponding relative JavaScript module path. The external list
is the exact union for these entries and the config migrators, including
subpaths and Node builtins. Other packaged outputs must remain identical
between candidate and return.

Before issuing the incumbent, candidate and return, commit
`omnitronEsbuildRecovery` in the ESM application package.json. Copy the
fields from `profile` above and include `"protocol": 1` in that object.
Pin `devDependencies.esbuild` exactly to the verifier's version. Declare
runtime packages in `dependencies` with stable versions or three-part
caret or tilde ranges. Commit the pnpm v9 lock and a self-contained
workspace tsconfig.json. Use explicit relative TypeScript or JSON
imports inside the workspace. The recipe for all entries is
`esbuild --bundle --packages=external --platform=node --format=esm --target=node24 --outbase=src --outdir=dist`.
Declare one to sixteen config migrators with matching `src/*.ts` and
`dist/*.js` paths in the normal migration configuration. Each graph
allows 512 inputs, 1 MiB per input, 16 MiB total and 4,096 import edges.
The verifier rejects dynamic loading, ambiguous paths, unaccounted
imports and erased migration files. Config code may read named
`process.env.NAME` values. No environment values go into the receipt.

The checked builder writes `.omnitron-esbuild-recovery.json` before it
seals the payload. Use `inspectReleaseArtifact` with
`files: [{ path: '.omnitron-esbuild-recovery.json', includeContents: true }]`
and compare the file SHA-256 with the artifact's `esbuildRecoverySha256`.
The receipt records the Git graph, lock bindings, emitted bytes by hash,
runtime resolutions and compiler identity. The lock identifies the
package archives by SRI. The verifier separately hashes the installed
files and links. Repacking those files cannot prove the original archive
bytes. Review the toolchain and the complete physical dependency tree
independently. Pin their approved
digests in the approval described above, changing its protocol to 2 and
adding `esbuild: { app, toolchainSha256, dependenciesSha256 }`. Use one
consumer alias, at most 32 changed TypeScript files, the same compiler,
Node executable, platform and dependencies on all three sides. Use the
same clean stamped development build for issuance and review on 0.4.32.
Previously issued archives cannot acquire this evidence retroactively.

Preparation and final review each reconstruct all three receipts.
Each approved source file must contribute to the selected output when
individually exchanged in both directions. The combined exchange must
reproduce the other output exactly. The import graph, exports, migration
inputs and all sibling files stay protected. The existing Git, archive,
independent replay and ten-phase transcript requirements still apply.
This profile establishes build provenance. It cannot by itself prove
that application behavior is safe for a changed schema.

#### Eligibility for the native QA Pipeline

The incumbent history must be preserved, with at least one new migration
and identical resulting histories for the candidate and return. When
nothing was added, use the ordinary bidirectional history check. In the
probe, identify an imported migration by its producer's Git-relative
package directory followed by its package-relative filename. First-party
names stay relative to the build workspace.

A `source-review` result covers source eligibility only. The native QA
Pipeline still checks distinct application closures, compiled programs,
record compatibility, replay and interrupted migrations. A changed
verifier requires a fresh qualification. Existing execution-owner and
remote placement restrictions continue to apply.

For an Xec probe, commit `.xec/rehearse-post-write.ts` and a `.omnitron/recovery-qualification.json` policy with `protocol` set to `2`, the immutable QA `image` digest and the protected `recordSets`. Include the Linux Xec CLI and its frozen dependencies at `/opt/xec` in that image. Omnitron reads the probe from Git, runs it with Xec in each isolated phase, sends one JSON request on standard input and reads one JSON observation on standard output. A separate probe commit can change only the probe and its policy. Protocol 1 selects the historical Python probe.

For a single added migration, the partial scenario must interrupt the packaged migration before its transaction commits. Return the migration path and actual unsuccessful exit code in `verification.interruptedMigration`. Verify the unchanged applied history, write a witness record, then complete the migration with the return release and verify the record again.

To rehearse before delivery or while Fleet repairs the recipient, add `--issued stores.json` to `stack plan-recovery`. Supply three entries named `incumbent`, `candidate` and `recovery`. Each entry contains `storeRoot` (the controller's physical release store), `sourceRoot` (its separate, clean checkout for that release) and `manifestSha256` (the digest of the issued manifest). Use absolute directory paths. The controller binds the incumbent to its current selection, reads each archive and static asset, and checks the source trees against the registered Git project. An issuer can use a local mirror when the registered origin and commit ancestry confirm its identity. Deployment requires recipient admission for each release and rechecks the saved Pipeline run against those admissions.

```sh
omnitron stack plan-recovery acme prod "$next_release" --recovery-release "$return_release" \
  --recovery-probe "$probe_commit" --qa-node "$qa_node" > recovery-pipeline.json
omnitron stack check-release acme prod "$next_release" --recovery-release "$return_release" \
  --recovery-probe "$probe_commit" --recovery-run "$run_id" --json
```

Install the same Omnitron verifier on the controller and on a separate enrolled Linux QA node. The SSH account on QA needs `omnitron` on its command path, access to its local Docker daemon, and the reviewed QA image already present by digest. The installed Node verifier runs its fixed Docker commands through Xec. The reviewed application probe uses the Python interpreter inside that image. Stage the three issued releases and the committed probe on QA with `xec recovery-inputs --definition recovery-pipeline.json --store "$release_store" --source "$project_checkout"` under the same account. Each phase uses synthetic state and an isolated container. The pipeline calls the installed command with the verifier digest and release identities. A different verifier or an older qualification graph requires generating and admitting a fresh run.

In Console, enter the same three values under **Review recovery release**. The review identifies the incumbent, the release qualified for post-migration writes and the proof digest. In the CLI, `action` contains the exact confirmation command. After a lost acknowledgement, reopen the candidate release to read the recorded review and continue with its original inputs.

Keep the serving release running when an added migration blocks a reviewed deployment. A first release that changes which application can write requires a data owner that can identify and fence every writer, demonstrate a consistent physical return point and rehearse the candidate against an isolated copy. The data owner must durably commit the decision before it opens writes. After that decision or an ambiguous acknowledgement, returning requires a release that can handle the new data or verified reverse synchronization. A full stack stop names the supervised applications and containers. Private restoration proves specific data and volume identities. Write admission requires the data owner's separate decision. [Physical restoration](../../.xec/service-data-adopt/README.md) · [PostgreSQL write admission and recovery](../../.xec/postgres-switchover/README.md#write-admission-and-recovery)

An administrator can choose **Inspect first-write admission** in the release dialog or use the same check from the CLI.

```sh
omnitron stack check-release acme prod "$next_release" --first-write --json
omnitron stack check-release acme prod "$next_release" --first-write --verify-run "$verify_run_id" --json
```

For a selected single-node remote release, this read identifies both prepared manifests and compares the serving app set, generations and artifact hashes with the enrolled process owner. The optional run ID identifies a completed native `service-data-adopt` verification. When the source already has a full stop, the controller reopens the retained launches and checks the donor, receiver, volume generations and content against that exact stop. It rechecks the selection, releases and owner around the physical read. Inspecting a serving source leaves it running.

The JSON envelope acknowledges a completed inspection. The deployment decision is inside `data`, with `ok: false`, `writeAdmission: "withheld"` and the outstanding data-owner decisions. The CLI returns exit status 1. An authenticated closed copy yields `physical.state: "verified-closed-copy"` and the Pipeline audit records the verify run ID. Retrying the same run ID rechecks the files and PostgreSQL control identities. A failed or interrupted inspection reports `unverified`.

#### Budget for cold starts and database checkpoints

Set `startupTimeout` in milliseconds on each service that needs time to load
persistent data. The default is 120,000 ms and the Redis preset allows
1,800,000 ms. Values must be whole numbers from 1 to 86,400,000.
Set `docker.stopTimeoutSeconds` to an integer from 1 to 600 for a service that
needs time to checkpoint. Docker records this value when it creates the
container. If Docker has no explicit timeout, Omnitron gives containers with
writable volumes or bind mounts 180 seconds to stop. A process that finishes
early releases the caller immediately.

The recipient measures remaining startup time from Docker's `StartedAt`.
The controller tracks each container ID and start time, reports progress on
changes and at least every 15 seconds while observations continue, and requires
a fresh complete provisioning result before starting applications. A first
probe can report `unhealthy` while a database loads. Only a verified placement
in its initial startup window can keep waiting through this state. A restart,
a changed ID, a failed setup hook or an expired deadline prevents acceptance.
The CLI stops waiting after ten minutes without new progress. Check the
recorded operation before retrying a request with an unknown outcome.

Changing the stop timeout, or applying previously ignored PostgreSQL or Redis
command settings, can require a replacement. Inspect the dry run for affected
containers and mounts before approving a deployment.

#### Prepare private data for a candidate rehearsal

After a successful closed-copy inspection, an administrator can choose **Review private data copies** in the release dialog or run the commands below. The first command reports the receiver, candidate manifest, logical byte count, full stop, two physical volume identities, operation ID and confirmation digest. The second command reserves that operation and creates a third PostgreSQL and MinIO pair on the enrolled Linux receiver.

```sh
omnitron stack prepare-rehearsal acme prod "$next_release" --verify-run "$verify_run_id" --json
omnitron stack prepare-rehearsal acme prod "$next_release" --verify-run "$verify_run_id" \
  --operation "$operation_id" --review "$review_digest" --json
```

The receiver needs scratch capacity for both logical trees under the root-owned, mode-0700 directory `/var/lib/omnitron-release-rehearsals`. An administrator may mount a dedicated filesystem there. The supported pair uses self-contained primary PostgreSQL data and a single complete MinIO drive. The operation copies contents, ownership, ACLs, extended attributes, hard links and modification times under `<operation_id>/volumes`. The native adoption journal independently pins the scratch filesystem, operation directory and completed receipt. The receiver verifies both copied trees and reopens the closed recovery boundary before acknowledging the result. The controller records the selected owner generations, immutable candidate, physical proof and new private roots.

Closing the review before confirmation creates no data. After an interruption, submit the same operation ID and digest to resume or confirm the existing pair. An inaccessible receiver leaves the outcome unconfirmed. A used or changed published pair requires a new operation. Root administrators control retention of completed and interrupted directories by their recorded operation ID.

#### Rehearse the candidate's PostgreSQL migrations

Use the operation ID of the prepared pair and the application that owns the declared PostgreSQL migration. In the release dialog, enter **Migration application**, review the expected additions and confirm **Run reviewed migrations on private copy**. The CLI uses the same administrator RPC.

```sh
omnitron stack rehearse-migrations acme prod "$next_release" --operation "$operation_id" --app ledger --json
omnitron stack rehearse-migrations acme prod "$next_release" --operation "$operation_id" --app ledger --review "$migration_review" --json
```

The controller reopens both admitted releases, the selected application archive and closure, the retained source stop and the original verified restore. The review names the program, its immutable producer, the Node target and the complete numbered registry. This profile requires self-contained PostgreSQL 17 primary data, the bootstrap role `postgres`, an enrolled Linux receiver with the recorded Node executable and the PostgreSQL image pinned by adoption. The supported declaration is the stack-owned `postgres.databases.<app>.migrate: true` with `dist/database/migrate.js`, the public numbered migration CLI and its default one-hour budget. The initial profile supports one affected application, up to 2,048 registry entries and all additions listed in the admission's detailed history.

On the third PostgreSQL copy the receiver starts the pinned database in private Linux namespaces. It reads both public history tables through its own connection. It runs the packaged migration definitions offline, then runs the actual compiled program with `--verify`, `up` (the default) and `--verify`. The application gets a private Unix socket and a new, unprivileged SQL login with table and schema grants. The MinIO tree stays closed. Programs needing database ownership, additional services, a differently named bootstrap role or an external effect require their own execution profile.

A `verified` response includes every registry checksum, every baseline and resulting row with its original SQL timestamp, and the final filesystem generations. After a lost response use the first command or **Read migration rehearsal**. The receiver records its only run before launching the candidate. If the attempt cannot confirm completion, preserve its operation ID for inspection and prepare a new pair for another execution. A previously acknowledged result requires the same native journal and data generations. Each confirmed trial consumes its private pair.

All rehearsal states report `writeAdmission: "withheld"`. Releasing production writes still requires application-level SQL and versioned S3 checks, an enforced fence for all writers, an atomic routing and write decision and a recovery path that preserves subsequent writes.

#### Review a placement change explicitly

When the registered stack changes between releases, run `stack prepare-release` against the updated registration and keep its new digest. Use the **currently selected recipient** as `--from-node`. Supply the full Git commit whose tracked `omnitron.stacks.json` reproduces the previous registration fingerprint.

```sh
omnitron stack select-placement acme prod --from-node "$selected_id" \
  --release "$release" --prepared "$prepared_digest" --previous-declaration-commit "$previous_commit" --preflight --json
```

Version 0.4.17 supports declaration changes that preserve the registered `nodes` array. On `main` after 0.4.17, Git can also name the already selected recipient after a move. Commit that declaration first. Its single node must match the enrolled ID, host and port, and the admission for the release must match its SSH and management identities. The registered and released node settings must agree, including roles, application assignments and SSH options. A display label can differ. The receipt records both Git commits and both registration fingerprints for this change.

After a successful preflight, complete a reviewed full stop on the selected recipient. Repeat the preflight command **without** `--preflight` to obtain the placement digest. Repeat once more with `--review "$placement_digest"` to confirm. If the response is lost, retry that exact confirmation to retrieve its receipt.

New placement receipts retain the migration baseline. For an older selection awaiting its first start, Omnitron recovers the previous release from the matching reviewed deployment. For a manual selection it asks the original node to reopen the full stop and verify the installed manifest and archive of every retained application generation. Prepare that exact release on the controller for its original node with `stack prepare-release`. This also applies when the pending destination is the registered working tree. Use `stack check-release` or a placement preflight while the source remains stopped. If the original node lost its retained closures, or the previous immutable release cannot be recovered, the controller refuses to launch across the unverified change. An already activated placement continues to use its selected release.

To reuse the same prepared release after an interrupted launch, complete a new full stop and review the release again. The controller checks the stop on the selected recipient, its empty container inventory and its execution revision. After a move, the donor and receiver each have their own revision counter. The controller's placement journal orders the first full stop on the receiver.

For a prepared replacement on the same node, review the application restart and retained resources together.

```sh
omnitron stack check-release acme prod <release-id> --infrastructure preserve
```

The review names the applications that will stop and the containers that will stay up. **Application traffic is interrupted.** The returned command binds the deployment digest and `--infrastructure preserve` to the same release. It requires identical ownership, container inventory, configuration and host service invocations in both directions. Missing service receipts and migrations block this path. The receiver verifies the installed application configuration before starting it. After a lost reply, use the same review to reconcile the recorded operation. A changed generation requires a new review.

To add one independent application to a confirmed release on one recipient, first prepare both immutable sources. Keep the existing application artifacts, declarations, SDK, gateway and migration history unchanged. The new application must have its own package, no startup dependencies and no migration program. Use a receiver that supports reconciliation of a fully stopped managed stack.

```sh
omnitron stack check-release acme prod "$next" --infrastructure preserve --add-application worker
```

Check the **current**, **next** and **rollback** lists, then run the returned `stack start` command with its exact `--deployment-review` digest and `--add-application worker`. Save the digest as `expansion_review`. Returning to the original release requires a fresh review.

```sh
omnitron stack check-release acme prod "$original" --infrastructure preserve --return-expansion "$expansion_review"
```

Use the new deployment digest for that return. The receiver checks that the entire old application group has stopped, including worker pools, before retiring the extra registration. Unknown ownership, changes to retained applications, extra processes and changed migration history block the transition. Neither direction runs migrations or provisions infrastructure. Verify the application's own external effects separately before approving a return.

For a changed portal on a direct selector, prepare the incoming build through Files with `xec update stack-auto <policy> --until prepare --stage-direct-gateway`. The controller and recipient must support staged static builds and paired selection. Preparation leaves the serving link alone. Admission verifies the current generation and both immutable public trees. The selected deployment switches the link under the host lease and gateway lock before application start. A second observation with the new tree must reproduce the planned native digest. An old request cannot switch the gateway again after a return. An altered directory, an unverified legacy asset overlay or an unsupported receiver blocks admission before the stop. Provide versioned assets for open tabs separately as described in [Static assets](STATIC-ASSETS.md).

For a change to one existing Lua module, include `--stage-gateway-lua` in the first direct gateway preparation. The [retained gateway workflow](HOST-UPGRADES.md) binds both versions to the live container, verifies the mounted bytes and tracks the OpenResty worker change. A confirmed refusal before reload can return to the unchanged gateway on the same stop.

When the recipient confirms that installation failed before any application launched, the reverse review must prove the original stop, the exact failed selection and the same inventory. It binds the return to that physical stop and starts the prior release once. Missing replies and partial launches are never installation refusals. The [automatic workflow](HOST-UPGRADES.md) checks the outgoing generation again before returning an unhealthy launch.

A gateway managed by a live route selector cannot be repointed by an ordinary static deployment. Direct publication checks the installed selector helper before stopping the stack and again under the gateway lock. Retained route generations keep their portal builds through cleanup.

Runtime-only recovery uses `--infrastructure preserve`. Review the intended release and current resources before stopping applications:

```sh
omnitron stack start acme prod --release <release-id> --infrastructure preserve --dry-run --json
```

The review requires existing, running resources whose native identities and specification match the declaration. It cannot provision, recreate or restart infrastructure, run post-provision setup or framework migrations. Changed presets or unverifiable resource receipts require a separate reconcile.

In preserve mode, a healthy Docker probe can coexist with a degraded stack. For example, restarting a container keeps its ID but changes its generation. `omnitron stack status acme prod --json` lists the affected resources and reasons in `infrastructure.preservationIssues`, alongside their native health. A fresh dry run checks the current declaration, including the creation receipt for mounted configuration. Reading status or running a dry run leaves the existing approval in place.

An enabled-stack reconciler tick with no eligible launch leaves a recovery review valid. Actual configuration loads, launch attempts and retry bookkeeping invalidate recovery before they change state; a stack waiting for its retry deadline does not invalidate a review merely because its timer ran.

Infrastructure planning resolves one complete data definition: presets, application containers, overrides and mounted configuration. Local, CLI and remote paths use that same resolver. A preview does not create a resource owner, reserve ports or invalidate recovery. Applying a definition acquires ownership and rechecks native identities; conflicting container declarations are rejected before provisioning. Handoff restores the recorded definition without resolving it against a newer preset implementation.

Omnitron verifies a named Docker volume by its volume name and a bind mount by its absolute host path. For a prepared container it also checks the target path and read-only setting before publication.

After the planned runtime transition, inspect again if its owner or launch context changed, then use the current review:

```sh
omnitron stack start acme prod --release <release-id> --infrastructure preserve --review <digest>
```

Startup repeats release, environment and native-resource checks. Omitting `--review` obtains a fresh review automatically; supplying it pins the inspected digest. Application code and its own startup hooks still run. `check-release` alone does not establish infrastructure preservation.

### Versioned Linux service binaries

Stack service overrides can refer to vault entries with `{ "secret": "key" }`.
The controller resolves each referenced key once per configuration. A missing
required entry stops delivery before credentials are sent to the node. The
error lists the missing names. Use `omnitron secret list` to check them.

A bare-metal service can declare Debian packages with `apt.latest`. Host inspection reads the existing system indices. During reconciliation, an unprivileged Linux backend refreshes an empty, mode-0700 APT directory once for the operation. It uses the host's enabled sources, signing keys and pin preferences, resolves candidates from those same refreshed indices and checks the installed versions and holds in the system package database. The private refresh skips system update hooks and removes its temporary files when reconciliation finishes. Unreachable or expired indices and source settings that waive signature or validity checks block admission.

An already-current package needs no administrative action. If a package is missing or behind, the service reports the exact candidate and its repository. An administrator can review and install that version through the host's normal package-management procedure, then retry reconciliation. A backend running as root retains the system refresh, native solver preview and exact-version install.

A bare-metal service can declare `binaryRelease` in its configuration or in a network
variant. Declare the release name, version, executable names and one archive per
Linux machine architecture. Pin each archive's SHA-256 from the verified upstream
release manifest. Set `directory` to the directory containing the executables
inside the archive, or to an empty string for files at its root.

```ts
const binaryRelease = {
  name: 'indexer',
  version: '2.1.0',
  executables: ['indexer', 'indexer-cli'],
  archives: {
    x86_64: {
      url: 'https://downloads.example.org/indexer-2.1.0-linux-x86_64.tgz',
      sha256: verifiedArchiveSha256,
      directory: 'indexer-2.1.0/bin',
    },
  },
};
```

On a Linux host with Python 3.9 or later, Omnitron verifies the archive and installs
its declared regular files together under `/opt/omnitron/binaries/indexer/2.1.0`.
Reference that path in the systemd unit. A repeated installation verifies the
existing files against the publication receipt. A changed digest at the same
version requires explicit reconciliation. Data directories and service activation
use the ordinary bare-metal plan.

Administrators can inspect a prepared set of public Bitcoin Core and Monero units on a registered node while the services remain inactive. The inspection records the service identities, unit hashes and canonical config path occupancy. [Passive host binding inspection](../../.xec/host-bindings/README.md)

## Repeated application failures

For a classic development server that requires an operator to repair its inputs, set `restartPolicy: { afterExhaustion: 'manual' }` on that application. The initial restart attempts still use the configured window and backoff. Once they run out, the owner reports the crash and leaves the application available for inspection and an explicit start. The default `'retry'` policy opens another window after ten minutes. This setting also applies to application launch failures. A running bootstrap application's internal processes keep their own supervision policy.

## Source SDK development

Use a complete Omni checkout with its ordinary frozen installation. From a consumer project:

```sh
omnitron sdk init --project-dir /path/to/project
omnitron sdk dev /path/to/omni --project-dir /path/to/project --no-watch
omnitron sdk status --project-dir /path/to/project
```

`init` installs the canonical pnpm hook. `dev` follows the consumer's declared framework dependency graph and builds it through Turbo. It supports standalone Lumen or Prism consumers without adding Omnitron to their runtime dependencies. A private development lock holds the local graph; the registry application lock remains the baseline for restoration.

Changing an SDK selection retains the affected dependency directories, generated outputs and selection metadata in the development cache before writing them. At each phase the CLI reports the duration of the completed phase, total elapsed time and the size of the retained files once known. `retain` copies and checks those files. `verify` rechecks the source and records the recovery proof. Set `OMNITRON_DEV_CACHE` to the mounted development volume to keep the snapshot there. Application database backups follow their own schedule.

`sdk status` reports whether the installed SDK build is current and whether the consumer's package manifests or effective pnpm settings have changed. In JSON, `consumerProfileChanged` is `true` for a changed profile and `null` for an older selection that never recorded its inputs. A project can need a rebind while its installed build and distribution lock are both current.

To diagnose a confirmed registry launch locally, run
`omnitron --json sdk status --project-dir /path/to/project --stack dev --explain`.
Compare `checkout.revision` and `tree` with `recordedRevision` and `recordedTree` from
the original launch. A later accepted controller update may legitimately differ.
`workspace.lock` covers the lockfile bytes. `workspace.inputs` compares manifests,
workspace settings and effective pnpm layout. `sdk.imports` counts declarations
and `sdk.recordedImports` is the original count. `sdk.resolved` counts imports
whose installed manifest has the requested name and a numeric `x.y.z` version.
`sdk.version` reports that observed version when every import resolves to the
same version. A lockfile match alone cannot establish that those versions
agree with the lockfile or the reviewed release. Missing observations show as
`null` or `unavailable`.

Both status modes reject an interrupted SDK switch when the installation
record differs from the active selection, including a missing active selection.

`previous.identity` compares only the previous checkout directory. A value of
`device-changed-without-uuid` means the inode matches but the device changed
and the original record has no volume UUID. Keep the original record intact.
This read-only report always says `admission: "not-checked"`. It skips owner,
archive and full installation checks and cannot authorize a start or recovery.
Use ordinary `sdk status --stack dev` to verify the serving launch.

For a confirmed registry installation, a [local Omnitron runtime update](HOST-UPGRADES.md#registry-sdk-checks-during-a-local-runtime-update)
uses the SDK revision and tree from the original launch or the approval for
the retained stop. The consumer can have uncommitted application edits or a
later `HEAD`. Check the stack's `registrySdk` in the prepared plan. Keep its
Git objects, installed SDK, dependency inputs and clean rollback checkout
available. A runtime update leaves the consumer's source approval unchanged.

The `registeredPath` may point to a linked checkout.
The CLI resolves that boundary to the recorded physical `root` before examining SDK state
and checks the link again after the scan. Paths within the SDK state must stay physical.
For an imported local stack, the reviewed stack's `path` identifies its configuration
directory. Its `runtimeScope` must still map to that exact directory in the catalogue.
The SDK journal stays at the registered project root. A nested configuration can inherit
the installation only when its path remains inside that checkout without redirected
directories, intervening package manifests, package-manager settings, module trees
or a separate SDK selection.
The local update verifies the paths, retained stop, SDK transition, distribution
lock, release, framework and inputs before shutdown and startup. It checks the
running generations, stable watches and health again under the new owner.

The ordinary `sdk status --stack` check still verifies the consumer checkout.
It can report an unconfirmed launch after source edits even when the runtime
update succeeded. When an accepted launch approval changes, `local-auto`
uses `sdk status --stack NAME --runtime-review DIGEST` to verify that exact
approval independently of subsequent application edits. This read cannot
create or renew an approval. Use `pnpm exec xec update local-auto --status` in the
Omnitron checkout to compare the running platform with its last acceptance.
SDK selection, recovery, reconciliation and migration retain their own checks.

Once the current owner has an accepted `registrySdk`, use
[`sdk reattest`](SDK-REATTEST.md) after a fresh application-only stop and
preserve start of that stack. This command checks the exact project commit
and records an independent, status-only observation under that same owner.
Other stacks keep running. Neither the SDK installation nor the original
local update receipt changes. A retained classic application can declare
[`staticCheckoutFiles`](SDK-REATTEST.md#review-a-static-asset-change-without-stopping-applications)
for a separate checkout review of individual static assets while it serves.

Before stopping any consumers, check the exact SDK checkout that the next `sdk dev --no-watch` or reviewed `--start-stopped` will use.

```sh
omnitron --json sdk prepare /path/to/omni --project-dir /path/to/project --check
```

`data.action` and `data.reason` describe that selection. `rebind` requires a recovery snapshot, a build and a consumer installation. The profile includes each complete consumer workspace manifest, pnpm settings and the effective module layout. An edit to a package's scripts or exports can therefore require rebinding even with identical dependency lists and lockfile bytes. This comparison reads package metadata before inspecting any build output. `rebuild` also requires a snapshot and keeps the existing consumer bindings. `reuse` means the selected packages, source installation, Turbo inputs and build outputs currently qualify for reuse. `unconfirmed` gives a reason and `snapshotRequired: null` when a source pnpm hook or configuration dependency requires running project code to verify the installation. The actual selection repeats its checks under the workspace locks.

The check reads existing metadata and, when needed, build outputs. A `reuse` result returns `data.reuseDigest`. It identifies the physical project and SDK checkouts, their Git revisions, the pnpm installation directories, receipts and locks, and the verified build. After any planned checkout change, run the check again. Use the digest to require the exact observed installation for a one-shot command.

```sh
omnitron sdk dev /path/to/omni --project-dir /path/to/project --no-watch --reuse-only "$reuseDigest"
```

For a stopped stack, append `--stack dev --start-stopped --review "$launchDigest"` using its separate working-tree start review. The CLI rechecks SDK reuse under both workspace locks and again immediately before recording the start request. If the project, installation or build proof has changed, the command exits before taking a snapshot, installing, rebuilding or asking the owner to start. The `--reuse-only` option requires `--no-watch` and is exclusive with `--prepared`.

When `snapshotRequired` is true and an owner is available, `--check` also inspects other running local source stacks. A peer can keep serving from vendored or registry archives when its working lock matches Git, the pnpm receipts and resolved dependency graph agree, and its virtual store belongs to the project. Each running configuration must resolve unambiguously to that installation. Omnitron follows nested dependencies, including the private copies shipped in SDK archives. Shared paths, shadowing dependency roots and unknown bindings block selection. The writer repeats these checks and still requires the target source applications to be stopped.

If a running peer pins another pnpm version, set `OMNITRON_SDK_INSPECTION_PNPM` to the absolute path of its installed executable outside the workspace. Inspection checks the version before using it offline. The target workspace and SDK checkout still need their pinned pnpm on the writer's path.

Prepare the development selection while its applications are serving. Use the same mounted development cache for preparation and selection.

```sh
omnitron --json sdk prepare /path/to/omni --project-dir /path/to/project
omnitron sdk dev /path/to/omni --project-dir /path/to/project --no-watch --prepared "$token"
```

Check `data.projectRevision` and `data.sourceRevision` against the planned Git commits. Set `token` to the complete `data.token` and stop the affected source consumers before the second command. Preparation takes the two SDK workspace locks for inspection and writes the verified image to the cache. The active selection and recovery journal stay available. Preparation uses the installed, pinned pnpm and a Turbo dry plan. Package-manager bootstrap and installation belong to the subsequent selection.

At use, the CLI discovers the paths again, checks both physical checkout identities and Git revisions, the package and Turbo inputs, the preceding recovery receipt, and the bytes, modes and links of live and retained trees. It reads the live installation and recovery image concurrently and waits for both readers before claiming the token. A missing file, changed input, or different revision requires a fresh preparation. The atomically claimed token applies to one development selection.

Development and registry snapshots store each `node_modules` directory of at least 8 MiB in two private files. A sequential data stream holds the file contents. The index retains names, file digests, modes, times, directories and symbolic links in traversal order. Preparation budgets for both streams, verifies their digests and checks the original tree again before publishing the snapshot. Recovery checks the available space on the destination volume, authenticates each index page, restores to a private directory, and verifies the reconstructed tree before replacement.

Use a CLI that supports image format 1 to recover these snapshots. If a controller downgrade is also needed, recover the SDK first or retain the corresponding qualified CLI. Existing directory snapshots remain readable. Configure test transforms, result files and task caches outside installed dependency directories. A test that writes into an owned directory can invalidate the receipt even when the lock is unchanged.

Cancellation observed through publication of the writer's admission releases the claim and leaves a completed image available. After admission, an interrupted writer can have an unknown outcome. If the CLI process dies during admission, inspect `sdk status` before retrying. A spent token without a new journal requires another preparation. A published `prepared` journal can be recovered through `sdk recover`. A `mutating` journal without an owned-output receipt requires inspection.

Snapshot work has bounded parallelism: at most 16 file readers and four independent copies. File order, modes, symbolic links and content digests remain part of the retained proof. Every admitted writer settles before failed staging data is removed; an incomplete copy cannot authorize a build. `sdk recover` verifies the retained bytes and current ownership before restoration, preserving foreign edits and reporting an uncertain interrupted writer explicitly.

### Returning to the project's SDK

Run `omnitron sdk status` in the workspace to check the current installation. After using `sdk dev`, restore the distribution selected by the project's lockfile and `omnitron.release.frameworkInput` policy.

| SDK distribution | Command | What Omnitron verifies |
| --- | --- | --- |
| Published packages | `omnitron sdk registry` | Each direct framework import resolves to its locked npm archive, version and SHA-512 in pnpm's installation receipt. |
| Committed archives | `omnitron sdk vendored` | The lockfile and each working archive match the project commit. Omnitron checks the SHA-512, pnpm's installed package and peer snapshots, and the files of each installed framework package reachable from the workspace. |

Both commands accept `--project-dir` and `--stack`. Stop consumers before changing an active selection. The CLI retains the previous installation and verifies the restored distribution before closing the dev profile. Ordinary `pnpm run` commands then use the restored SDK. Use `sdk recover` to restore the retained files after an interrupted transition.

For committed archives, `sdk status` reports `mode: "vendored"` and the consumer's `projectCommit`. When the packages record an upstream revision, it also reports `frameworkCommit`. A workspace can use just the SDK packages it needs. The native application release build separately reproduces its archives with `--omni-commit`.

Inspection uses the project's pinned pnpm to check frozen importers, overrides, relative dependencies and application patch hashes offline. It reads patch paths from the effective pnpm configuration and verifies the lock in a temporary workspace, preserving comments and formatting in the project's copy. Install scripts and custom manifest hooks stay disabled during inspection. Run a normal pnpm installation to establish a missing registry application lock. The package-manager bootstrap record alone cannot establish a distribution.

`--no-watch` checks the selected installation, Turbo inputs and output hashes under both workspace locks. If they match the saved build, the command can finish while applications are serving. It keeps their existing receipts and the recovery snapshot. If an install or rebuild is needed, stop the affected source stacks first. Omnitron retains a recovery snapshot before changing shared dependencies or outputs.

During a switch, the CLI reports how long it spends reading the initial state, copying and checking the saved files, and verifying that the source still matches. It reads independent output trees in bounded parallel batches and keeps their original order in the recovery record.

In watch mode the SDK rebuilds changed packages. With `--stack dev`, Omnitron records the owner's receipt for each watched application that uses the changed SDK. An application such as a Vite server can declare `watch: false` and manage its own reloads. The CLI checks each binding against the stack declaration and reports applications that manage their own reloads separately.

For a running development application, the execution owner reads the bootstrap declaration and prepares all process bundles before stopping the serving generation. A missing module or failed build leaves the current PID, executables and watch registration in place. Save the corrected dependency or create the missing file to trigger another build. The replacement uses the prepared files without a second compilation. Classic TypeScript entries follow the same compile-before-stop rule. For classic JavaScript, Node checks the entry file's syntax. These checks do not predict runtime failures such as a refused database connection after launch.

The first watched build uses the output of the watcher itself. Later builds keep unchanged files in place. A static package import that cannot resolve in the worker prevents publication. Installing the missing package can trigger recovery on its own. A save that races with declaration capture schedules another read, while a persistent syntax error waits for a source change.

`omnitron reload <app>` replaces supervised children one at a time. If a replacement fails, changes identity during its health check or fails to report healthy within 30 seconds, the command stops before touching the next child. Inspect the failed child and its external side effects before retrying. A single listener can be unavailable during replacement. Classic applications and `reload all` use restart.

`omnitron --json watch status <app>` reports the serving process and the most recent source observation separately. `online` can remain true while `build.state` is `failed`. The worker keeps serving the accepted version. `pending` includes the delay between a file event and a rebuild, queued work and activation. `stable` confirms the latest observed work for the current generation. The owner numbers attempts locally. Compare `build.attempt` and `build.accepted` only within that owner and registration. Zero means the owner has yet to confirm an output for this subscription. A missing build observation gives no evidence of stability. Readiness probes still determine whether the application can serve traffic.

To defer even successful edits, suspend the application's existing owner registration. Use the full name reported by the owner.

```sh
omnitron --json watch status example/dev/worker
omnitron --json watch suspend example/dev/worker
omnitron --json watch resume example/dev/worker <receipt-id>
```

Suspension drains that application's filesystem or esbuild watcher and revokes queued source-triggered restarts. A lifecycle transition already in progress must settle first. A completed receipt records the exact generation, definition revision, watch directory and mechanism. Its latest phase can be read by name after a lost reply or a backend handoff. Resuming requires the same resident owner, binding and a watch policy that still permits the application. A new generation or definition supersedes the receipt. An unconfirmed phase requires inspection before further work.

Resuming a native watch observes subsequent file events. Resuming an esbuild watch compiles the current source as its baseline and arms subsequent rebuild notifications. The running process continues serving its existing generation. Use a separately reviewed application action to activate code edited during the pause. Other watches, the project declaration and SDK selection keep their existing policies. This control requires the owner's `sourceWatchSuspension@1` capability. An older resident owner requires a reviewed owner transition to acquire it.

The watcher uses Xec's polling API once per second over Turbo's task directories and declared shared input locations. This includes package-local generators and the first files added inside declared input glob directories. Dependency directories, build outputs and ignored artifacts are excluded unless Turbo explicitly declares them as inputs. File events trigger a debounced Turbo comparison; only changed task hashes are rebuilt, and idle polling does not launch Turbo. Watch roots must exist inside the SDK checkout; unsupported external or unbounded global patterns fail explicitly. Edits are coalesced, builds are serialized, and changes arriving during a build remain queued. A build whose inputs changed before completion cannot confirm application readiness; the queued edit is rebuilt. Successful completion is reported after application receipts and RPC cleanup settle. Interrupting the command closes its observers. The watcher is a foreground CLI process: the daemon does not supervise or restore it after the CLI exits. This requires `@xec-sh/loader` 0.12.0 or newer.

Keep the consumer's `node_modules` directory physical. Standard pnpm `virtualStoreDir` configuration can place the store on another disk; a symlink replacing the entire directory is refused. Initial selection and registry restoration must satisfy the lifecycle and dependency admission checks. SDK selection does not activate a deployed release.

After a confirmed `stack stop --keep-infrastructure`, the SDK can start the local working tree and keep watching it.

```sh
omnitron stack start acme dev --working-tree --dry-run --infrastructure preserve
omnitron sdk dev /path/to/omni --project-dir /path/to/acme --stack dev --start-stopped --review "$digest"
```

Set `digest` to the digest from the first command. The second verifies the selected SDK, checks the stopped applications and retained infrastructure, and sends one start request for that stop ID. With an unchanged, complete build checkpoint, it checks the selected dependency installation, Turbo inputs and output hashes under both workspace locks and skips another recovery snapshot and build. Missing or stale build evidence follows the ordinary retained snapshot and rebuild path; ownership failures and changes during admission refuse the launch. Build-only use remains available with `sdk dev --no-watch`.

The first owner generations become the receipts for those SDK outputs. Reuse preserves the existing recovery snapshot and never treats build readiness as application readiness. Inputs and outputs are checked again before the one start request and before recording its generations. If the reply is lost, the CLI reports the observed stack state and leaves the SDK receipts unconfirmed; it does not retry the start or fall back to a rebuild. On a confirmed start, the watcher handles later source edits. Add `--no-watch` for a single reviewed start.

The file selection commits before the start request. A partial start or an unavailable owner therefore leaves the verified SDK in place; it cannot trigger automatic restoration underneath running applications. The durable attempt records the reviewed stop, selected SDK, build proof and, when received, the owner's successful reply with its exact generations. `omnitron sdk reconcile --project-dir /path/to/project --stack dev --check` only reads that evidence and the current owner observation. If it reports `reconcilable: true`, run the same command without `--check` to record the unchanged, acknowledged generations. Reconciliation never starts, restarts, installs or builds anything.

A missing reply remains `unconfirmed`, even if processes later appear online. Legacy attempts retain their original stop ID and explicitly report that the launch proof is missing; reconciliation does not invent it. Inspect the stack and owner before agreeing a recovery. `sdk recover` still requires stopped consumers and verifies its retained bytes; after a confirmed start it also preserves recovery ownership of SDK-written application receipts. No start is repeated for the same stop ID.

If a `recoverable` selection contains valid current files but its former SDK dependencies have changed, restoring that former installation is refused. Review the current state with `omnitron sdk adopt --project-dir /path/to/project --stack dev --check`. This independently verifies the selected profile, frozen installation, imports and complete current build proof; it cannot repair missing evidence. After stopping the affected source consumers, pass its exact digest with `--review DIGEST`. Admission holds both workspace locks, checks SDK mutation authority and revalidates the graph. It archives the original journal and start-attempt bytes and records `superseded`, with the old launch still `unconfirmed`. It does not restore dependencies, rebuild or send a start request. An interrupted writer or restoration cannot use this path.

Current-state admission retires restoration through the former receipt; that receipt, its snapshot and guards remain in history. The next ordinary `sdk dev` selection retains a fresh before-image of the verified current installation before writing anything. A rejected or interrupted admission preserves the current files. If its reply was lost after the atomic receipt write, observing/repeating the same reviewed admission revalidates that state and never replays an application start. Changing source, dependencies, build proof or launch-attempt evidence requires a new review. The new operation's rollback must be qualified against that newly retained installation, not an obsolete mutable SDK.

Each completed SDK build binds its output hashes to Turbo's declared input graph, Turbo version and Node runtime. Input hashes must match before and after the build and when its checkpoint is saved. Filtered rebuilds retain the proofs for untouched packages. Shared root TypeScript configuration and the compiler script are declared in `turbo.json`, so the build cache and SDK readiness use the same inputs. This is a development freshness check, not an immutable production source attestation; build inputs and environment variables must be declared correctly in Turbo.

Run `omnitron sdk status --project-dir /path/to/project --stack dev` to compare those inputs, current outputs and owner generations with the last build. Without `--stack`, status still verifies build freshness. Inspection runs Turbo's dry plan only: it never builds, installs dependencies or restarts applications. Changed inputs or a checkpoint without input proof fail explicitly and require `sdk dev`. A successful `build.status: "current"` describes the installed build. With `--stack`, status also identifies each confirmed application, explicit opt-out, inactive and unaffected application. Use `sdk prepare [SDK_CHECKOUT] --check` to determine whether the next selection needs a snapshot.

If an operator suspends a source watcher, stack status lists the application under `suspended` after verifying the owner's suspension receipt, current generation and matching SDK build receipt. Source refresh requires the watcher to be active again.

Titan bootstrap workers can inject `RUNTIME_CONTEXT` from `@omnitron-dev/omnitron/runtime`.
For a working-tree bundle produced by Omnitron, `development` records the generated worker's
project-relative filename, SHA-256 and observation time. The adapter observes the file across
its ESM import and rejects replacements or edits during that interval. Installed identity stays
`unavailable`. External imports and process memory lie outside this measurement. Consumers
that require reproducible release data should require `state: 'verified'` and the producer identity.

## Preparing rollback before a registry SDK update

Keep a clean copy of the current project at its exact revision, the two verified
Xec release directories and a separate, committed checkout of the tested next
tree. Keep the same project-owned installation, pnpm configuration and
`OMNITRON_DEV_CACHE` through the whole operation. While applications are online,
run the following from the registered project.

```sh
omnitron sdk registry --stack dev --previous "$PREVIOUS" \
  --previous-registry-artifacts "$OLD_RELEASE" --registry-artifacts "$NEXT_RELEASE" \
  --prepare "$CANDIDATE"
```

Before saving the snapshot, `--prepare` checks that other running local projects
have independent SDK bindings. If a peer pins a different pnpm, set
`OMNITRON_SDK_INSPECTION_PNPM` to the absolute path of its installed executable
outside the peer workspace. Keep that setting for `--check` and `--review`,
which repeat the checks. The writer still uses the target's pinned pnpm on `PATH`.

Keep the returned token privately. Preparation only retains the rollback files.
The owner must still confirm an application-only stop with preserved infrastructure.
After that stop, commit the tested inputs in the project. Its Git tree must match
the candidate exactly. Check and apply from the same directory.

```sh
omnitron sdk registry --stack dev --start-stopped --previous "$PREVIOUS" \
  --previous-registry-artifacts "$OLD_RELEASE" --registry-artifacts "$NEXT_RELEASE" \
  --prepared "$TOKEN" --check
omnitron sdk registry --stack dev --start-stopped --previous "$PREVIOUS" \
  --previous-registry-artifacts "$OLD_RELEASE" --registry-artifacts "$NEXT_RELEASE" \
  --prepared "$TOKEN" --review "$DIGEST"
```

Use the digest from the check. A different generation, checkout, launch receipt
or archive invalidates the review. Apply verifies both saved and installed bytes
before claiming the snapshot once. A confirmed install or readiness failure can
restore the previous dependencies with applications stopped. Git changes and
database migrations remain separate. For uncertain launch results, inspect
`sdk status` and `sdk reconcile --stack dev --check` before any further action.

### Retaining a previously patched registry installation for rollback

The first scoped registry transition can retain one exact, committed
`@omnitron-dev/prism@x.y.z` patch when there is no prior SDK launch receipt.
Use the two-step `--prepare` and `--prepared --start-stopped` workflow above.
The serving and previous checkouts must start clean at the same revision.
Keep the patch in `patches/`, referenced by `pnpm-workspace.yaml` and pinned
by SHA-256 in the lock and every affected snapshot.

Preparation verifies every installed framework file against the previous
release archives. It replays only exact text replacements in existing
`dist/` JavaScript and declaration files in memory. It rejects offsets,
renames, mode changes, extra files and any unaccounted difference. Review
`plan.before.rollbackPatch` in the check result, including the Git blob,
patch digest and original and resulting hashes of each affected file.
Approve the complete plan digest only after checking these changes.

The candidate must use a different unmodified framework release. Publication,
ordinary installation and the candidate verifier still reject local framework
patches. Keep the previous Git revision and verified archives available until
the switch and any recovery finish. Restoring dependencies does not restore
the project's Git checkout.

### Replacing a registry SDK after a proof volume was remounted

New APFS receipts bind the volume UUID and directory inode. Older receipts
bind the original device number and inode. A new device number with the same
inode cannot prove the former volume's identity. Keep the old receipts and
archives intact. Matching files alone cannot authorize reattestation or
restoration through the old receipt.

When only the former proof checkout has this problem, a confirmed registry
consumer can move to a **different** verified distribution. Keep the retired
checkout, its coordination directory and all original evidence available.
Resolve any outstanding selection first. Budget space for the full installed
trees in the development cache.

1. From the registered project, use `sdk status --stack dev --explain` to
   identify `previous.identity: device-changed-without-uuid`. This is a
   diagnostic. The original recovery command still rejects that receipt.
2. Use a separate physical `PREVIOUS` checkout of the **current** clean
   project commit on an identifiable APFS volume. Keep both verified Xec
   release directories and the separate tested `CANDIDATE` checkout. Run
   the registry `--prepare` command above before editing any inputs. It
   checks the old launch, workspace, parent identities, guards and installed
   bytes, then retains a separate rollback image bound to the new checkout.
   The retired checkout remains read-only. Keep the returned token private.
3. Obtain a new confirmed application-only stop with infrastructure
   preserved. A project input writer can now call the function below while
   holding the existing consumer SDK workspace lock. Use physical absolute
   paths. Check the returned stop, transition and two lock digests against
   the intended change. Reject a mismatch or any error before editing.
4. Commit the exact tested inputs, then run the two registry commands above
   with `--prepared "$TOKEN"`. Review the new digest before applying.
   The claim remains single use. A changed launch, candidate, output,
   previous directory, parent or archive invalidates the review.

```js
// From the matching Omnitron distribution's bin/sdk.js
const evidence = await verifyPreparedRegistryInputs(projectDirectory, {
  stack: 'dev', previous, candidate, previousArtifacts, registryArtifacts, token,
})
// evidence carries root, stack, stop, transition, currentLock and nextLock
```

The check can be repeated under the lock. It verifies the saved copy and
current outputs without claiming the token or changing launch authority.
It does not authorize restoring the older image, reusing a consumer's
previous approval or accepting an application-only revision. The writer
must still guard its own edits and commit. See [SDK reattestation](SDK-REATTEST.md)
for an unchanged installation after a fresh preserve start.

If the new inputs are already committed after a confirmed stop, the direct
registry check and review without `--prepared` can still retain the consumer
under the original launch fence. They require an independent checkout and
verified releases. After a confirmed rollback, restore the matching Git inputs
separately and check `sdk status` before reviewing a new start. Restoration
alone does not confirm a launch.

## Pipelines pinned to releases

A pipeline step with `kind: 'release'` binds a registered project, stack, application, immutable producer artifact and package-relative JavaScript entry. It uses the verified resident owner's Node, rather than storing an installation directory or generated shell command in the definition. A new owner installation can therefore preserve the pipeline's identity and history.

`omnitron pipeline check` validates a local JSON definition, including dependency
names and cycles, using the same Xec graph rules as the server. Its JSON receipt
lists the steps, dependencies and SHA-256 of the file. Keep this receipt when
reviewing generated workflows. Runtime authorization, artifact identity and target
availability are checked when preparing or starting the operation. [Reviewing generated workflows](../../tests/verification/ASSURANCE.md#from-a-generated-graph-to-an-operator-receipt)

```sh
omnitron pipeline check publication.json --json
omnitron pipeline save publication.json
omnitron pipeline run <pipeline-id>
omnitron pipeline run <pipeline-id> --expected-revision <saved-revision> --prepare --run-id <uuid-v4> --json
omnitron pipeline start <run-id> --expected-digest <review-digest>
omnitron pipeline status <run-id> --output
omnitron pipeline reconcile <run-id> --json
omnitron pipeline resume <run-id> --expected-digest <recovery-digest> --params-file parameters.json
omnitron pipeline save publication.json --id <pipeline-id> --expected-revision <sha256>
```

For automation, keep the definition ID and revision returned by `save` and choose a run ID before submission. With these values, `run --prepare` submits the reviewed definition directly. The daemon records the run before any step starts. If the preparation reply times out or the transport disconnects, the CLI reconnects once with the same run ID, revision and parameters. A second lost reply includes the original run ID for inspection. After a lost start reply, use `pipeline status <run-id>` to see whether execution began.

If the journal becomes unavailable as a run finishes, the serving daemon retains the outcome in memory. Once storage recovers, checking status, listing runs or reconciling the original run saves the result for that execution. Each attempt has a unique journal identity, so a late write preserves a newer attempt. If the daemon restarts first, recovery uses the last durable checkpoint.

The public `PipelineDef` contract is exported from `@omnitron-dev/omnitron/dto/services`; `verifyInstalledRuntime` from `/runtime` supplies a verified caller's producer identity. Console's JSON editor preserves release targets and arguments. Entries must belong to the admitted closure, arguments are literal arrays, and output belongs outside the immutable installation.

`prepareRun` persists the request before execution; `startRun` admits its exact
review digest and parameters. CLI, Console and MCP use these same Titan/Netron
methods. Retain the caller-generated run UUID before dispatch. Repeating the
request returns its recorded outcome instead of launching another process.
Parameters must be supplied again at start; only a private keyed commitment and
their names are stored. An edited definition requires a new review.

Waiting requests survive restart without occupying workers. Each registered
release project can occupy two of the daemon's eight run slots; unscoped scripts
share a separate two-slot budget. These are admission limits, not tenant isolation
or a distributed fair scheduler. A capacity rejection leaves the same request
available for later admission. Cancel waiting requests without starting them.

### Cancelling a pipeline run

Use `omnitron pipeline cancel <run-id>` to request cancellation, then check
`omnitron pipeline status <run-id>` with the same ID, including after a lost
reply. A successful cancel reply means the controller handled the request.
The run may already have finished. `cancelling` and `cancelled` describe the
controller's run record. A remote command can keep running after either status
appears. Cancellation does not undo writes. The controller records
`remoteOutcome: "unconfirmed"` before dispatch. If a step still has this
value when the run ends, the run becomes `interrupted`. Check the step on
the node. An older controller may omit this field even if the step reached
the node.

Before retrying or cleaning up, check the process and its result on the
remote node. For a file copy, verify that the writer has finished and check
the destination against the expected contents. If you cannot confirm the
outcome, retain the run ID and avoid repeating the operation. Deployment
reconciliation cannot establish the outcome of an arbitrary shell command.

For a targeted Xec script, `completed` describes the script's own exit.
If the script handles a failure from a nested operation, verify that
operation using its own receipt before treating it as complete.

### Run history and recovery

`OmnitronPipelines.listWorkspace({ project, stack?, limit? })` returns matching
definitions and recent run summaries for Console and SDK clients. It resolves
imported stack names through the project catalogue and applies the run limit
after matching the admitted graph. Controller-wide listings also include
unscoped scripts and receipts from before project attribution was recorded.

If a reply is lost, inspect the same run ID or repeat `start` with the same
digest and parameters. A durable completed receipt is recoverable across daemon
restart. `resume` continues the saved definition's remaining graph: confirmed
steps are retained, never-dispatched steps run through Xec, and uncertain commands
block continuation. It requires the current recovery digest and original parameters;
editing the definition does not alter this pinned graph. This does not resume an
arbitrary script midway or guarantee exactly-once business effects. Deduplication lasts
while the run history is retained. Deleting a definition and its terminal history
also removes these receipts.

Admission rechecks the installed payload, release selection, registration, runtime, owner authority and environment before each Xec attempt. It does not install dependencies, prepare missing releases, provision infrastructure or select another owner. Remote release targets are not supported. Runtime loader overrides are refused; native library paths are bounded by the verified closure.

For a remote deployment, `kind: 'deploy'` instead calls the existing ProjectService
stack lifecycle with an exact release ID, manifest digest and infrastructure
preservation review. It has no shell override or automatic retry. `reconcile`
reads fresh node-qualified launch receipts for every expected application and
replica, including consumer identity for imported artifacts. Its `observed-target`
evidence proves the desired launch state is present, not that this request caused
it. Missing, modified and unreachable receipts remain unconfirmed. Cancellation
stops later graph steps and waits for an already dispatched native operation to
settle; it does not claim to reverse or abort that remote deployment.

Xec owns output, retries, timeouts and cancellation. If effects may have started but execution or durable completion cannot be confirmed, the attempt becomes `unconfirmed` and automatic replay is refused. Restart recovery marks unfinished attempts conservatively and does not promise exactly-once execution. Existing callers that compare physical executable paths need an explicitly reviewed definition update to use this contract.

## Scheduled database backups

The daemon loads `backups.scheduledDatabaseExclusions` from its `config.json` at startup. Each entry names one `project/stack/database` or all PostgreSQL databases in one `project/stack`. For example, the following policy keeps the development cache database available for manual backup while other databases continue to follow their schedules.

```json
{
  "backups": {
    "scheduledDatabaseExclusions": ["catalog/dev/cache"]
  }
}
```

An omitted or empty list includes all eligible databases. The policy applies to scheduled `all`, `full` and individual database passes, including older schedules saved under a bare database name. A bare name shared by multiple stacks still requires an explicit target. `omnitron backup schedules --json` reports the loaded policy, affected databases and the last pass's exclusions. The schedule keeps its configured interval even when every database is excluded.

Run `omnitron backup create catalog/dev/cache` for a manual dump or `omnitron backup restore <id>` to restore an archive to its recorded origin. Scheduled retention preserves existing archives of excluded databases, including legacy archives whose recorded origin could match an exclusion. Other databases retain their normal rotation. Scheduled full passes also report outcomes for the control plane, daemon state and declared non-database resources. Runtime handoff and recovery retain their own admission checks.

For a single database, `omnitron backup create <project>/<stack>/<database>` prints the operation UUID before submitting the dump. If the RPC reply is lost, the CLI reads that same backup operation. It follows an in-progress receipt for up to the configured database transfer timeout. A successful receipt reports the archive UUID and size. If the outcome is still unconfirmed or you interrupt the CLI, inspect it with `omnitron --json backup operations <uuid>` before requesting another dump.

That command also works after a cold controller or process-owner restart for an independently owned local stack stopped with `--keep-infrastructure`. For an imported stack configuration, use the project and stack from `runtimeScope` in `omnitron --json stack status <project> <stack>`, followed by the exact database name. The same status shows `stopOperation.retainedDatabaseSha256` when the stop recorded the project registration, the owner's stopped revision, the PostgreSQL database list and every retained container's full native ID in its digest. Before creating the backup operation, Omnitron checks the receipt against the current declarations and running containers. The dump uses the verified PostgreSQL container's network and the applications stay stopped.

An older stop receipt can lack this identity. While the original infrastructure owner is available, take the manual backup or complete a fresh application-only stop with this version. If the owner has already restarted, obtaining a new receipt requires a separately authorized preservation start followed by a new `--keep-infrastructure` stop.

`backups.databaseTimeoutMs` defaults to 1,800,000 ms per PostgreSQL dump or restore. It covers file preparation, the stream and durable archive publication. A growing archive uses the same deadline. Target lookup precedes the transfer. Executor settlement, file cleanup and receipt writes can extend total elapsed time. `omnitron backup schedules` shows the effective limit and the last scheduled pass, including the tool, phase and archive bytes at expiry. For a gzip dump these are compressed bytes. PostgreSQL's COPY counter measures data sent by the server.

`omnitron --json backup operations <uuid>` reports the outcome in `state` and its cause in `code`. A confirmed deadline produces `failed / BACKUP_DEADLINE_EXCEEDED`. An explicit cancellation that settles produces `cancelled / BACKUP_CANCELLED`. If Docker settlement is lost after expiry, the operation keeps `unknown / BACKUP_DEADLINE_EXCEEDED` and its execution claim. A lost execution result without evidence of deadline expiry reports `BACKUP_EXECUTION_UNCONFIRMED`. Reconciliation uses the exact recorded execution resource. Once absence or termination is confirmed, the earlier deadline remains in the failed receipt.

An archive stream or preparation error reports `BACKUP_ARCHIVE_IO_FAILED`. A publication error reports `BACKUP_PUBLICATION_UNCONFIRMED`, including when the final file already exists. `BACKUP_INDEX_UNCONFIRMED` means the archive was published and its index entry needs inspection. The daemon's transfer diagnostic includes the operation UUID, phase and measured archive bytes when available. Only a successful receipt certifies the archive ID and size. On earlier releases, `failed / BACKUP_FAILED` covers several causes, so consult the matching scheduled pass or daemon error.

`omnitron --json backup list` returns the archive records in `data.backups`, with full restore IDs, and the schedule outcomes and stack coverage in `data.status`. When the archive index is available but coverage cannot be read, the command exits with code 1 and includes the archive records under `backups` in the `BACKUP_STATUS_UNAVAILABLE` error.

### Object storage recovery

`omnitron backup artifact storage-objects --project catalog --stack dev --bucket uploads` exports the current body of each object. The archive record and full-pass result expose `coverage: "current-object-bodies"`, including for previously created archives. Use this format to transfer file contents. It omits HTTP metadata, historical versions, delete markers and the identity of objects referred to by application records.

A full pass reports a failed storage entry for a bucket with enabled or suspended versioning. Restoration checks the destination before issuing a write. To preserve historical object URLs and downloads tied to an ETag, capture the stopped MinIO volume and the corresponding application database at a common write boundary. Exercise the application's existing download links and a subsequent upload on the restored copy.

## Logs and operations

### Inspect PostgreSQL storage

Run `omnitron --json metrics --local-postgres-waits` with the controller's
PostgreSQL profile. This read-only command reports the whole database size
in `data.postgres.databaseBytes` and a breakdown for `metrics_samples`, `logs`
and `sync_ingested` in `data.postgres.relations`. Each total includes data
(including TOAST and table maps) and indexes. Byte counts are decimal strings.
Unavailable sizes appear as `null` in JSON or `n/r` in the table. The
controller measures the three relations first. If the database-wide size
check times out, the individual table and index sizes remain available.
If the relation query itself fails, the broader check is skipped.

Compare successive readings with the insert, delete and vacuum counters.
Space available for reuse inside a table still counts toward its size.
The PostgreSQL volume can also hold WAL and other databases. The command
reads catalog and file sizes without scanning application records.

### Reset stored metrics or logs

An administrator can open **Metrics → Reset history** or **Logs → Reset history** on a PostgreSQL controller. Choose metrics, logs or both. Check the controller, database and table sizes, then type the requested phrase and select the delete action. This permanently clears the selected history for **all projects and time periods**, including synchronized copies. Screen filters do not narrow the operation.

The CLI previews the same operation by default. Choose `metrics`, `logs` or `both` and keep the same scope throughout.

```sh
omnitron telemetry reset --scope both --dry-run
omnitron telemetry reset --scope both --review <review-uuid>
```

The preview expires in two minutes and is bound to the administrator, session, controller and reviewed tables. Each confirmation can be used once. The controller locks only the selected history tables for reset and records `telemetry.reset` in the same transaction. If the tables are busy, their identity changes or the audit write fails, the reset fails without clearing history.

If the reply is lost, choose **Check audit record** or use the original review ID to look up the committed result. Do not issue a second reset. A missing receipt means the outcome is still unknown.

```sh
omnitron telemetry reset --scope both --receipt <review-uuid>
```

The displayed sizes include table indexes. It can take longer for a virtual disk to release space on the host. This operation preserves audit records, synchronization receipts, log files, backups and remote databases. Ingestion continues, so queued entries and new samples can appear immediately.

### Storage hardware alerts

On Linux, **Linux storage degraded** opens a critical alert when the kernel reports a failed NVMe controller, a zero-capacity NVMe namespace or a degraded software RAID array. The alert can fire while applications are serving and filesystems still have space. The daemon samples its own host through sysfs on the monitoring interval.

Open **Alerts** for the incident. In **System → Storage**, select the affected host to see the device names, controller states and RAID member counts alongside mounted filesystem usage. The CLI reads the same snapshot with `omnitron system` or `omnitron system --node <node-id>`. Use `omnitron --json system --node <node-id>` for automation. An older daemon reports filesystem capacity only.

Repeated readings update the open incident. A lost reading keeps it open. After a repair, Omnitron looks for positive evidence that the affected devices or their redundant mirrors have recovered. The originating node delivers critical transitions through the configured `monitoring.alertSink`. Update the controller before its mesh nodes so their incidents can also appear in the controller's **Alerts**.

### Check whether replication is catching up

Open **Nodes** in Console or run `omnitron stack status <project> <stack>`. For each connected node the controller compares authenticated heartbeat observations over the last 1–15 minutes. An increasing queue can still have recent acknowledgements. For example, 22 entries/s arriving and 11 entries/s committed adds about 660 pending entries per minute if no other records leave the queue.

The committed rate counts durable receipts. Evictions, rejected entries and unverified releases appear separately. A negative queue change alone cannot establish delivery. The controller starts a new interval after a reconnect, a source epoch change or inconsistent counters. Until it has a full minute of observations, the node details page can show the source's 60-second release rate instead. This rate includes releases without a durable receipt.

For completed pulls, compare `readMs`, `ingestMs` and `ackMs` in `Sync data pulled from slave`. Count cancelled pages separately. A PostgreSQL cancellation (`57014`) leaves the page pending and reduces the next request. If ingestion still occupies a heartbeat and takes longer than the source round trips, the controller keeps the reduced size. It can increase again when a full page is confirmed and the pressure subsides.

For pages consisting entirely of new metrics, compare `metricStatementsMs` and `metricFinishMs` across `freshMetricPages`. The first measures the ledger and payload work after connection checkout. The second includes commit and the driver response. Two consecutive full pages with fast statements and slow completion can share that cost by requesting 2,000 rows within the same pull. The controller still waits for the transaction and the source acknowledgement, respects the projected 4 MiB page budget and offers at most 10,000 rows per pull. A replay, cancellation or lost reply clears this temporary allowance.

The controller uses new receipt rows only after their payload transaction commits. A replay reads the existing receipts for conflicting IDs. If any are missing, the source keeps the page. The local sample queue excludes those incoming pages, so check `writing` and each node's delivery counters as well.

### Critical alerts from mesh nodes

Upgrade the controller first, then the originating node. The node's `sync.categories` includes `alerts` by default. If you list categories explicitly, keep `alerts` alongside the other categories you need. The Console can be closed during delivery.

The controller shows these built-in rules in **Alerts** under the authenticated node. The node evaluates its own rules. The controller stores the original condition separately from its editable local rules. Changing the local disk threshold to 20 GB, for example, leaves a node's 50 GiB condition and history intact. Custom rules on the node stay local.

| Rule | Opens when |
| --- | --- |
| App crashed | An app reports `crashed` |
| App erroring | An app reports `errored` for one minute |
| Container unhealthy | A container reports `unhealthy` for one minute |
| Disk space below 50 GiB | Free space stays below 50 GiB for one minute |

The node saves each transition and its outgoing record in the same SQLite transaction. A controller that supports `critical-alert@1` pulls the records through the authenticated mesh connection and acknowledges them after committing. A repeated delivery keeps the same incident ID. A late firing cannot reopen a resolved incident.

When telemetry is queued, the node offers up to 16 negotiated critical and storage alerts in a separate batch. After acknowledgement it serves the oldest pending batch before offering another priority batch. If both transitions happened offline, check event history as well as active alerts. Offline retention is bounded by `sync.maxBufferSize`. Check replication lag, evictions and discards when investigating a missing record.

The application's `monitoring.alertSink` has its own receipt. A blank `deliveredAt` describes that sink. To verify mesh delivery, check the event origin and replication receipts. For an isolated test, set `TEST_POSTGRES_URL` to a disposable PostgreSQL instance with permission to create test databases. From `apps/omnitron`, run `pnpm exec vitest run test/integration/host-storage-alert.test.ts` and check that the PostgreSQL cases ran. The test simulates low disk space without filling a filesystem.

#### Verify delivery from a registered node

Use an administrator session on the controller. Both daemons must support the drill, and the node must replicate `alerts` and have the built-in 50 GiB rule enabled. Run one of these commands, replacing `NODE` with the registered name or ID.

```sh
omnitron node alert-drill NODE
omnitron --json node alert-drill NODE --reconnect
```

Each run queues a marked TEST incident and its resolution on the node. It consumes no disk space beyond the records themselves and leaves the real disk rule, running applications and their connections unchanged. Find the resolved entry in **Alerts → Alert history**. A successful check verifies the enrolled node, both controller commits, both source acknowledgements and one matching entry in history.

Use `--reconnect` in an idle window to check recovery after a transport interruption. It briefly reconnects only that node's management link after the records are queued and before they are pulled. If admission reports active operations, let them finish first. A timeout can leave the pair queued. Check the reported event ID and receipt state before issuing a new drill.

### Operational records

The controller allows one outstanding write for its own fleet heartbeat. When PostgreSQL is slow to commit, later ticks skip the pending write. The fleet row keeps its last recorded heartbeat until a write succeeds. Session cleanup follows the same scheduling rule.

CLI ranked log levels are minimum severities; `--level unknown` selects records without a recognized level. Console's level filters select exact values. Capture, storage and remote delivery are separate states: a live log line does not prove durable delivery.

Use reviewed rollout plans and reconciliation for backend or owner transitions. Lost replies remain visible in operation receipts. Do not infer successful mutation from a local timeout or replace unresolved operations with an unreviewed retry.

## Documentation

[CLI](src/cli/omnitron.ts) · [Public API and exports](package.json) · [Console](webapp/README.md) · [Omni](../../README.md) · [Project documentation](https://omnitron.dev)

[Installation owner recovery](OWNER-ACCESS-RECOVERY.md) covers commissioning a controller, pairing an application account and reconciling password changes after an interrupted connection.

## License

[MIT](../../LICENSE).
