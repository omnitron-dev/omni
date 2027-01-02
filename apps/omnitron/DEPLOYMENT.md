# Deployment paths and incident recovery

Use the controller as the sole authority for changes on a registered node.
An immutable source, an approved transition and a running process are three
different facts. Preserve all three records across controller restarts.

For a Linux node installed through Console, prepare a [complete update in Xec](../../.xec/host-update/README.md#offer-a-complete-update-in-console)
and choose **Nodes → Update Omnitron** in Console. A backend-only rollout
leaves the owner and guardian unchanged and cannot satisfy this operation.

| Change | Entry point | Durable evidence | Success condition |
| --- | --- | --- | --- |
| Qualified Linux system | `xec update deploy POLICY` | Direct A to C rehearsal, registered receiver and controller journal | All three roles and all running projects pass two observations |
| Application on a registered node | `xec update deploy POLICY` | Issuer receipt, Files publication, placement journal, controller review | The selected release owns the launch and passes the health observations |
| Delivered Linux system plan | `xec update host-auto POLICY --review DIGEST` | Verified plan inbox, preparation, selection consumption, operator result and final audit confirmation | An accepted host receipt and two matching observations of the current replacement |
| Development machine | `xec update local-auto --commit SHA` | Prior accepted development scope, candidate digest and live identity | The same reviewed local scope, exact builds and application generations |
| Consumer SDK | [Registry SDK](README.md) | Frozen lock, ownership, recovery snapshot and launch proof | The selected stack acknowledges the installed SDK and its current generations |

## One command for each registered target

Choose a private policy file at its physical path, owned by the operator
with mode 0600. Run from the controller checkout. The normal invocation
includes preparation, approval against the policy, activation, observation
and any proven return. The same invocation resumes a previous attempt.

```sh
pnpm exec xec update deploy "$POLICY"
```

For a platform update, first identify the service manager that owns the
running units. The administrative delivery path expects system units in
`/etc/systemd/system`. A user manager owns a separate set of units. Its
Fleet backend stage cannot switch its owner and guardian. Keep the existing
service scope throughout an upgrade.

CI produces the receiver inventory, native runtime and rollback evidence.
Deployment consumes those artifacts. The automatic stage and saved plan use
the same release inputs within one invocation. A new invocation reads them
again. The final plan check independently verifies the publication, runtime
bytes and current workload before any interruption.

Fleet verifies each successful delivery remotely under the node lease.
If the response is lost, repeat the same deployment command with its original
policy. Xec inspects the recorded inbox instead of sending the payload again.

If both native units changed since enrollment, delivery stops before sending
the operator. For an already staged target, use the recorded operator inbox
and manifest with `omnitron --json fleet rollout delivery review ID --manifest SHA`.
Compare the machine, account, paths, live service units and their hashes with
the running release. Once the new pair is approved, resume the original policy
with `xec update deploy "$POLICY" --review RECIPIENT_DIGEST`. Keep that same
digest on subsequent invocations. The command rejects identity changes and
cannot replace a review after dispatch.

For a project, use the existing [automatic stack policy](HOST-UPGRADES.md#automatic-updates-from-the-local-release-branch).
The command follows the pinned branch, reuses the issuer and placement
checkpoints and preserves infrastructure by default. Keep both releases and
any required compatible return evidence available. One project update
does not authorize a platform change or changes to its neighbours.

For a platform, enroll the Linux x64 systemd receiver and publish a release
before the maintenance window. The recipient needs `systemd-run` with
`--wait`, `--collect`, `--service-type`, `--pipe`, `--uid` and `--gid`.
The operator checks support during preparation. Fleet accepts only literal
arguments and rejects environment and unit substitutions before dispatch.
This also supports systemd 249. Both the controller and operator need this
change for a direct transition on that version. The controller and the installed administrative
receiver must support direct delivery and the controller must expose
`system-preview`. Candidate C must report `directPairRestartProtocol: 1` in
its own `backend select --check`. This confirms that the cold boot can
relocate installed releases from the reviewed snapshot. Versions through
0.4.43 can serve as source A but cannot serve as C for this transition.
The operator checks C before stopping any service. The return uses the
original registered startup on A. Keep both native receipts. Run the
isolated system transition workflow at the independent operator revision
with `direct_builds` set to a compact JSON array of the two native receipts
in that order. Leave delivery and forward disabled in this job. The disposable
host first runs a supervised replacement with a deliberately unhealthy test
worker. It must return automatically, without a recovery request. The workflow
checks at least three observations spanning 30 seconds on one failed
generation, the restored services and two reads of the same journal. It then
starts a fresh successful update at that restored revision and exercises
explicit recovery separately. Both transactions must appear in the proof.
Use
`xec host-operator --direct-builds FILE` with the same pair and the matching
native and rehearsal runs to retain the operator. Qualification and enrollment
are reusable release and machine operations. They never authorize a stop.

The [policy schema](src/shared/host-deployment-policy.ts) has these exact fields.

| Fields | Required value |
| --- | --- |
| `schema`, `kind`, `requestId` | 1, `platform`, one fresh UUIDv4 per approved update. Keep it through retries |
| `nodeId`, `endpointSha256`, `sshFingerprint` | Registered recipient identity from Fleet |
| `account`, `instance`, `state`, `machineSha256`, `ownerUnitSha256`, `guardianUnitSha256` | Pinned service account, absolute directories, machine and service units from enrollment |
| `version`, `targetCommit`, `managedRegistry` | Exact published version, full Git commit, boolean for registry selection |
| `baseline`, `runtime` | Absolute path to A's NATIVE.json and the physical runtime directory for C |
| `handoffIntent` | For a separately dispatched A to C handoff, the exact qualification UUID from that native workflow run. Omit for the ordinary local qualification journal |
| `operatorDirectory`, `operatorReview`, `receiverArtifact` | Absolute retained operator directory, descriptor SHA-256 and enrolled administrative runtime digest |
| `receiverInstall` | Optional one-time addition of a qualified passive receiver alongside an existing one. Include `inboxId`, `manifest`, `review` and `previousArtifact` |
| `stacks` | Sorted, complete list of running project/stack names |
| `projects` | Empty array for reported releases. One binding per whole unreported stack otherwise |

A project binding contains absolute `report`, `acceptance` and `archive`
paths, `reportDigest` (SHA-256 of the parsed report serialized with
`JSON.stringify`) and `acceptanceDigest` (SHA-256 of the original receipt
bytes). These inputs pin the immutable registered project. Both live stop
previews must match current generations and the definition. The receiver
verifies installed files against the accepted manifest before interruption.

`--dry-run` checks publication, qualifications, registration and current
inventory without issuing a stage. The complete stop previews need a
passively installed candidate. During deployment Fleet stages C while A
serves, then the operator checks both startup paths. Xec compares the plan
twice and requires the complete stack and retained resource inventory.
Only then can it submit the exact prepared review for one system interruption.
The owner, guardian and backend switch together. The previous system is the
return target. The native operator keeps rollback available through two
complete consecutive checks, at least two seconds apart. Both must agree on
the owner, process inventory, controller, applications, release bindings and
retained infrastructure. An incomplete observation resets the sequence.
A confirmed failed launch or three explicit unhealthy observations over
at least 30 seconds on the same new generation can trigger automatic return.
The operator also verifies the restored pair twice. The controller checks
the serving roles, epoch and generations independently. A verified return
exits unsuccessfully so automation cannot promote a failed release.

The controller reads `remote status NODE_UUID --health` before interruption
and after replacement or return. A UUID selects one registered node, even if a
server alias looks like that UUID. Compare the daemon's aggregate report clock
with its execution observation, each application generation with its running
generation and every check with the expected passing verdict. The two final
observations require increasing report times. Individual application checks
can still be cached by the daemon.

One retrospective warning can expire while the old deployment serves.
When only `event-loop-stalls` is degraded, the controller waits up to 315
seconds for a fresh healthy report, polling at ten-second intervals and
checking the same machine, roles, processes, applications and receipts.
Any conflicting evidence stops admission. Repeated warnings never extend
the deadline. Diagnostic text stays private. Where the daemon provides them,
`endedAt` (Unix milliseconds), `stalledMs` and `cpuMs` help diagnose delays.

For periodic stalls, compare those times with the existing flow history
before requesting another inventory. A `mesh.disk@1` source for the Linux
root volume reads capacity over the pinned management link. The controller
asks the host to measure the filesystem containing `/etc/os-release` and
requires an exact `/` mount. A missing anchor, different mount or changed
peer makes the observation unavailable. Other mounts request the disk
section on the registered peer and retain the same freshness and identity
checks. Older peers may include their full inventory in that response.
Neither a missing sample nor a partial snapshot establishes health.

For an existing receiver that predates direct plans, use the separate
[receiver qualification and registration](../../.xec/host-update/README.md#independent-receiver-inventory)
before the window. Bind the four previous-installation pins with
`host-receiver-bind` and use the returned inbox ID and manifest. Pin the
review from `fleet rollout receiver review`, the existing runtime as
`previousArtifact` and the new runtime as `receiverArtifact`. With
`receiverInstall`, deploy checks this binding before staging, records the
installation intent, issues one passive install and inspects the original
inbox. A lost reply permits inspection only. Contradictory acknowledgements
block staging. Both administrator runtimes remain unselected. Omit this field
on subsequent updates to an enrolled recipient.

The private journal under `.release-artifacts/deployment` binds one request
to its Fleet stage, passive inboxes and controller receipt. Xec retries
interrupted reads within their original deadline. A lost import reply can
be recovered from the exact binding and Fleet catalog. For direct updates,
Xec follows a pending preparation or application under a fresh lease. The
installed operator supports `observe-prepare` and `observe`. Preparation
requires a receipt from the successful supervisor, the unchanged instance
plan and the original live processes. A held lock reports work in progress.
An idle operator with no receipt cannot authorize a switch. During application
the system service manager owns the operator independently of the SSH client.
The controller matches the remote result against its original review and
audit record. After a controller process interruption the same command
uses these records again. An aborted operation can release its policy only after the original
service inventory is observed unchanged. A changed policy, missing evidence
or an unconfirmed mutation prevents another dispatch. Keep the journal and the
controller records for reconciliation. Never assign a new UUID to bypass
a pending action. Unverified data recovery and incompatible migrations
require a separate decision.

If an incompatible operator provably refused a direct preparation before
starting its worker, retain that request and the preceding instance file.
For a separately qualified replacement operator on the identical host plan,
the administrator can bind `service system-transition prepare` to the
SHA-256 of the preceding `prepared.json` with `--recovery-review`. The
operator holds the service lock and refuses a matching native record,
acknowledgement, pending preparation or changed instance file. This check
does not resolve a lost reply or authorize activation.

## Application release

Use one private policy per placement. The normal invocation resumes the
placement before issuing anything for a newer Git tip. Build, transfer and
recipient checks may run while the old release serves.

```sh
pnpm exec xec update deploy "$POLICY" --dry-run
pnpm exec xec update deploy "$POLICY"
```

The dry run is optional. A separate `stack-auto` watcher can prepare in
advance with `--watch --until prepare`. A preparation worker cannot own activation.
To authorize a specific transition in the one-command policy, add
`activation` with exactly `commit`, `sdk` and `transition`. Pin both full Git
SHAs. The release branch must still select the commit and the builder must
use the same SDK. Use `preserve`, `seamless` for verified overlap, or
`reconcile` for an approved full stop. A different tip, a watcher or a
conflicting explicit transition cannot use that authorization.
For changes that require a new migration or infrastructure, review the
[transition and recovery requirements](HOST-UPGRADES.md#automatic-updates-from-the-local-release-branch).

Keep the previous placement available until the replacement is verified.
Read retries use transport codes, a bounded budget and cancellation. A
stalled first observation has a three-minute ceiling independent of the
builder timeout. After three minutes without a deployment reply, the
caller checks the original controller operation. A pending start and a
transport timeout cannot authorize a return. Loss of an observation breaks the streak of healthy or
failed checks. A read failure cannot by itself trigger a rollback. A
return requires proof of a failed launch owned by the original review and
a verified reverse transition. An interrupted return keeps its own review.

For a project with a dispatch record, the command can continue once per
direction after an interrupted request. It checks the original placement
and the controller's durable attempt number. A registered start is joined
through the recorded owner. An unregistered attempt requires the same
unused counter and unchanged policy, placement and running applications.
The controller claims the attempt before admission and checks ownership
again in the transaction that records the operation. A delayed earlier
request cannot register a second stop. A registered operation resumes
through its existing journal. When an older controller has no dispatch
record, absence of a reply alone cannot prove that a request is safe to repeat.
Both preserved launches and full reconciliations require three fresh healthy
observations at least five seconds apart. Intermediate observations can
break the sequence. A crashed process requires positive evidence of the
same failed generation from the owner, no surviving child and a controller
review tying the reverse plan to that launch.

A matching project commit only counts as current when the serving manifest
also proves the expected SDK revision. A pool without a main PID must have
a matching live handle and a confirmed launch for the same generation.

## A project registered locally on its Linux owner

Use the same `update deploy` command in the **project's trusted Xec entry**.
Register the controller's `command(program, { ownerAdapter })` from
`.xec/commands/update.js`. The project supplies the adapter implementation
because it owns registration, migration compatibility, users and data.
The platform entry alone refuses an owner policy. The policy cannot load
code or specify arbitrary commands.

Supply schema 1, `kind: "owner"`, UUIDs `requestId` and `nodeId`, a
private physical journal `directory`, `owner` with project, stack and app,
`expectedGeneration` and `expectedOwnerRevision` from the serving ingress,
distinct `candidate` and `recovery` review hashes, and `approval`.
For releases from a qualified store, add `releases.candidate` and
`releases.recovery`. Each pins the same store, SDK and Linux recipient,
the producer and consumer IDs, commits, manifest hashes and required gates,
and all app mappings. Compute `ownerReleaseApproval` from those reviewed
inputs in the approving system and retain the approval independently.
Reversing the pairs invalidates it. Artifact verification confers no
permission to activate a release.

For applications with file migrations, supply `apps[].migrations` in
each pair. Map every package-relative path to the SHA-256 of its exact
Git bytes from a separately approved history. Both directions must match
that history. Deriving the reference from either candidate can miss a
shared omission. A script migration also requires the project to verify
its executable registry and the database ledger in preflight.

| Adapter operation | Required evidence |
| --- | --- |
| `authority`, `recipient` | Independently verify request, registered owner, node and approval. Store-backed requests also require `qualified: true` and a freshly observed recipient, including the stable owner hash and Linux runtime target. |
| `preflight` | Verify both placements and their assets on the recipient, fresh backups, compatibility of the return release with the resulting schema and writes, and the private health and access checks. Return the approved scope with both reviews and `verified: true`. |
| `invoke`, `probe` | Use the native host ingress status, validate, apply and restore operations. Probe every domain over authenticated HTTPS without redirects. Expect 503, Retry-After 60 and Cache-Control no-store only for the held application. |
| `dispatch`, `observe` | Record one intent per direction. Obtain the exact intent, phase and evidence digest independently from the owner. Only a confirmed candidate failure with a matching `returnReview` permits a return. Bind that failure digest to the return. |
| `ready`, `external` | Confirm application, schema, data, permissions and static assets privately before restoring the route. Verify public service afterwards and recheck the observed ingress generation and owner revision. |

`external` returns true for acceptance. A false or interrupted observation
allows bounded reads. A definitive external failure instead returns the
accepted operation receipt with phase `failed`, a new evidence digest, the
previous digest as `acceptedEvidence`, `observedGeneration`, `ownerRevision`
and, for a candidate, its `returnReview`. Independently confirm this via
`observeFailure(proof, signal)`. Xec then validates the restored revision,
its neighbours and the exact generation, records a fresh maintenance
intent and verifies the 503 again before a single compatible return.
If the return itself has a proven public failure, the affected route
stays in maintenance. An inconclusive public observation leaves the
existing route unchanged. Read the reported ingress state and generation
before interpreting a nonzero exit. If the independent failure proof changes,
`ingress.lastConfirmed` retains the last proven state and generation.
The separate current reading can be `unknown`. A report with
`reconciliationRequired` requires a fresh independent observation before
any return can proceed.

The journal survives lost replies. An uncertain start permits observations
of the original request only. A verified rollback reopens the route and
exits unsuccessfully. If ownership, health or the compatibility of a return
cannot be established, preserve the evidence and the existing protective
state. Reusing the same policy observes the recorded operation. See the
[adapter contract tests](../../.xec/host-update/ingress-maintenance.test.mjs)
for the receipt format and fault cases.

## Confirm one local project

After an application-only preserve restart, use [SDK reattestation](SDK-REATTEST.md)
to bind the clean checkout to the confirmed launch without restarting any stack.

## Delivered Linux platform

This command starts at the [verified plan delivery](HOST-UPGRADES.md#passive-delivery-of-an-administrator-build-and-a-reviewed-plan).
The installed controller and CLI must support the final audit record and
`system-transition status`. Upgrade those components before using this
workflow. A controller built before that support cannot supply this proof.

For an existing mixed installation, use the schema 4 delivery contract. A, B and C are consecutive
qualified builds pinned by `.xec/host-update/system-transition-builds.json`.
Inspect `operatorBuilds.state` in the host assessment. The original owner
and guardian run A. Fleet has completed
the backend handoffs through B to C. The prepared operation moves the pair
to C while retaining the selected backend C. The qualified return restores
the pair on A with backend C. Initial enrollment, qualification, installation
of the independent operator and a direct A/A/A to C/C/C upgrade are outside
this command. Keep the original maintenance window and interruption approval.

Use an owner-only, physical JSON file with exactly these fields. The logical
name for remote reads comes from the verified host plan. The registered UUID
must also match. No connection parameters or remote commands go in this file.

| Field | Source |
| --- | --- |
| `schema` | Number 1 |
| `inboxId`, `manifest` | Local import of the plan, separate from the operator import |
| `recipientReview` | Administrative delivery recipient review |
| `revision` | Positive integer from the original native selection |
| `hostReview` | SHA-256 of the reviewed host plan |
| `nodeId`, `targetCommit` | Registered node UUID and exact candidate Git commit |

```sh
pnpm exec xec update host-auto "$POLICY" --dry-run
pnpm exec xec update host-auto "$POLICY"
pnpm exec xec update host-auto "$POLICY" --review "$TRANSITION_REVIEW"
```

The first command reads the controller journal and registration. The second
prepares once or observes the existing operation. Review its
`receipt.review`, workloads, infrastructure and return path before the last
command. An approved deployment job can supply the exact digest directly.
Running the last command again follows the same journal. No new plan ID or
fresh release is selected. Xec verifies the registration and policy again
before dispatch and after observation. The controller checks the same
registration inside its lease. It records consumption before application.

| Observation | Decision |
| --- | --- |
| Missing delivery verification or mismatched review | Refuse before issuing a transition |
| Recovery certificate pending | Re-read the same host for up to 30 seconds. Reject any changed inventory |
| Intent without audited completion | Observe the journal for up to 20 seconds, then report the unconfirmed operation. Never dispatch it again |
| Confirmed rollback or abort | Retain the outcome and fail the update |
| Accepted | Verify the three role commits, clean build, new owner and epoch, exact app and worker layout, release evidence, generations and restart counters twice |
| Changed placement or conflicting operation | Stop and preserve all evidence |

Only transport failures on reads can retry, with 1, 2 and 4 second
delays inside the original deadline. An interruption during the stability
window requires a fresh pair of matching samples. After three interrupted
windows the controller retains its acceptance for inspection.

The returned `current` object describes the two current observations. A
previous receipt has no historical per-process IDs. The comparison cannot
prove uninterrupted uptime between the original acceptance and this read.
Pooled child restart counters may be unavailable. Run the service-specific
functional checks separately, including any checks that require external
dependencies. Online process status alone cannot authorize business actions.

## Local shutdown and infrastructure ownership

For an unchanged development installation, `local-auto` compares the complete
infrastructure and launch reviews with the last acceptance. Pin `--commit`
to the qualified Omnitron revision on clean primary `main`. Teams can keep
editing applications with a [confirmed registry SDK](HOST-UPGRADES.md#registry-sdk-checks-during-a-local-runtime-update)
while Omnitron verifies the installation and live watches. Activation still
restarts the applications in the reviewed scope.

A stack whose normal startup uses reconciliation can participate alongside a preserved
stack only when its existing working tree has a verified one-time preserve
review. An automatic update cannot change either startup policy. Reusable
dependency graphs are verified against the effective installer configuration,
toolchain and source inputs across operator sessions.

An infrastructure sweep can temporarily put the owner's recovery
certificate into `pending`. When a retained SDK or preservation review
requires a shutdown inventory, Xec waits up to 60 seconds on each side of
the SDK check. It reads status again only for that explicit state, with
the same controller, owner, guardian, epoch and process identities.
It does not repeat admission, the SDK scan or the stop. A failed read,
conflicting work, changed process inventory or expired deadline blocks
the transition before shutdown. Final private inventory checks still apply.

## When automatic admission stops

* A crash after local intent and before dispatch cannot be distinguished
  from a lost remote reply without a recipient receipt. Query the original
  operation and use the [native recovery path](HOST-UPGRADES.md#confirm-a-completed-replacement-without-restarting-services)
  only when the installed operator supports it. Never infer completion from
  a matching version string.
* A direct cold replacement still needs a recipient-qualified operation
  covering the original pair, backend selection, all previously running
  applications, release bindings, retained infrastructure and rollback.
  The older three-build delivery receipt cannot attest that different route.
* Before enabling unattended rollout for a new topology, exercise interruption
  after each persisted intent, lost replies, low space on the target and its
  backing store, a changed owner, failed health checks and a verified return
  on an isolated Linux recipient. Measure preparation time separately from
  the interval between the first stop and final readiness.
