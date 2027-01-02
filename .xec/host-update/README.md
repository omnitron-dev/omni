# Check a three-role Linux release

## Offer a complete update in Console

For the first replacement of a dedicated Linux x64 node, retain the original
installation receipt. Run `update qualify` with its NATIVE.json. Alternatively
use `update fetch` with the original direct handoff run and supply that run's
`--handoff-intent UUID` to `update console`. Xec independently verifies the
restore step for the original receiver in that exact run. Publish the
resulting runtime to the controller with `publish-initial-runtime --source`,
and verify an independent system operator with `host-operator --direct-builds`
for those same two archives. Keep both initial installation catalog entries.

```sh
pnpm exec xec update console "$NODE_ID" --release "$VERSION" \
  --baseline "$ORIGINAL/NATIVE.json" --runtime "$CANDIDATE/runtime" \
  --operator-directory "$OPERATOR" --operator-review "$OPERATOR_SHA256" \
  --managed-registry
```

Xec reads the registered machine and service fingerprints through Fleet,
writes a private policy under `.release-artifacts/console-plans` and waits
for an administrator to select the node under **Nodes → Update Omnitron**.
Keep Xec running. Review the source, destination, scope and interruption
before starting. A plan expires after 15 minutes. A repeated start reads the
same request. Changes to the registered endpoint or reviewed inventory block
dispatch. For an existing reviewed system policy use
`pnpm exec xec update deploy "$POLICY" --console`.

The first update verifies both receiver trees before staging the new runtime.
Acceptance requires the new owner, guardian and backend, the reviewed units
and two healthy observations. An unconfirmed result requires inspection of
the original request and deployment evidence. Keep the policy and journals.
Never issue a second request to recover a lost acknowledgement.

Run `pnpm exec xec host-update` before scheduling a maintenance window. It
compares the registered receiver with a published release, a successful Linux
handoff rehearsal and the retained rollback build. It supports systemd user
and system installations. All modes leave the receiver running.

## Publish a distribution for first installation

The release publisher runs this step once per Linux build under the account
that owns the local controller. In Console the administrator opens **Nodes**,
chooses **Install Omnitron** on a registered host and confirms. Console asks
the controller for the matching distribution and tracks the request. The
browser does not supply software, commands or local paths.

The initial target is a clean Debian or Ubuntu x86-64 system booted with
systemd, with a pinned administrative SSH registration and the base OS tools
for deployment leases (including flock, timeout and sync). The service runs
under a separate locked account. The controller checks for existing homes,
units and an active installation before provisioning missing packages with
apt. Node ships with the release. The host does not need a project checkout,
a global npm installation or a manually started Omnitron process.

The controller records the installation ID before dispatch. If the page
disconnects, reopen the node's installation dialog to check that ID. Only a
confirmed refusal before preparation permits another installation attempt.
An unconfirmed change blocks a second dispatch. A successful receipt records
the three observed process IDs, verifies the management channel and confirms
systemd startup on boot. No application or database is provisioned here.

Use an existing physical `OMNITRON_HOME` and a separate private `TMPDIR`
with room for a compressed runtime and its extracted tree. Run Xec under the
Node version of a clean, independently trusted native SDK already installed
at `$OMNITRON_HOME/runtime/releases/$READER_SHA256`. The release supplies a
sealed Linux x64 Node v24.10.0 directory outside the controller, its full
source commit and its protocol-1 artifact SHA-256. Use the original
`@xec-sh/linux-fs` 0.13.10 package pinned in `linux-fs.json`.

For automatic preparation, use the release checkout and an existing private
work directory (mode 0700) outside the controller home. Select the full
revision of an independently reviewed predecessor in the main history.
This command dispatches the Linux handoff, verifies the native archive,
source checks and published release identity, and imports the result.

```sh
pnpm exec xec publish-initial-runtime "$COMMIT" \
  --previous "$PREVIOUS_COMMIT" --work "$PRIVATE_WORK_DIRECTORY" \
  --reader-artifact "$READER_SHA256" --linux-fs "$RELEASED_LINUX_FS_TGZ"
```

If interrupted, repeat with the same inputs and directory. Xec records the
intent before dispatch, the run ID when received and the selected attempt
before transfer. An unconfirmed request can only resume that intent.
Changing either commit, the reader or a confirmed attempt requires separate
review. Keep the work directory until the catalog publication is verified.

For a distribution already qualified and retained by the release publisher,
the local input form skips dispatch and download.

```sh
pnpm exec xec publish-initial-runtime "$COMMIT" \
  --source "$SEALED_LINUX_DIRECTORY" --artifact "$LINUX_ARTIFACT_SHA256" \
  --reader-artifact "$READER_SHA256" --linux-fs "$RELEASED_LINUX_FS_TGZ"
```

The publisher verifies the native SDK and uses its kernel catalog importer.
It inventories a private extraction of the catalog archive with the pinned
Xec verifier. It never executes the Linux candidate. The published inventory
retains the independent SDK's identity. The controller selects the exact
commit at installation time, allowing a future revision to be staged.

The final rename publishes `inventory.json` and `verify-tree` together under
`$OMNITRON_HOME/initial-node-catalog/$LINUX_ARTIFACT_SHA256`. Both files
use mode 0600 and their directory uses 0700. An identical repeat reports
`published: false`. A different or incomplete slot fails verification and
remains untouched. A failed preparation may leave the immutable kernel
archive available for a later retry. Publication never contacts a target,
starts a service, activates a release or installs applications.

Run `node --test .xec/host-update/publish-initial-runtime.test.js` offline.

### Upgrade an empty dedicated system

Use a direct platform deployment with explicit empty `stacks` and `projects`
arrays and omit `releaseTrees`. Fleet checks both retained runtime previews
against the same live owner, epoch, native selection and stage. The installed
operator checks the project and stack registries, serving applications,
pending operations and native infrastructure, including the return to the
original runtime. Missing observations or a nonempty inventory stop the update.
The ordinary stack workflow still requires its own start and stop reviews.

If the first installation's administrative runtime cannot parse such a plan,
set `initialReceiver: true` and pin `receiverArtifact` to the candidate runtime.
The original and candidate builds must both have matching, verified Linux
distributions in the controller's initial catalog. The first installation must
have a confirmed receipt on the same registration. Use separate inboxes for
the original recipient review and delivery through the new receiver.

Console approval binds both runtime digests and revisions to one request.
During preparation, Xec uses `fleet rollout initial-receiver` to review the
original administrative tree and install a new passive copy under the node
lease. Both copies stay unselected. The original verifier and login runtime
remain available. An interrupted installation can only be inspected under
the original request ID and matching inputs. It never authorizes a second
upload or installation. The existing Fleet receiver workflow with
`receiverInstall` has a separate qualification and cannot be combined with
this option.
For the atomic publication checks set `XEC_LINUX_FS_ARCHIVE` to the pinned
package, or `XEC_LINUX_FS_VERIFIER` to a previously verified x64 helper.
Only the original package is accepted by the publishing command.

## Measure allocated space before staging

For a quick comparison before or after a transfer, add `--tree capacity`
to the command below and review the exported manual Pipeline. It queries
GNU df for available bytes and free inodes on `/` and `/home` in one call
without traversing directories. Match both requested paths to their actual
mounts. If they share a filesystem, moving files between them frees no
blocks there. Separate filesystems can still share physical disks.
Require a complete successful result. The installer still measures its own
destinations and accounts for reserved space before staging.

`pnpm exec xec host-usage --node-id "$NODE_ID" --fingerprint "$PIN"`
exports a manual Pipeline for a registered Linux node. Use the reviewed
Pipeline check, save, prepare and start flow. The pin check must pass before
the fixed, idle-priority GNU du command starts. Read the completed step with
`pipeline status --output`. Only a successful, untruncated result gives the
scope total. Expiry leaves partial observations. The limit is six minutes
for general scopes and twenty minutes for the separate Linux producer.

The default scope is the root filesystem. Each row includes its descendants.
Hard links count once per traversal. The command reports directories down to
depth five with at least two billion bytes allocated. Separate mounts,
including a separately mounted home partition, are excluded. For the standard
service home use `--tree service-data` to separate rootless Docker volumes or
`--tree runtime` to measure controller releases. `--tree outside-service`
skips the service home when it has already been measured. For a large
producer, split that pass into `outside-workers` and `producer`. A large tree is
not evidence of obsolescence. The inspection never prunes objects.

## Resolve an unconfirmed direct preparation

For a single registered release where the saved preserve review differs from
the current one, first verify a separate operator with the same receiver and
the same two builds. Keep the original request, policy, terminal receipts
and service units. Supply a private JSON file containing `operatorInbox`,
`operatorManifest`, `operatorRecipient` from the independent delivery and
`priorReview`, `priorHostReview`, `priorNativeReview`, `priorResidentReview`
from the preceding accepted transition. Compare them with the previous
controller receipt before approving any write.

```sh
pnpm exec xec update seal-deploy "$NODE_ID" "$REQUEST_ID" --pins "$PINS" --dry-run
pnpm exec xec update seal-deploy "$NODE_ID" "$REQUEST_ID" --pins "$PINS" --review "$REVIEW"
```

Xec holds the deployment lock, checks the original journal and records the
intent before dispatch. Under the native and resident locks, the independent
operator must prove that the existing installation is unchanged and occupy
the original preparation slot. After a lost reply use only the second command
with `--observe`. A missing confirmation keeps the deployment blocked.
Sealing preserves the historical unknown outcome. It neither renews a
preserve policy nor starts an installation. Requalify the installed
release and review a fresh deployment separately.

## Revalidate one sealed preserve observation

Use this only when the original deployment is sealed and the installed
release, units and registrations are unchanged. Keep the original private
seal pins and all three verified deliveries. The new operator must have a
different digest from both previous operators and the identical two native
builds. The receiver and the entire recipient except its operator review
must match. The original deployment continues to be sealed.

Create a private JSON file with exactly four fields. Use the original
`sealReview` from the confirmed seal, and `renewalInbox`, `renewalManifest`
and `renewalRecipient` from the independent operator delivery. Keep the
original node ID, request ID, controller home and checkout.

```sh
pnpm exec xec update revalidate-deploy "$NODE_ID" "$REQUEST_ID" --pins "$PINS" --renewal "$RENEWAL" --dry-run
pnpm exec xec update revalidate-deploy "$NODE_ID" "$REQUEST_ID" --pins "$PINS" --renewal "$RENEWAL" --review "$REVALIDATION_REVIEW"
```

Inspect the stack, changed observations and immutable container IDs in
the first response. Use its outer `review` to approve the second command.
The inner `evidence.renewal` always represents the original preview. Only
the separately observed `phase: confirmed` and its durable controller receipt
complete this operation. After interruption use the second command with
`--observe` appended. A missing acknowledgement keeps the node blocked.
Do not repeat apply or substitute a different operator, inbox or request.
Review any later installation independently under a fresh deployment.


## Inputs

Use the project checkout and the same physical development cache throughout.
Set `VERSION` to the exact published package version, `NODE` to the registered
name or UUID and `BASELINE` to the current Linux build's retained `NATIVE.json`.
Keep the adjacent `runtime.tgz` and `runtime/`. Set `SCOPE` to `user` or `system`
according to the existing service installation. Omit `--managed-registry` if
the operator already uses a configured registry reader.

If the controller already holds the exact rollback archive, use the reviewed
receipt with the original workflow coordinates to repopulate the local cache.

```sh
pnpm exec xec update fetch "$PREVIOUS" --previous "$BASE_REVISION" \
  --node-version "$NODE_VERSION" --run "$BASE_RUN" --reader-commit "$READER" \
  --baseline-catalog "$BASELINE"
```

The original receipt must be named `NATIVE.json`. Xec verifies CI, catalog
ownership, the manifest and archive, then the extracted runtime. A mismatch
stops the operation. Without this option, independent downloads run under
per-build locks. If the reader is busy, retry **fetch** with the same inputs.
Xec checks the saved download before unpacking it. This retry applies only to
fetching artifacts, never to activation.

### Recover a native download

The standard GitHub reader accepts a native ZIP of up to 160 MiB. For
release qualification, `update qualify`, `update fetch` and `host-operator`,
it downloads archives of at least 8 MiB in parallel 1 MiB ranges. Within
one run it retries interrupted ranges and retains completed blocks in memory.
It checks the complete archive digest and the selected artifact before use.

Small archives and CI restorations use a single request with a five-minute
inactivity limit. If the connection fails before any bytes arrive, the
reader verifies the selection again before trying ranges. It rejects
interrupted partial bodies and conflicting sizes or digests. All attempts
share the original deadline.
The operator command writes progress to stderr and the result to stdout.

When a transfer fails and the original GitHub Actions ZIP is already
available, use `--native-archive /absolute/path/to/native.zip` with
`update fetch` or `host-operator`. Keep the original run and all build pins.
The file must be a single physical file owned by the operator with mode 0600
or 0400, without hard links or symbolic links in the path. Leave it compressed.

This option applies to the standard GitHub native archive reader for ZIPs of
8–160 MiB. It replaces only the download. Xec still checks CI and the
workflow, selects the exact artifact online, verifies its size, SHA-256,
receipt and archive contents, and repeats the selection before staging.
A mismatch stops the command. The separate system rehearsal proof remains
mandatory for `host-operator`. Do not resubmit a deployment to recover a
download.

### Reuse the installed unit fingerprints

For direct system deployments, `xec update deploy` reads the installed service
files through the existing Fleet delivery review between two healthy reports
from the accepted generation. It checks the original recipient, exact release
version and commit, then saves `acceptedUnits` in the result and in
`.release-artifacts/deployment/<nodeId>/<requestId>/operation.json`.

For the next enrollment, use `acceptedUnits.ownerUnitSha256` and
`acceptedUnits.guardianUnitSha256` as the corresponding policy inputs. Require
`terminal === "accepted"` in the operation file and match the node, version and
commit to the intended baseline. Retain `acceptedUnits.recipientReview` for
audit. A new operator has its own review. Xec still verifies the policy against
the current registered recipient before delivery.

If the read fails after activation, resume the same request with its original
inputs. Xec consults the original journal and repeats observations only.
Returning to the baseline or aborting produces no replacement fingerprints.
Older deployments without `plan.sourceUnits` recover the original pair from
the private `system-delivery-inputs/<inboxId>/verified.json` under the controller
home. The manifest, plan descriptor, host assessment, exact recipient review
and original authorization must agree. Keep the original `--review` on resume
when it was required. Missing or conflicting evidence stops the deployment.

If an earlier preparation is unconfirmed, retain its request ID and inspect
the current installation. After a separate accepted installation of the same
release, use `pnpm exec xec update supersede-deploy "$NODE_ID" "$REQUEST_ID" --accepted "$TRANSITION"`
to review closure of the stale preparation. Supply the later accepted transition
record from host-auto. Confirm the returned digest with `--review` only while
the machine, registration and healthy generations still agree. This operation
updates the local journal only. It cannot retire an unresolved activation.

If a previously accepted external handoff relocated an immutable release,
the physical tree digest can change because it includes resolved link paths.
For this historical case, supply `--relocation-evidence FILE` on both the
preview and the reviewed command. Use a private file with schema 1 and
kind `historical-relocation`. Copy `externalReview`, `hostReview`, `inboxId`,
`revision` and `nodeId` from the accepted journal. Both `before` and `after`
must contain two chronological references to original healthy status
responses. Each reference and the separate `comparison` reference contains
the physical file path in `file` and the exact file digest in `sha256`.
The comparison must record each pair of installed tree hashes in application
order, the number of links and a successful, non-dereferencing comparison
excluding only the installation receipt. Keep all five original files.

The controller checks the archived process identities against two fresh
observations. A different launch, changed registration, missing comparison
or different application content prevents closure. This evidence cannot
authorize deployment or change the acceptance rules for a new transition.

For a new direct system transition that relocates installed applications,
include `releaseTrees` in the platform policy before the dry run. List every
confirmed application in ascending order by its full `project/stack/app`
name. Each row has exactly five fields, `name`, `manifestSha256`,
`artifactSha256`, `from` and `to`. Compute both installed tree digests from
the verified application archive and the two physical owner bindings. Include
unchanged trees too. Omit the list when all trees are unchanged.

The policy pins the source hashes before staging. Acceptance checks the
predicted target hashes and the original release and consumer identities on
each observation. Rollback checks the original hashes. Never use first-seen
post-update digests as predictions.

If a qualification and a single-node stage already exist, reuse their exact
outputs. Otherwise run the two preparation commands separately. Qualification
may start CI. Staging installs the candidate passively and records a Fleet plan.

```sh
pnpm exec xec update qualify "$VERSION" --node "$NODE" --baseline "$BASELINE" --managed-registry
# Set RUNTIME to the returned runtime directory.
pnpm exec xec update plan "$VERSION" --node "$NODE" --runtime "$RUNTIME" --managed-registry
# Set ROLLOUT to the returned plan ID.
```

If a previous handoff already updated the backend and the original pair
is still running, qualify from that serving backend. Use its retained
`NATIVE.json` as `BASELINE`, the original pair's receipt as `OWNER_BASELINE`
and the successful single-node Fleet ID as `BACKEND_ROLLOUT`.

```sh
pnpm exec xec update qualify "$VERSION" --node "$NODE" --baseline "$BASELINE" \
  --owner-baseline "$OWNER_BASELINE" --backend-rollout "$BACKEND_ROLLOUT" --managed-registry
```

Xec rechecks the pair, Fleet hashes, serving generations and receipts after
qualification. Stage once, then use the three-release review below.

For a lost Fleet reply, inspect the existing run with
`pnpm exec xec update status "$ROLLOUT"`. A blocked or uncertain stage requires
its own [Fleet recovery](../../apps/omnitron/HOST-UPGRADES.md) before proceeding.

## Read, save and recheck

```sh
pnpm exec xec host-update "$VERSION" --node "$NODE" --scope "$SCOPE" \
  --baseline "$BASELINE" --runtime "$RUNTIME" --rollout "$ROLLOUT" --managed-registry --dry-run
```

Inspect `plan.host`, `unlisted`, `absent`, `unreported` and `remaining`. The dry
run also reports `operatorBuilds.state`. Only `matched` identifies the three
exact builds covered by the independent rehearsal. A match does not approve
an interruption. A missing handoff chain or an unrehearsed build requires
its own qualification. An operator check rejects those inputs before
remote observation and archive validation. See the [deployment paths](../../apps/omnitron/DEPLOYMENT.md).

The dry run lists every observed stack. To save a local assessment, replace
`--dry-run` with `--save` and add one `--stack PROJECT/STACK` for each affected
stack. For example, use `--stack example/site --stack example/mail` for two
stacks. Any missing or extra stack prevents saving. A stack that cannot be
interrupted blocks the maintenance window.

To check the same assessment before the window, replace `--save` with
`--check DIGEST`, using the returned 64-character digest and the same stack
list. The command re-reads the local plan in
`.release-artifacts/host-update/DIGEST.json`, rechecks publication and CI,
rehashes both retained builds and their archives, and compares two samples of
Fleet and remote status. A changed role, owner epoch, app generation, sampled
PID, restart count or release binding invalidates the saved plan. Inspect the
drift with a new dry run. For reused builds, the review records both the original
producer in `origin` and the selected release in `origin.consumer`. Changing or
losing the selection invalidates the review even if the process still runs the
same bytes. The check never dispatches another CI workflow.

### Check a pending certificate

Inspect the existing rollout and the registered receiver in the operator terminal.

```sh
pnpm exec xec update status "$ROLLOUT"
omnitron --json remote status "$NODE"
```

Check `execution.recovery.status`, `execution.blockers`, the three role stamps
and the running application generations. For a pending recovery certificate on
an otherwise valid, idle receiver, `host-update` repeats just the Fleet and
remote status reads. Each check allows up to 30 seconds from its first pending
sample, with one second between reads. A changed receipt, owner, epoch, role or application
ends the review immediately. An unavailable certificate, an incomplete read
or other activity also stops the review.

If `HOST_RECOVERY_PENDING` persists, inspect the same node and rollout. Once
ready, repeat the same review with the retained inputs and the original
`--check DIGEST` if saved. There is no need to stage another build or start CI.
If all three role stamps already match the candidate, `HOST_TARGET_OBSERVED`
stops a repeat qualification or review. Verify the existing operation receipt
and workload health separately. Role stamps alone cannot confirm acceptance.

For the initial `update qualify`, Xec compares the serving inventory before
and after CI, including the owner, epoch, application generations and restarts.
It requires a ready certificate at each observation. A mismatch stops the
command even when the receiver name and release revision still match.

## Review a completed backend handoff

When a single-node Fleet stage has already succeeded and the original owner
and guardian still serve both stacks, use the same baseline, target and Fleet
ID with the explicit system scope. For example, inspect the inventory first.

```sh
pnpm exec xec host-update "$VERSION" --node "$NODE" --scope system --after-backend \
  --baseline "$BASELINE" --runtime "$RUNTIME" --rollout "$ROLLOUT" --dry-run
```

For a saved review or recheck, repeat this flag and list every stack. The
ordinary staged review still requires three roles from the original build.
The completed handoff review checks the owner and guardian against that build
and the backend against the published candidate. The original Linux CI
transition and both retained archives must still match. Both observations
must agree on the completed Fleet receipt, role versions, PIDs, epoch and all
application generations.

Schema 2 records expected runtime hashes in `plan.pair`. If Fleet switched the
backend from A to B, the recovery target is owner A, guardian A and backend B.
Fleet status and build stamps cannot prove the current selection revision,
the installed unit definitions or recovery after a failed start. The review
leaves `selectionVerified`, `recoveryVerified` and `activationAuthorized` false.
Keep both releases and leave both stacks running while these checks are open.

## Compare both retained previews for every local stack

For an additional offline check after a backend handoff, obtain the JSON
output of the following read-only command from the active receiver instance
once per local stack and per retained runtime. Use the original owner runtime
and the running backend runtime in turn.

```sh
omnitron --json stack stop "$PROJECT" "$STACK" --keep-infrastructure --for-runtime "$RUNTIME_SHA256" --dry-run
```

Pass the resulting local files to the existing `--after-backend` review
with one `--stack-review FILE` per report. Include every file again on
`--check`. Two stacks require four reports. The files must describe the
same completed Fleet handoff, backup window length, database and containers.
The comparison uses the local, unmanaged stack format. A remote allocation
or cluster audience requires a different review.

Xec recomputes each application-only stop digest with the serving application
generations and container IDs from the retained-resource preview. It checks
both runtimes against the same stack definition and revision, then repeats
the comparison after verifying the release. `plan.pair.stackReviews` records
the normalized comparison. The local files are operator-supplied observations.
They cannot prove that the installed supervisor can select and restore the
mixed roles. The command never requests a stop, acquires a backup window or
sets an activation flag.

## Review a new stage over a completed handoff

If Fleet has already moved the backend from A to B while the owner and
guardian still run A, a new B to C stage needs both Fleet records. Use the
retained owner receipt A and the successful A to B rollout alongside the
serving backend receipt B and the planned B to C rollout.

```sh
pnpm exec xec host-update "$VERSION_C" --node "$NODE" --scope system \
  --owner-baseline "$RECEIPT_A" --backend-rollout "$COMPLETED_AB" \
  --baseline "$RECEIPT_B" --runtime "$RUNTIME_C" --rollout "$STAGED_BC" \
  --managed-registry --dry-run
```

The first review can discover the affected stacks. Before saving or
rechecking, supply one `--stack` per stack and one `--stack-review` per
stack and distinct runtime A, B and C. Collect all previews after staging C
using the read-only command above. The infrastructure and application
generations must agree across all three. Schema 3 binds the published
backend and target, both qualification attempts, all three runtime trees
and archives, and both Fleet receipts to the same owner, epoch and PIDs.
The recovery set is A/A/B and the proposed set is C/C/C.

For installed applications whose paths change with the owner, the receiving
controller must already be C. After a separately reviewed successful second
Fleet handoff use the same A, B, C inputs and both Fleet IDs with
`--after-backend`. Obtain new previews for each stack and all three runtimes
after the second completion. Schema 4 binds both completed handoffs, the
original A owner and guardian, the C backend and the previous B publication.
The service operator holds the backend and its selector fixed throughout
the pair transition. Its recovery set is A/A/C. The final C to B handoff
needs a new independent review on the restored pair.
Never reuse the earlier A/A/B plan after the second handoff.

Some locally registered projects have a separate archive acceptance instead
of per-process release stamps. For each such stack, supply one set of
`--project-review FILE --project-acceptance FILE --project-archive FILE`,
in the same order. Only entire stacks with unreported launch origins qualify.
The review is a schema 1 operator observation with the registered node ID,
stack, check time, ordered application names, generations and PIDs, exact
registration path, resolved registration directory, delivery root, definition
and stack digests, delivery schema 2, revision, artifact, delivery and
manifest digests. Verify the physical paths and installed hashes on the
receiver. The resolved registration must remain within the delivery root.

Xec checks the original web acceptance against the receiver, revision,
artifact and successful origin and edge checks. It reads only the
`release.json` member from the accepted archive and compares its original
bytes with the installed digest. The plan includes the hash of the raw
acceptance. The installed service independently checks the local deployment
and its process inventory. Individual origins remain unreported.

For a separately dispatched B to C or direct A to C run obtained with
`xec update fetch`, add `--handoff-intent UUID` from that dispatch. For
`xec update deploy`, set `handoffIntent` to that UUID in the platform
policy. Xec checks it before staging and again when saving and rechecking
the host plan. A conflicting local request stops deployment. Direct updates
with an explicit intent require independent job evidence even when a matching
local request exists. To verify the separate dispatch, Xec
requires the exact published workflow revision, pinned run and attempt,
successful systemd restore step and matching receiver input and output
from its GitHub job. Missing logs, skipped steps, mismatched requests or
ambiguous evidence stop the review. Xec keeps the job ID and intent and
does not write a new qualification request or copy raw logs into the plan.
The completed A to B transition still needs its original request.

## Scope of the result

The digest covers the canonical JSON plan. `activationAuthorized` is always
`false`. Fleet stages the backend. Its apply command cannot switch the owner
and guardian. The CLI can confirm an independent service pair and the running
role identities. It cannot prove the systemd manager, unit contents, mounted
state, backup recoverability or a complete stop inventory from remote status.
`requestedScope` records the operator's input. For pools, `sampled: true`
identifies one live PID and `restarts: null` means the count is unavailable.
`online` describes process state only. An unreported application needs
separate evidence for its source and recovery.

Before stopping anything, verify the native service identities, retain the
previous definitions and private state, and review the complete application,
volume and recovery plans. Follow the
[Linux service procedures](../../apps/omnitron/HOST-UPGRADES.md#linux-service-identity)
for the actual manager. Dedicated system services additionally require
[native system-pair review](../../apps/omnitron/HOST-UPGRADES.md#cold-maintenance-of-a-registered-dedicated-system-pair)
including an inverse transition. Keep the existing services running if any
stack cannot be recovered under the new owner.

## Prepare the independent operator on the controller

For a direct system replacement from a single baseline, pass the two
consecutive native receipts as the JSON array `[A,C]` in `direct_builds`.
Both receipts must specify the same Node build, either `v22.23.4` or
`v24.10.0`. The workflow uses that build for the independent operator and
checks the catalog with its own pinned reader. The [Node 22 reader](./direct-reader-22.json)
is restored from its original native qualification. Node 24 keeps the
reader from the [system transition chain](./system-transition-builds.json).
These readers cannot be selected by the caller. Supply the same two receipts
to `host-operator` with `--direct-builds FILE`. Mixed-role and passive
receiver rehearsals retain their existing three-build chains.

Use the same operator commit for the successful native handoff from C and the
isolated system service transition. Choose a new absolute output directory on
the development volume. The command reads completed GitHub runs and downloads
the two original artifacts. It never executes their contents or contacts a host.

```sh
pnpm exec xec host-operator "$OPERATOR_COMMIT" --native-run "$NATIVE_RUN" \
  --proof-run "$TRANSITION_RUN" --output "$OPERATOR_DIRECTORY"
```

The result binds `runtime.tgz`, `NATIVE.json` and `system-transition-proof.json`
to `operator.json`. Review its SHA-256 independently. The sealed runtime digest
must match the operator that performed both transitions and both returns.
The archive can be reviewed before a backend handoff.

After both successful Fleet handoffs, repeat the schema 4 `host-update --check`
with the original arguments and add `--operator-directory "$OPERATOR_DIRECTORY"`
and `--operator-review "$OPERATOR_SHA256"`. This rechecks the live inventory
and writes `.release-artifacts/host-update/<delivery.sha256>.plan.json`.
Keep the original `<hostReview>.json` unchanged. The descriptor records both
the digest of its exact bytes and the review digest of the compact plan JSON.
Each descriptor uses SHA-256 of its compact JSON in field order.

Both outputs have `activationAuthorized: false`. Delivery must independently
bind the approved endpoint, registration and account. The installer must verify
the archive and sealed tree again on the destination before native preparation.

## Independent receiver inventory

When an installation rehearsal needs a new [delivery operator](../../apps/omnitron/src/shared/qualified-system-operator.json),
qualify that operator first on its own reviewed main revision. Run the native
handoff from the third [receiver build](receiver-builds.json) (`224bc780`,
Node 24.10.0) and the isolated system transition with `receiver_operator=true`,
`delivery=false`, `forward=false` and empty `direct_builds`. Both jobs must use
that same revision. This exercises the mixed and retained returns with the
application child still running. It does not install or authorize a receiver.

```sh
pnpm exec xec host-operator "$OPERATOR_COMMIT" --receiver-operator \
  --native-run "$NATIVE_RUN" --proof-run "$PROOF_RUN" --output "$OPERATOR_DIRECTORY"
```

After verification, review the five pin fields together in a separate change.
Use the two original run IDs, the exact commit, `descriptor.operatorDigest`
as `artifact` and the returned `sha256` as `review`. The receiver's own commit
must include the new pin and differ from the delivered operator. The original
installation still requires its own historical receipt on inspection.
When a native artifact expires, review a complete new chain and qualify
a fresh operator before delivering another receiver. The original chain
can only be used to inspect a matching installation attempt or verify
the bound predecessor of a replacement.

A capacity failure on a passive receiver identifies the staging volume,
release volume or shared volume and reports the shortage in bytes. The required
total already includes the reserve. On one device, the controller uses the
lower available reading and budgets both copies together. Before installation
it measures again, when the archive and extracted source already occupy space.
A missing or inconsistent reading gives the step name only. Check the original
request ID after an interrupted installation. A capacity figure alone cannot
establish its outcome.

Qualify every passive receiver against the complete [receiver chain](receiver-builds.json).
Use its third build (`224bc780`, Node 24.10.0) as the previous release for
the receiver's native handoff. Run the isolated system transition at the
receiver commit with `delivery=true`, `forward=false` and empty `direct_builds`.
The job uses that same chain for its inventory reader, mixed and retained
transitions, repeat and delivered return. The [independent operator](../../apps/omnitron/src/shared/qualified-system-operator.json)
must match its original source, runs, archive and review. If either original
artifact has expired, a different build cannot stand in for it.

Ordinary mixed and forward recovery exercises use the separate
[transition chain](system-transition-builds.json). Direct handoffs supply
their own two receipts. Neither path qualifies a receiver installation.

For each installation collect the **receiver** build in a new directory
under a physical private parent owned by the caller (mode `0700`). Keep the
independent operator delivered during the rehearsal in a different directory.

```sh
pnpm exec xec host-operator "$RECEIVER_COMMIT" --native-run "$RECEIVER_NATIVE_RUN" \
  --proof-run "$DELIVERY_RUN" --output "$RECEIVER_DIR"
```

For a successful `delivery=true` job the command also retrieves
`receiver-proof.json` from `receiver-inventory-<intent>-<attempt>`. It checks
that both receipts have distinct GitHub artifact IDs and ZIP digests and that
these identities still match after download. The catalog admission check
binds the proof to the native archive, the exact system proof, the pinned
delivery operator and both extra returns. The four operator files stay in
`$RECEIVER_DIR`. The adjacent `$RECEIVER_DIR.receiver.json` is created with
mode `0600` and an existing path causes refusal.

Review the returned `rehearsal` and `receiver` identities independently.
`receiver.id` and `receiver.digest` identify the GitHub artifact. For import
use the top-level `sha256` as `RECEIVER_OPERATOR_REVIEW`, `receiver.file` as
`PROOF` and `receiver.sha256` for the exact JSON bytes as `PROOF_SHA256`.
The import rechecks both receipts before publishing an immutable catalog
entry. Neither step connects to a host.

```sh
omnitron --json fleet rollout import-receiver-catalog "$RECEIVER_DIR" \
  --operator-review "$RECEIVER_OPERATOR_REVIEW" --qualification "$PROOF" \
  --qualification-sha256 "$PROOF_SHA256"
```

Use the existing controller SDK as the reader. Select a Linux catalog entry
whose original receipt digest and runtime artifact have already been reviewed.
The package pin in `linux-fs.json` is for the Xec 0.13.10 release qualified on
both Linux architectures in [run 51952731256, attempt 1](https://github.com/xec-sh/xec/actions/runs/51952731256/attempts/1).
Use those published bytes, including when building on another architecture.

```sh
pnpm exec xec host-receiver "$CONTROLLER_HOME" \
  --reader-artifact "$READER_SHA256" --receiver-artifact "$RECEIVER_SHA256" \
  --catalog-entry "$CATALOG_BUILD_JSON" --catalog-review "$RECEIPT_SHA256" \
  --operator-directory "$RECEIVER_DIR" --operator-review "$RECEIVER_OPERATOR_REVIEW" \
  --qualification "$PROOF" --qualification-sha256 "$PROOF_SHA256" \
  --linux-fs "$RELEASED_LINUX_FS_TGZ" --output "$NEW_PRIVATE_DIRECTORY"
```

The delivery workflow builds the Linux tree inventory once in CI and binds it
to the native archive and system transition in `receiver-proof.json`. The
offline command checks the local SDK, verifies both proofs with the installed
reader and hashes the compressed catalog archive. It keeps the qualified tree,
manifest and verifier intact and substitutes only the local reader identity.
Missing or inconsistent evidence stops delivery. The controller skips runtime
extraction and traversal. Reuse the output for every recipient of the same
build on this controller. Each recipient still checks its installed tree.

The output contains a non-executable `verify-tree` and a compact `receiver.json`. Review
the SHA-256 of that file independently. It binds the reader, catalog, helper,
target architecture, manifest and tree. The result alone grants no right to
install or select a receiver.

Bind the local inventory to the enrolled administrative endpoint. This reads
the registration twice and retains the private binding. Supply a fresh UUIDv4
for the receiver. Use separate UUIDs for the subsequent operator and plan.

```sh
pnpm exec xec host-receiver-bind "$NODE_ID" --inbox-id "$RECEIVER_ID" \
  --operator-directory "$RECEIVER_DIR" --operator-review "$RECEIVER_OPERATOR_REVIEW" \
  --qualification "$PROOF" --qualification-sha256 "$PROOF_SHA256" \
  --inventory-directory "$NEW_PRIVATE_DIRECTORY" --receiver-review "$INVENTORY_SHA256" \
  --receiver-artifact "$RECEIVER_SHA256"
omnitron --json fleet rollout receiver review "$RECEIVER_ID" --manifest "$MANIFEST"
```

For the first installation the maintenance directory must be absent. To
install another passive receiver alongside an existing one, use a new ID and
append all four options below to the `host-receiver-bind` command above before
running it. Use the previous binding's `inboxId` and `manifest` and the confirmed
installation's `review` and `receiverArtifact`. Retain the corresponding
controller inbox, catalog and remote staging directory.

```sh
--previous-inbox-id "$PREVIOUS_RECEIVER_ID" \
--previous-manifest "$PREVIOUS_MANIFEST" \
--previous-review "$PREVIOUS_REVIEW" \
--previous-artifact "$PREVIOUS_RECEIVER_SHA256"
```

Confirm `previousArtifact` in the local binding result and use the **new**
`manifest` for review. The controller rechecks the previous binding and
inventory for the same registered endpoint. Fleet verifies the original
installation receipt and checks the host under a lease. It requires matching
Linux architecture, private administrator paths, sufficient space, an unused
new slot and a verified, unselected previous receiver. Compare the endpoint
and receipts before using the new review digest for one passive installation.

The receiver checks available filesystem blocks before the transfer. The
budget covers the archive, verifier, unpacked source and final copy, with
rounding for every entry and the runtime installer's reserve of 1/64 of
capacity (1–8 GiB). Existing release storage is checked separately. The
receiver repeats the copy budget check after unpacking. Inspection of an
existing request remains read-only even when the disk is low. An installed
path, verifier, tree or manifest error does not authorize another install.

```sh
omnitron --json fleet rollout receiver install "$RECEIVER_ID" \
  --manifest "$MANIFEST" --review "$REVIEW"
omnitron --json fleet rollout receiver inspect "$RECEIVER_ID" \
  --manifest "$MANIFEST" --review "$REVIEW"
```

Fleet records the intent before creating the private staging directory.
After a missing reply use only `inspect` with the same ID and digests.
Inspection can confirm a lost installation response after checking both
trees and the recorded request. It never installs or selects another build.
If an extension has no conclusive receipt and its slot is empty, inspection
still fails. Look up the observation with
`omnitron --json audit --action node.system-receiver.inspect`. Match the
inbox ID, manifest, review and time of this inspection. A failed entry with
`details.observation.kind` equal to `passive-receiver-vacancy` records that
Fleet rechecked the original recipient and intent, passive predecessor,
retained archive and source tree, and observed an empty slot and no
`.install-*` staging entry under the deployment lease. The passive runtime
reads selection and activation separately. Neither these reads nor the
empty slot establish that an installer exited or relinquished its own
runtime lease. Missing evidence
or an older row cannot establish current state. The original outcome stays
unknown even after space is freed. This observation cannot authorize an
installation, selection or retry.
Incomplete staging requires reconciliation. Do not allocate a replacement
ID to get around an uncertain result. The independently pinned Xec helper
stays outside the candidate. Fleet checks its hash before execution,
compares the exact LF-terminated tree confirmation and manifest hash,
and separately checks the native protocol. The final observation must show
an unselected maintenance installation with no activation. This does not
approve a backend handoff or a maintenance window.

For development tests of both packaged helpers and the CI inventory import,
set `XEC_LINUX_FS_ARCHIVE` to the absolute package path when running
`node --test .xec/host-update/receiver.test.mjs .xec/host-update/qualified-receiver.test.mjs`.
