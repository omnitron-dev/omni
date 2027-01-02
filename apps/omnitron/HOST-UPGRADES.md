# Controlled host upgrades

## Published application releases

Run Xec from a built Omnitron checkout connected to the managing daemon. Keep a
local JSON profile per registered stack. Use the actual project path and the
registered recipient ID. The Git provider supports private GitLab, GitHub and
other Git remotes. The project already owns its remote transport settings.

```json
{
  "schema": 1,
  "project": "sample",
  "stack": "production",
  "nodeId": "registered-node-id",
  "repository": "/srv/projects/sample",
  "publication": { "provider": "git", "remote": "origin", "branch": "main", "prefix": "releases" },
  "console": "http://localhost:9800"
}
```

### Ship from a reviewed build

Use the immutable ID printed by the successful build Pipeline. The application
publisher collects the verified files, transfers them through Omnitron Files,
prepares the recipient and publishes the tag on the configured Git remote.
Serving applications keep running during these steps.

```sh
pnpm exec xec release ID --profile PROFILE.json --ship --issuer INPUT.json \
  --out CANDIDATE.json --destination var/lib/runtime/.omnitron/releases
```

The destination is relative to the recipient's Files system root. Use the
registered runtime account's own releases directory. The request names a
specific reviewed run and two clean, physical directories on the controller.
For a producer that writes directly to a private release store, use this shape.

```json
{
  "role": "candidate",
  "runId": "pipeline-run-id",
  "pipelineId": "pipeline-definition-id",
  "revision": "64-character-reviewed-definition-digest",
  "step": "build",
  "commit": "40-character-project-commit",
  "sdk": "40-character-sdk-commit",
  "sourceRoot": "/srv/builds/sample/source",
  "store": "/srv/builds/sample/releases",
  "issuer": { "kind": "store" }
}
```

The named step emits one JSON line with `phase` equal to `qualified`, the
same `role`, `releaseId`, SHA-256 values `manifest` and `declarations` and
integer counts `apps`, `gates` and `statics`. Place the release under
`store/qualified-ID/ID`, including producer logs. Place the declarations at
`store/qualified-ID/.remote-sources/SHA256.json`. The store must be private
to the operator. Intake verifies the manifest, declaration, logs, source and
SDK, then asks Omnitron to verify the artifacts.

On macOS, a dedicated Lima producer can supply the files directly. The
operator's trusted `issuer` object uses `kind: "lima"`, the absolute `cli`
and `home`, `instance`, guest `mount`, filesystem `uuid` and `releases`
directory, physical host `exchange`, its `volumeId`, `backing` volume and
`markerSha256` for the shared STORE.json. The source and store must both
reside on the exchange. Keep this configuration outside the application tree.

If a reply is lost, repeat the same command with the same files. The private
journal looks up the original transfer and preparation by identity. If the
outcome cannot be proved, inspect Files or Deployments before intervening.
For an already prepared release the shorter path starts at verification.

```sh
pnpm exec xec release ID --profile PROFILE.json --dry-run
pnpm exec xec release ID --profile PROFILE.json --finish
pnpm exec xec release ID --profile PROFILE.json --published
pnpm exec xec update stack PROFILE.json ID
pnpm exec xec update stack PROFILE.json ID --review DIGEST
```

The first `update stack` command requests a plan and leaves the serving
release in place. The default mode is `preserve`. Inspect `plan.stop` for
the applications to restart, the retained containers and an empty
`containers` list. Verify the intended return release in `plan.rollback`.
Pass the exact `plan.digest` to `--review` for activation. Xec checks the
preservation proof and the digest again before it submits the request.
For an overlapping deployment add `--transition seamless` to both commands.
Only use `--transition reconcile` on both commands when a full stop has been
reviewed, including for post-write migration recovery. A review of a
different mode cannot authorize the switch.

The annotated tag `releases/ID` binds the source commit to the manifest and
declaration SHA-256 values. Archives remain in the verified store. Publication
requires the current local and remote branch tips to match. A lost reply can
be resolved by repeating the same finish command. Conflicting tags stop it.
No application code, private settings or package contents go to a second host.

### Automatic updates from the local release branch

The [deployment audit](DEPLOYMENT.md) describes the dispatch boundary,
recovery rules and the separate procedure for a platform update.
During activation, Xec records submission before invoking the controller.
On a lost reply it observes the original review. An absent controller
operation is inconclusive even if the previous release still looks healthy.
Run the ordinary command with the original policy to inspect an interrupted
handoff. Do not delete the placement journal to force a retry.

Run from the built controller checkout. A single command follows the registered
branch to a confirmed launch. Add `--watch` for a long-running foreground process
that checks the branch every 30 seconds. The operator owns this trigger. No Git
tag, push, scheduler or application test run is created by the command itself.

```sh
pnpm exec xec update stack-auto /private/operator/policy.json --dry-run
pnpm exec xec update stack-auto /private/operator/policy.json --until build
pnpm exec xec update stack-auto /private/operator/policy.json --until prepare
pnpm exec xec update stack-auto /private/operator/policy.json
```

The two `--until` commands are optional. Use `--until build` to stop at the
Linux issuer checkpoint before copying anything to the recipient. For a short
release window, run `--watch --until prepare` in advance. This stages each new
tip through Files and checks the recipient without requesting a switch. For
a direct gateway with static assets, use `--until prepare --stage-direct-gateway`
from the first delivery. A new preserve activation requests this staging
when it delivers the release itself. An existing preparation keeps its original
inputs. Adding the flag later cannot change the original delivery.
Both modes refuse to resume an outstanding deployment. The ordinary command uses
the same checkpoints, rechecks the serving and staged releases and asks for
fresh admission before activation. A different policy or commit gets its own
build. Step completion events report elapsed milliseconds on standard error.

To replace one existing Lua module on a direct OpenResty gateway, request
the change explicitly on the first Files preparation.

```sh
pnpm exec xec update stack-auto /private/operator/policy.json --until prepare --stage-direct-gateway --stage-gateway-lua
pnpm exec xec update stack-auto /private/operator/policy.json --transition preserve
```

Both peers must support this operation. The review binds the container ID,
its native fingerprint, the observed workers, both configuration trees and
the return release. Only one regular `lua/<name>.lua` file with mode 0644
may change, along with unmounted test scripts under `test/`. The directory
itself must remain mounted read-only inside the container. The recipient
checks write access on the host before the application stop.

Under the retained stop, the recipient publishes the file atomically, checks
the mounted bytes and runs OpenResty configuration validation. A confirmed
rejection with restored files and unchanged workers authorizes a return on
the original stop without changing the static link. Successful validation
permits one reload. Acceptance requires a stable replacement worker group
under the original master. After a successful switch, a return must prove
the inverse file and static selections against the new generation.

A lost reply, incomplete journal or worker drift is inconclusive. Preserve
the stop record, the receiver journal and both builds. Reconcile the same
operation before any further action. Do not send a second signal or widen
the stop to include infrastructure.

#### Recover a refused preparation

Keep the original publication and its private journals. Use the refused
preparation's attempt ID for `ATTEMPT`. Check which recovery applies before
running the review.

* **Archive origin refusal.** If the old controller only understood the
  ordinary launch, capture the failure with `--review-installation` while
  that controller still has its progress record. Install the controller
  that verifies both launch entries before submitting the retry.
* **Direct gateway upload refusal.** First update both the managing
  controller and the installed CLI on the recipient to versions supporting
  gateway preparation review. The original request must have included
  `--stage-direct-gateway --stage-gateway-lua`. The controller checks the
  installed ordinary and request-only trees for every application. A
  progress percentage or an error message cannot authorize recovery.

For a gateway refusal, the preparation protocol determines the evidence
required on the recipient.

* **Protocol 1 (0.4.39).** The private gateway upload directory must contain
  exactly one rejected upload from the attempt window. It must be a regular
  file owned by `root:root`, with mode `0644` and one hard link. Its change
  and modification times must both fall within that window. Its size and
  SHA-256 must match the archive reconstructed from the original static
  files. Leave this file untouched. The recipient reads it as evidence
  and creates a fresh upload for the retry.
* **Protocol 2.** The recipient must have returned a typed refusal before
  publication. The controller records a digest of the static archive and
  the measured seals of both installations for each application. Fresh
  measurements must reproduce that digest.

Both gateway protocols require the same direct selector and serving build
through review and retry. The target directory and its `.delivered` marker
must both be absent. An incomplete publication blocks recovery. A gateway
retry stages only the static files. It never reinstalls applications,
changes the selector or reloads the gateway.

Run the review once and use its returned `digest` for `DIGEST`. Xec recovers
the original staging options from the journal. Omit both staging flags on
these commands.

```sh
pnpm exec xec update stack-auto /private/operator/policy.json --until prepare --review-installation "$ATTEMPT"
pnpm exec xec update stack-auto /private/operator/policy.json --until prepare --retry-installation "$DIGEST"
```

Both commands require the same policy, issuer checkpoint, application
generations, declarations and Files transfers. The first records evidence in
the private policy directory and omits the connection endpoint. The second
rechecks the evidence and reserves a single successor in the controller
journal before staging. It never starts an application or repeats the build
or Files transfer. After a disconnect, use the ordinary `--until prepare`
command to observe the linked attempt. Xec checks the successor against the
recorded review, including the gateway digest when applicable. A missing
result, an interrupted attempt or conflicting evidence blocks recovery.
Retain the journals even if the successor is refused. A watcher cannot
initiate this retry.

#### Activate a prepared release

Activation defaults to `--transition preserve`, including under `--watch`.
The controller checks both releases against the same owner, containers,
configuration, static files and schema. The reviewed plan must stop
applications, retain a nonempty container inventory and stop zero containers.
If either direction cannot retain the infrastructure, activation stops at
review. Xec never retries with a wider scope.

An unchanged application commit is current only when the bound manifest or
the controller's verified source also confirms the exact SDK revision in
`builder.sdk`. A different SDK goes through normal candidate issuance. If
an older controller cannot report the revision, retain the original qualified
manifest on the issuer store for this check.

A worker pool may lack a primary PID. Xec requires its exact handle and
generation on the observed recipient, together with its launch receipt.
Reused artifacts must identify the selected release through their verified
consumer. A missing process identity cannot be replaced by a healthy status.

After an incomplete launch, a running allocation can return only when its
revision has advanced beyond the original stop, at least one application
is absent or definitively down, and the owner accounts for every survivor.
The controller checks the original selection, retained inventory and inverse
startup and gateway plans again. This return requires a fresh application
stop. Only a confirmed refusal before launch can reuse a stopped allocation.
A lost acknowledgement from a fully running launch grants no return.

When the static content changes on a direct gateway, the review binds the
current link, the serving and staged directories, both content hashes and
the corresponding infrastructure digests. A return must show the same
pair in reverse. Changing the link or either directory invalidates the pair.
For a confirmed launch, an automatic health return requires three distinct
failures of one owner probe in the same generation. Stack polling timestamps
cannot advance this count. Missing probe evidence, including readings from an
older owner, leaves an unhealthy launch pending for inspection. Verify that
the recipient reports generation-bound probe measurements before relying on
automatic reversal. Xec rechecks the cause after review and before dispatch,
including on resume. Recovery or replacement of the failed generation blocks
a pending return. Once the controller owns the return, its journal governs
resumption.

The private placement checkpoint saves the cause with the reverse intent in
one write. For preservation, `intent.cause.plan` and `intent.plan` record the
forward and return reviews. `intent.cause.status` records the observation
before reassignment of a refused stop, with process identities and physical
inventory. It omits environments, addresses of nodes and diagnostic messages.
Retain the checkpoint before another deployment replaces it. A checkpoint
without the original cause cannot initiate an unsubmitted return.

Only use `--transition reconcile` after reviewing the need to stop the full
stack, for example to provision changed infrastructure or run migrations.
This allows the controller to stop and replace containers. The controller
still requires admission for the forward and return paths. All transition
options apply to activation and conflict with `--until`.

Inspect a pending handoff with `--dry-run`. The reported `transition` for
pending work is the original mode. A legacy intent that omitted the mode
records a full stop and resumes only with `--transition reconcile`. Keep
the original policy and journal. A mode mismatch leaves the intent intact.

`--transition seamless` requires an owner with two verified listener groups,
an exclusive worker assignment and a plan that stops no applications or
containers. A controller offering only an application stop cannot activate
this mode. Preparation remains available with `--until prepare`.

The private owner contract `installedStandby@2` supports a second handoff
back to a fresh generation on the original ports. The receiver must supply
the stopped generation in `replaces`, the exact serving inventory, and a new
operation ID. Only a return from `deployed-b` can use an explicit zero port
offset. Listeners stay on loopback. The receiver verifies existing socket
units and probes every required operation before retiring the serving group.
The stopped slot remains fenced while its new listeners report `standby`.
After all former PIDs exit, one SQLite transaction rotates both ownership
records. Only then can the new workers receive their grants.

The recipient probes `GET /readyz` on each reviewed loopback HTTP listener.
Each response must be a fresh HTTP 200 JSON object containing the request's
`x-request-id` as `challenge`, the child `pid`, the consumer's `manifestSha256`
and an ordered `ready` list of verified operations. Applications must check
these operations without running background work or submitting transactions.
The probe rejects redirects, changed bindings and responses larger than 32 KiB.

Prefix a required operation with `continuity.` when a request can be retried
across a release boundary. For example, `continuity.orders.submit.v1` must
appear in the receiver's review for the same application and HTTP process in
both slots. A missing operation, a different version, or a move to another
listener blocks the handoff in either direction. Each listener must still
return its own exact ordered list on every challenge. The application must
check the backing service and storage before reporting the operation. The
name alone cannot establish the outcome of an earlier request. First
adoption requires matching coverage of all operations, including those
without this prefix.

Both directions inspect the mounted portal and the same retained resources.
The recipient verifies each release's own static tree before issuing a ticket.
The ticket binds the serving route separately, so a fresh generation on the
return path can still prove the same pair of releases. Standalone preservation
continues to require its original route-specific digest.

Before dispatch the gateway can restore the serving route on its own.
After a lost reply, rejoin the exact transfer. A still-running predecessor
requires a fresh readiness check before retirement. Once ownership has
transferred, recovery verifies the stopped and running plans and the selected
processes even if the new service has degraded. This allows the controller
to evaluate a return using fresh observations of the confirmed launch.
The admission deadline still applies to new transfers.
A changed worker identity or partially failed
activation requires reconciliation. A direct route change or a process
restart cannot reassign the work. The owner contract alone does not grant
a seamless deployment. The controller still needs a receiver review for
both directions and a compatible installed bootstrap. A recipient without
a native installation adapter refuses overlap. A retained assignment still
governs stop requests after a backend restart.

An initial listener review applies only to the original process generations.
The first transfer ticket expires at or before that review's deadline.
The recipient checks the local rollback grant and live worker facts again
before starting passive processes and before retiring a running predecessor.
After draining the original listeners, the recipient verifies the selected
sockets and operation readiness again. If this first check after draining
fails, it restores the previous route before sending any retirement request.
If a dispatch acknowledgement was lost and the predecessor is still running,
the recipient verifies the selected sockets, drains the original listeners
again and checks readiness before rejoining the same operation. Once retirement
is underway, recovery can only rejoin its recorded operation. It cannot use
the original grant to start another generation.
Before gateway adoption and again before preparing request-only processes,
the recipient compares both operation lists for every pinned HTTP process
by application and process name. The sets must match in both directions.
Each release retains its own order for the readiness response. Matching
lists alone cannot establish exclusive worker ownership or safe retries.
After delegation the recipient verifies its durable assignment against the
original admission, both installed releases, the selected route, the running
generation and the retired predecessor. A return to the original ports also
requires a fresh assignment. A missing or changed admission for a recorded
slot blocks confirmation, even when the gateway responds.

Both preservation modes persist the reviewed pair before submission. Resume
with the same mode. After confirmation Xec requires three matching healthy
observations at least five seconds apart. A repeated unhealthy application
on that exact launch, with infrastructure still ready, requires a fresh
reverse review of the same owner, inventory and release pair before returning.
Unknown or degraded observations do not initiate a return. An ambiguous
operation keeps its journal for reconciliation. A confirmed return blocks
automatic activation of the same unsuccessful source commit.

If a new migration requires post-write recovery, `--transition reconcile`
allows Xec to find a successful rehearsal for the recipient and exact
candidate manifest.
The matching runs must agree on the return release, its manifest and the
commit of the probe. A separately reviewed probe can have a different
commit from the candidate. Historical runs supply that commit only when
the controller can verify their pinned qualification command. The controller
reopens the proof, and Xec checks the prepared return manifest before dispatch.

For a deployment with qualified post-write recovery, Xec also observes
the candidate and the return release until each has three healthy samples
at least five seconds apart. Three consecutive unhealthy samples for the
same application on the confirmed candidate trigger a recheck of that
launch and a new controller review of the qualified return release.
The return must match the prepared digest and name the candidate as its
predecessor. Xec persists this review before dispatch and resumes observation
after a lost reply. It never switches back automatically from that return.
Monitoring ends once verification succeeds. This migration path requires
its own admission and cannot be combined with either preservation mode.

An interrupted issuer can resume the original job once when the controller
reports no blocked effects. Xec records the recovery digest before dispatch.
After a terminal workspace capacity refusal, first restore capacity. With
the preparation watcher running, use `--until prepare --retry-capacity RUN_ID/STEP`
on the same policy. Only a complete, untruncated final JSON observation with
`phase=staging-capacity` and integer `available < required` can qualify. Xec
compares the entire saved graph and checks that no subsequent step began.
The previous run stays failed. The watcher admits a separate, isolated
attempt and retains the old run, review, capacity and recovery evidence.
It cannot repeat this for the same candidate or activate a release.

Keep the policy and issuer definition in owner-only files outside the project.
Set `schema` to 1. Embed the registered profile above as `profile`, specify the
Files `destination` and use one physical, private `directory` for the recipient's
lock and checkpoints. The `builder` object holds the following fields.

| Field | Meaning |
| --- | --- |
| `template`, `sha256` | Absolute path and SHA-256 of the reviewed Pipeline JSON |
| `base`, `sdk` | Full Git revisions for the issuer's existing baseline and frozen SDK |
| `input` | Host directory exposed read-only inside the build VM |
| `publisher` | Optional native Linux issuer pin. Set `directory` to the physical output directory of `update fetch` containing `NATIVE.json`, `runtime/` and `runtime.tgz`. Pin `commit`, `archive` and `runtime` from the verified receipt. Set `cli` to the SHA-256 of the verified `runtime/packages/0/dist/cli/omnitron.js`. |
| `store`, `issuer` | Private release store and Lima configuration above, with the job-specific releases path supplied by Xec |
| `step` | Last local Xec step, emitting the qualified candidate record |

The definition starts with the pinned `check-build-issuer` step followed by a
linear chain of local Xec steps with zero retries and only the manual trigger.
Template parameters are `{{commit}}`, `{{short}}` (12 hexadecimal digits),
`{{tree}}`, `{{bundle}}` (the commit plus `.bundle`), `{{bundleSha256}}` and
`{{attempt}}` (the run UUID without hyphens). Place issuer output under
`mount/candidate-{{short}}-{{attempt}}/releases`. The approved workflow owns
test selection, its offline dependencies and capture of release declarations.

For a pinned publisher the template must bind `{{publisherCommit}}`,
`{{publisherArchive}}`, `{{publisherRuntime}}` and `{{publisherCli}}`. The
review checks the CLI against the pinned build and runtime before submitting
the pipeline, including when a staged archive already exists. Xec stages the verified
`issuer-{{publisherArchive}}.tgz` in the read-only input before the run.
Verify both the archive and extracted runtime in the VM. Rotating this pin
does not change the SDK used by the application.

For a vendored SDK the reviewed issuer may set `OMNITRON_ISSUER_SDK_RECEIPT`
to `{{sdkReceipt}}` on its isolated builder process. Xec derives this value
from the verified serving manifest before submitting a run. Keep it in the
operator-owned template. The build request cannot supply it. The issuer
rechecks the upstream Git tree, ref and commit, each committed archive and
lockfile SHA-512, package metadata and target runtime including the Node
executable. A match records `omni.reproduced.verifiedManifestSha256` and
reuses the previous reproduction. A changed input or unavailable receipt
requires a full reproduction. A conflicting manifest stops the run.

Dry run reads the branch, validates the workflow graph and checks live evidence.
For an unchanged version the owner must confirm the selected manifest and every
running generation. The local manifest fast path also matches each archive hash.
For a new version Xec requires a clean fast-forward, captures an immutable checkout,
and records the Pipeline run ID before starting work. It stages one candidate while
the incumbent serves. Interrupted Files transfers retain their offset. A pause or
cancellation stays in effect. Restart with the same policy to recover a lost reply.

The controller must admit both directions before stopping the stack. For added
migrations, run with `--transition reconcile`. Xec looks for a successful,
unambiguous rehearsal of that exact release
using its own probe commit among the last 100 deployment activities. For a distinct
probe revision, `recoveries[fullCandidateCommit]` may specify `release`, `runId`
and `probeCommit`. Missing recovery evidence leaves the incumbent running.
The controller verifies the proof against the source, recipient and registration.
Never change policy while an operation is outstanding.

A newer tip supersedes a candidate before the stop. Once the controller owns the
stop, Xec completes that exact operation first. For an unsuccessful partial launch,
the native reverse review must identify the failed forward review and its pinned
return. A confirmed rollback blocks repeated rollout of the same commit. Uncertain
ownership, conflicting receipts, a manually stopped stack or an unverified return
stop automation. Inspect the original Deployments and Files records in that case.

After a full stop, a failed frontend delivery or incomplete installation can
leave the selected release with no application processes. The controller
records a typed refusal only before dispatching application migrations or
launch. Xec sends `observeRefusal` on full-stop submissions so a lost reply
cannot trigger another installation after that refusal. The controller checks
the original completed stop, the recipient's stopped revision, inventory,
selected manifest and prepared return. When the forward review required
migration recovery it reopens the same proof before admitting the return.
Xec checks the refusal again before saving the reverse review. A timeout,
an empty process list or error text alone never grants this authority.
Use a matching controller and Xec version for this operation.

### Qualify migration recovery

For a reviewed additive change on one immutable recipient, see
[preserved migration admission and failure handling](./PRESERVED-MIGRATIONS.md).
The application owner must support writer fencing, durable execution
receipts and protected record replay. Direct registry builds with reviewed
handler changes use the committed SDK inventories and the same candidate
and return SDK. The vendor workflow below applies to vendored inputs.

For schema changes, retain the previous issuer receipt as SERVING.json.
When a return build needs a different vendored SDK, check its proposed inputs
against the exact candidate commit before writing any consumer files.

```sh
pnpm exec xec adopt-sdk --project PROJECT --qualification VERIFIED_SDK \
  --revision SDK_COMMIT --manifest SDK_MANIFEST_SHA256 --scratch PRIVATE_SCRATCH \
  --recovery-from CANDIDATE_COMMIT --offline --dry-run
```

Use a clean consumer checkout at the full candidate commit. The recovery check
compares the vendor index, workspace overrides, changed package manifests and
the complete resolved lock using the same metadata comparison as the release
verifier. A changed package script or unrelated dependency blocks the update.
Keep `--recovery-from` when applying a reviewed SDK change. The preview records
the previous SDK revision, previous and proposed lock digests and number of
changed archives. It creates no release or recovery authorization. Qualification
still verifies the committed trees, reproduced packages and application data.

To keep the candidate checkout in service, take `recovery.snapshotDigest` from
the preview and pin the reviewed inputs separately.

```sh
pnpm exec xec adopt-sdk --project PROJECT --qualification VERIFIED_SDK \
  --revision SDK_COMMIT --manifest SDK_MANIFEST_SHA256 --scratch PRIVATE_SCRATCH \
  --recovery-from CANDIDATE_COMMIT --offline --recovery-snapshot SNAPSHOT_DIGEST
```

This recomputes the preview and checks every affected path in a private Git
index. It writes one local source commit under
`refs/omnitron/recovery/CANDIDATE_COMMIT` with the candidate as its parent.
It leaves the current branch, worktree and user index in place. A matching
repeat returns the same commit. A conflicting ref or changed input fails.
Use `snapshot.commit` and `snapshot.tree` to review the separate return
issuer. The source pin does not run a build, publish a release, or authorize
a deployment. The next step requires a matching SDK on the isolated issuer.

Save the exact JSON output of the snapshot command as `SNAPSHOT.json`.
To prepare a detached source checkout and the issuer input, use the enrolled
candidate policy for the repository, candidate SDK and mounted directories.

```sh
pnpm exec xec recovery-export POLICY.json SNAPSHOT.json --dry-run
pnpm exec xec recovery-export POLICY.json SNAPSHOT.json --review RECEIPT_SHA256
```

Compare the preview's base, return commit, tree, SDK and paths against the
reviewed inputs. The `review` field is the SHA-256 of the entire snapshot
receipt, including its final newline. The export imports the delta into a
fresh repository containing only the candidate as its base and recomputes
the SDK changes before staging. A repeat checks the existing checkout and
bundle without replacing either. The issuer must import the recorded return
ref with the candidate as its only prerequisite. Keep the candidate branch
selected. A staged result has `issued: false` and cannot authorize activation.

Keep the export JSON as `STAGED.json`. Prepare a private issuer workflow
with the same enrolled build VM, a separate `build-return` step, the exact
candidate as the bundle base, and a verified mirror of the new SDK on the
issuer. The workflow must check the registered branch against the candidate
and bind its build to the detached return commit. The output directory under
the issuer mount is `return-<12-character-commit>-<run-UUID-without-hyphens>/releases`.

```sh
pnpm exec xec recovery-issue POLICY.json SNAPSHOT.json STAGED.json \
  --template RETURN-WORKFLOW.json --dry-run
pnpm exec xec recovery-issue POLICY.json SNAPSHOT.json STAGED.json \
  --template RETURN-WORKFLOW.json --review ISSUE_DIGEST > RETURN.json
```

Review the workflow contents, template hash, both source revisions, bundle
hash and steps before using the new `review` value. The preview checks local
inputs only. The return run uses fresh SDK reproduction and shares the
placement lock with automatic deployment. An interrupted call rejoins the
recorded run. A changed workflow or source requires reconciliation. Success
prints an issuer receipt after verifying and collecting the release. It also
saves the exact request at the private `intake` path shown by the preview.
Use that path as `RETURN-INPUT.json` for a subsequent delivery through Files
before requesting recovery on the serving node. The serving selection stays
in place.

If the return run failed at `verify-sources` with a recorded `source-space`
shortage, restore capacity on the issuer staging volume. Review the failed
run ID and its recovery digest. Use the same inputs and issue digest with
`--retry-capacity FAILED_RUN_ID/RECOVERY_DIGEST` once. This requires a single
failed run, the exact verified checkout, and evidence that the publisher
never started. Xec checks the guest volume and saves the predecessor with a
new run ID before submitting work. After an interruption, rejoin with the
ordinary `--review` command. A second replacement is refused.

For a separately completed return Pipeline, collect its reviewed request
with `release-intake` instead. Use the receipt from either path to generate
the single-step qualification definition in a private directory.

```sh
pnpm exec xec release-intake PROFILE.json RETURN-INPUT.json \
  --out RETURN.json --destination var/lib/runtime/.omnitron/releases
```

```sh
pnpm exec xec update plan-recovery PROFILE.json --incumbent SERVING.json \
  --candidate CANDIDATE.json --recovery RETURN.json --probe FULL_SHA \
  --qa-node ISOLATED_NODE --out PRIVATE/qualification.json
```

Planning reads the issued stores and can run while Files is transferring the
return package. The command leaves QA access and execution unchanged. Review
and run the resulting definition through Omnitron Pipelines on the enrolled
isolated node. Use the UUID of its successful run.

Include `--recovery-release RETURN_ID --recovery-run RUN_ID
--recovery-probe FULL_SHA` on both update commands. The first call verifies the
release and returns the stop, rollback and review digest. Review the impact
before the second call. The daemon owns the operation and its checkpoints.
Inspect Deployments after an interruption and repeat the plan before resuming
the same review. Completion requires current owner evidence for each healthy
generation on the selected manifest.

### Retrying a write after the response is lost

Use protocol 3 in the reviewed `.omnitron/recovery-qualification.json` to
exercise an idempotent write across releases. The probe runs through
`.xec/rehearse-post-write.ts`. Set `replayRecordSet` to one of the protected
`recordSets` whose records represent individual completed operations.
The existing protocols 1 and 2 do not certify this retry.

When the candidate is already built, pin a separate probe against that
exact clean primary `main` commit. Put the policy JSON and Xec TypeScript
in two private regular files inside a private external directory (0700).
Use a pinned QA image matching all three releases. For example, run

```sh
pnpm exec xec recovery-probe --project "$PROJECT" --candidate "$CANDIDATE" \
  --scratch "$QA" --policy "$QA/policy.json" --source "$QA/probe.ts" --dry-run
pnpm exec xec recovery-probe --project "$PROJECT" --candidate "$CANDIDATE" \
  --scratch "$QA" --policy "$QA/policy.json" --source "$QA/probe.ts" --review "$REVIEW"
```

Compare the returned file hashes, image and record sets with the inspected
inputs before using `review`. The second command pins just those inputs under
`refs/omnitron/qualifications/post-write-<review>` with the candidate as
the only parent. It preserves the current branch, index and SDK return
reference. Repeating the same review reuses its commit. Supply the resulting
`commit` as `--probe` to `update plan-recovery`. Pinning checks syntax and
provenance. Only the isolated qualification run can confirm replay behavior.

During the full rehearsal the worker supplies `replay.key` (a fresh UUID)
and `replay.recordSet` to the candidate in `candidate-write`. It gives the
return release the same key in `recovery-read`, without telling it which
result to expect. A second key covers `recovery-write` and `recovery-replay`.
Each time, submit the request through the application using the same
business inputs and idempotency key. Read the resulting identity from the
application response and measure committed records independently.

For those four observations include `verification.replay` with exactly
`key`, `recordSet`, `requestSha256` and `recordId`. Hash the same canonical
business input on both attempts, excluding transport metadata. The first
attempt must add exactly one record in the designated set with the
returned identity. The retry must return that identity for the same input
and leave every protected set unchanged. A changed verifier requires a
new qualification run. These checks cover the records measured by the
probe. External effects require their own evidence.

## Managed backend rollout

The local controller replaces its backend through its independent supervisor.
Remote managed Linux backends use `fleet rollout` and the Console's **Managed
backend updates** panel. A guardian that predates `kernelHandoff@1` needs a
separate, qualified native guardian transition first. `fleet upgrade` and the
Console's advanced workspace source bundle controls retain the coupled-host
workflow described below. They do not substitute for a managed backend handoff.
The [operator procedure](https://omnitron.dev/docs/omnitron/backend-handoff)
contains the operation table, exact commands and review steps.

For a Linux receiver with three roles on the same baseline, run
`pnpm exec xec update qualify VERSION --node NODE --baseline NATIVE.json --managed-registry`.
Use the retained native receipt from the installed release. Xec reads the
running role builds and Node version, verifies the publication, checks CI and
requests the transition and return with the exact previous artifact. The
checkout must have a verified local archive reader in the development cache.
The reader defaults to the receiver revision. Set `--reader-commit SHA` to
choose a different verified reader. Repeat the command to follow the same
request after a lost response. It returns a sealed runtime directory without
activating any service.

If `main` has advanced since publication, `update qualify` verifies the
published commit is an ancestor and compares the Linux workflow, registry
bootstrap and runtime checks at both commits. The checkout must contain both
Git objects. The receipt records the exact runner revision in `workflowCommit`.
Source CI, the build and the installed runtime remain pinned to `commit`.
Repeat `update qualify` to resume a request pinned to a later runner revision.

To reuse a completed Linux qualification for a specific receiver, run
`pnpm exec xec update fetch COMMIT --previous PREVIOUS --node-version VERSION --run RUN_ID`.
The command checks source CI, the exact handoff and return, and the native archive.
Add `--wait` to follow the existing runs and fetch the archive as soon as both succeed.
It uses the sealed local build of COMMIT in `OMNITRON_DEV_CACHE` to extract the archive.
With `--reader-commit SHA` it can reuse an existing local build for extraction.
The reader's file digests, source revision, clean build stamp and native runtime must match.
The downloaded build always has to match COMMIT and the qualification run.
After publication, pass the returned `runtime` directory to
`pnpm exec xec update plan VERSION --node NODE --runtime DIRECTORY --managed-registry`.
VERSION is the exact published package version. The plan resolves its source
and checks the inventory in the configured release channels before importing.
Review the returned ID, recipients and runtime digests. Start that plan with
`pnpm exec xec update apply ID --release VERSION --managed-registry`.
After an interruption use `pnpm exec xec update status ID` and reconcile an
uncertain outcome. The rollout covers the backend. An owner or guardian
change has its own runtime update plan.
Use `omnitron --json remote status NODE` before and after activation to compare the
backend build, execution owner and guardian PID. The response includes the route used.

If the candidate fails before selection, the supervisor may restart the original
backend and advance the selection revision once. Fleet confirms this rollback
only during the original dispatch. It requires the supervisor's restoration
reply and two matching observations of the original installation, the new
controller grant, healthy applications and the same resident owner. A single
revision advance after a lost reply leaves the outcome uncertain. Inspect the
existing operation before issuing another update.

`fleet upgrade --dry-run <node>` lists transport eligibility using the controller's
registered inventory, including when the controller runs from an installed runtime.
An explicit source-version comparison requires a build workspace.

A standalone controller can update up to 128 registered remote Linux servers.
Each target needs an enrolled, independently verified SSH host key, a healthy
resident owner and an independently stoppable guardian. The controller excludes
itself by execution-owner identity, including alternate registrations. Elected
controller clusters need recipient-side fencing across leaders and remain outside
this fleet workflow.

Planning binds the source commit, ordered targets, staging choice, pinned SSH
endpoint, both runtime digests, selection revision, backend PID, owner and complete
application/worker inventory, effective configuration digest and exact cancellable
backup attempts. Staging verifies and installs a catalog artifact
without selecting it. The first guardian bootstrap cannot rely on a handoff
protocol the incumbent does not implement. Prepare its management runtime through
the separately qualified native installation path.

Use `omnitron fleet rollout plan <commit> <node> --stage --wait` to install
the matching catalog build and review the candidate. Apply the resulting plan
separately when the owner is ready for a handoff. The SSH login holds the
machine deployment lease. On a Linux host enrolled through a dedicated service
account, SFTP places the qualified archive under the login's protected
`/opt/omnitron/locks` directory. The receiver gets one read-only file
descriptor. It rechecks the enrolled UID, GID and instance home, drops to that
account before using its Node. The receiver verifies the private extracted
tree, flushes its contents, atomically renames it into the registry, and
independently verifies the installed release. Allow space for the compressed
archive on the administrative filesystem and one expanded tree on the runtime
filesystem, each with 256 MiB headroom.
Large inspection and receiver programs use SHA-256-checked SSH channel data.
The recipient verifies the complete script before its execution.

After a lost staging acknowledgment, read `omnitron fleet rollout status <id>`.
Retry the original request ID to retrieve its receipt or finish an interrupted
preflight on the pinned endpoint. A terminal blocked plan keeps its original
result. To check again, run `omnitron fleet rollout plan <commit> <node> --stage --wait`
with a fresh request ID, or open **Plan update** in Console and select staging.

On a witnessed passive installation, the node records the command identity
before execution. A separate supervisor records successful exit after the
receiver has published, verified and cleaned up. If the lease worker disappears,
the next staging plan can use that completion record once the original lease
expires. It verifies the installed tree against the controller catalog, the
registered SSH endpoint, the service owner and the original selected revision.
The node then compares the exact intent and completion again under its locks.
A confirmed installation proceeds to review with the existing candidate.
Activation requires a separate apply.

An active writer, a missing completion witness or changed evidence keeps the
machine fenced. Older execution records carry only a token, command ID and
deadline. An expired lease, an unlocked guard or an existing candidate cannot
establish when that command finished. These cases require independent host
inspection before recovery. The installed administrative CLI provides
`omnitron --json service inspect-stage-fence` on Linux. It holds the
deployment and execution locks together while it reads both original
records and checks the absence of a completion witness. It verifies the
passive-stage purpose, matching tokens and original schema-1 encoding on
the recipient. The output contains the two SHA-256 digests, the historical
command ID and timeout, the current Linux boot ID and an application-specific
digest of the machine ID. The reader requires util-linux flock, procfs and
an existing root-controlled lock directory on ext, XFS or Btrfs. A busy
lock, a completion entry or unsafe file metadata causes the read to fail.

Fleet can request that observation using a qualified Linux build in the
controller catalog. Provision the inspector while preparing the host. Use
the reviewed Linux runtime from the normal Git build and a root-controlled
copy of its complete tree. As the host administrator, use a separate instance
to install the inspector passively:

```sh
OMNITRON_HOME=/root/.omnitron-maintenance \
  "$verified_runtime/node" "$verified_runtime/packages/0/dist/cli/omnitron.js" \
  --json backend install "$verified_runtime"
```

Match the returned `id` to the catalog artifact and verify `selected: false`.
The server needs a private physical `/root` (UID 0, mode 0700). Run
`omnitron --json fleet rollout inspect-stage-fence NODE --inspector ARTIFACT_SHA256`
on the controller. It executes the exact sealed CLI under the pinned
administrator SSH login and rechecks the registration and session before
returning the report. Only the observation crosses SSH. For an older
recipient without a preinstalled inspector, use its existing authorized
read-only diagnostics. A Fleet inspection does not stage software.

Before planned host maintenance, add `--record UUID` to retain the first
observation in the controller's Fleet journal. Choose the UUID before
submitting the command. The journal binds it to the authenticated
administrator, node registration, SHA-256 of the complete registered
endpoint, inspector artifact and the measured host evidence. The local
administrator socket records its shared identity, `omnitron-local`.
If the response is lost, repeat the same command with the same UUID. It
returns the original observation and recording time even if the node is
offline. A changed binding is refused. Omit `--record` for a fresh reading
or choose a second UUID to retain a later reading.

### Recover an interrupted passive stage across a planned Linux reboot

During the same boot as the recorded observation, use the same Fleet
administrator, registered node, artifact and observation UUID to prepare
the recipient. This requires an independently qualified administrative
runtime with the recovery command installed.

```sh
omnitron --json fleet rollout recover-stage-fence NODE prepare --record UUID --inspector ARTIFACT_SHA256
```

The recipient holds both deployment guards. Its private recovery journal
retains the bytes of the lease and execution record. The account enrolled
through the administrative login uses the ordinary runtime selection lease
to confirm its current artifact and revision. Both systemd units must be
running with that account and see the same registry file. A pending
activation or an unrelated installation lease requires its own recovery.
Wait for the `prepared` receipt before starting the approved reboot.

If the enrolled runtime still reports an installation PID, the Linux service
operator can review that instance from a verified administrative image.

```sh
omnitron --json service recover-installation --check
omnitron --json service recover-installation --review REVIEW_SHA256
```

Compare the reported UID, Linux boot, PID, installation time and selected
artifact and revision with the deployment record before submitting the review.
This operation requires an ordinary installation lease whose PID has exited.
A live or indeterminate PID, a scoped Fleet lease, a pending activation or
changed evidence prevents retirement. The instance archives the original
record and removes that lease in one transaction. Retrying the same digest
returns its original decision even if another installer has since started.
The Fleet machine observation still needs its own `prepare` and `finish`.

Once the same Linux host has booted again and its two units are ready, run

```sh
omnitron --json fleet rollout recover-stage-fence NODE finish --record UUID --inspector ARTIFACT_SHA256
```

The recipient checks the machine identity, both boot IDs, both original
records and the service account's confirmed selection. It records the
interruption durably, then retires the old lease before withdrawing its
execution fence. The command outcome is `unknown`. The authenticated
receipt can be retrieved by repeating the same request after a lost reply.
A new Fleet plan can then acquire a fresh lease through its ordinary path.
The previous Fleet rollout keeps its original terminal result.

The original Fleet passive-stage implementation in `da5c06db` acquired
one fresh token before dispatch. The contention wait introduced in
`0ca574d9` retries with a new token and ends at dispatch. The witnessed
installation protocol added in `5dd53443` rechecks completed installs
before granting a lease. Each path requires a confirmed acquisition before
any guarded work. A late renewal or command from the interrupted attempt
requires its original live lease. Schema 1 contains no historical selection,
exit status or Fleet request ID.

The plan receipt reports the receiver exit status,
elapsed time and last observed installation step when available.
After the machine fence is settled, a service owner with the verified runtime
tree already on the node can use `omnitron --json backend install <runtime>`
and check the reported digest, `selected: false`, and original selection
revision with `omnitron --json backend installation`.

CLI and Console read the same durable plan ID and per-target outcomes. CLI omission
of node arguments retains its public meaning of all registered remotes in name
order. Console requires explicit targets or **All registered remote nodes**.
Aliases resolving to the same target and ambiguous selections refuse before
planning. Administrative authority is revalidated before staging and dispatch.
Viewers and operators can inspect receipts without gaining activation rights.

Guardian preparation installs a sealed management artifact and records its native
stop boundary. The authenticated serving backend supplies its public socket path;
reading that address does not require a recovery certificate. A controller with
`backupHandoffProtocol: 1` also records the exact owned backup attempts that the
transition may cancel. `backend guardian apply <plan> --check` performs read-only validation
of a prepared plan using the same guards as apply. It requires `checked: true` for
a fresh approval. A completed receipt reports `checked: false`. Apply rechecks
under the installation lease before retirement and changes only the guardian job,
retaining the selected backend and execution owner.

Apply passes those exact references to the existing backend handoff. Completed
attempts are observed without cancellation; a new or changed active attempt needs
a new review. The handoff drains owned backups, then obtains its strict checkpoint
before retirement. Unknown outcomes, restores and foreign operations remain
blockers. A lost preparation acknowledgement leaves `preparing`; continuation
must observe the original controller's ticket and cannot send preparation again.

Warm backend and fleet updates use `backendHandoffReviewProtocol: 1` on both the
serving controller and guardian. Their read-only review uses the same ownership
observer as local runtime review and the same snapshot builder as recovery and
handoff. It can describe exact owned backups while recovery remains `pending`;
it never publishes a ready certificate or permits retirement. A controller or
guardian without this protocol refuses before cancelling work.

`backend upgrade --check --json` exposes the reviewed controller grant,
configuration digest and backup receipts. The private resolved snapshot stays on
the node. A standalone upgrade takes a fresh review by default. To apply the
exact check that an operator approved, keep its JSON response in an owner-only
file and pass it to the upgrade. The guardian checks that the target, controller,
configuration and scope of backup cancellation still agree before draining.

```sh
umask 077
omnitron --json backend upgrade "$dist" --check > backend-check.json
omnitron --json backend upgrade "$dist" --from-check backend-check.json
```

Managed plans retain these values, and CLI and Console display the
per-node cancellation scope before applying. A completed attempt is observed;
new attempts, changed revisions, unknown outcomes and foreign operations refuse.
The guardian revalidates admission under its native operation boundary. It
performs candidate verification and read-only infrastructure adoption once there,
instead of repeating the same native probe in the delegating CLI.

After CAS cancellation and ingress drain, preparation freezes project and
infrastructure ownership and obtains the owner ticket. The exact frozen checkpoint
must retain the reviewed controller PID/grant, registry digest, effective project
and watch definitions, resolved infrastructure declarations and native IDs,
execution environment and complete application inventory.
The candidate validates every native infrastructure resource in that checkpoint
before retirement. This final check is necessary: health observations can advance
between read-only review and freeze. It is not replaced by a cached probe or a
previous recovery certificate.

A lost preparation reply is never replayed or guessed to have failed. Inspect the
original backend ticket and private checkpoint. Automatic rollback may follow the
successor's exact grant while preserving the reviewed configuration, but its backup
list is empty: it cannot cancel attempts started after review. Such a backup must
finish before rollback. Historical plans without admission remain readable and
require a new plan before activation.

Normal pool recycling can invalidate a reviewed inventory. Before dispatch, a
stale owner/PID/inventory/selection refuses the operation without handing off.
Prepare a fresh guardian or fleet plan and review its new identities. Retain the
old receipt. Once dispatch may have occurred, follow the original running
operation or reconcile its uncertain outcome before updating that recipient.

Reconciliation distinguishes the original runtime with its original PID/revision
(unchanged) from a verified return after activation (`rolled-back`). An unchanged
target is recorded as `failed` with its evidence, rather than as a rollback. A failed
batch can include an earlier successful target and unattempted later targets.
CLI and Console preserve that per-target result. Reconciliation observes outcomes
without replaying activation or restoring application data.

### Updating a different node after a lost reply

The controller runs one preflight or activation at a time. If a handoff
remains uncertain, keep the original ID. To update an independent machine,
select it explicitly in **Plan update** or run
`omnitron fleet rollout plan COMMIT NODE --stage --wait`. Review and apply the
new plan as usual. A fleet-wide request that includes the unresolved node
still stops. Use `omnitron fleet rollout status ID` to reopen the original
receipt after the latest view has moved to the new plan.

The controller retains the dispatched node ID, SSH address and port, host
key and execution owner. A match on any of these identities blocks the
recipient, including aliases and plans reviewed before the lost reply.
The receiver's owner is checked before uploading an archive. A live writer
or ambiguous dispatch evidence still blocks the queue. Interrupted work
between dispatches requires `omnitron fleet rollout reconcile ID`.

The journal preserves each unresolved dispatch separately. Reconciliation
settles only the selected ID. Unattempted nodes require a fresh plan. Before
rolling back to a controller with a single rollout slot, reconcile outstanding
operations. That controller refuses an index with multiple pending IDs.

### A different installation replaced a lost handoff

First use ordinary reconciliation. If a separate maintenance operation later
replaced all three roles, review the currently installed full commit and the
old operation ID. Run the following from the controller.

```sh
omnitron remote status NODE
pnpm exec xec update status ID
pnpm exec xec update reconcile ID --superseded-by INSTALLED_COMMIT
```

The equivalent CLI command is `omnitron fleet rollout reconcile ID
--superseded-by INSTALLED_COMMIT`. Supply the 40-character commit serving now.
The old writer must have stopped. The registered node must show a new owner,
a distinct artifact and a later selection revision. The original operation can
select its candidate once and return to its previous artifact once. At exactly
two advances, Fleet also records the immediate predecessor from the settled
registry. The two slots must be distinct and both must differ from both artifacts
of the old operation. Missing or ambiguous history keeps the operation open.
Beyond two advances, the old operation cannot account for the revision.
Two observations under the same deployment lease
must agree on the roles, application inventory and backend admission. A changed
endpoint, ongoing backup or unhealthy service blocks completion.

The old batch ends as `failed`. Its target retains the original reason and
the replacement evidence in `supersession`. A successful command confirms this
recording only. The original outcome remains unknown. No remaining target
starts and no runtime changes. After an interrupted reply inspect the same ID.
Prepare a fresh plan for the next published version.

Activation proceeds sequentially and verifies readiness and ownership between
nodes. Business acceptance, such as a new committed replication watermark or a
public transaction, remains an external gate. Use a separate one-node plan before
advancing to another node when that evidence is required. Reversing an accepted,
healthy target uses a new plan for its retained previous artifact. Owner updates,
Node changes, schema changes and the first coupled-to-resident transition remain
separate maintenance operations.

When an additive database migration names a compatible rollback release, qualify
the candidate against that exact sealed release. The migration check opens the
candidate registry with the rollback writer present and exercises both writers
before and after expansion. Existing Pipeline runs retain their admission
records, including older runs created before admission was recorded.
On a worker, the native test also compares every SQLite migration row before
the guardian change. It verifies the checksum and execution order of the
reviewed addition at backend activation and retains its timestamp through
rollback, crash recovery and restart. The owner replacement and local update
fixtures apply the same check at the first candidate backend startup. Each
later owner change must preserve the complete recorded journal.

If fleet planning reports a missing `backupOperations` counter, the serving
backend cannot account for active backups. Waiting for a quiet interval cannot
add that capability. The named counter identifies a protocol gap. A report such
as `fileTransfers=1` identifies work the operator can observe to completion.
For a protocol gap, retain the staged runtime and prepare a native maintenance
transition with the service owner, including the exact previous role bindings
and the recovery path for data written during the transition.

### Linux service identity

Give the resident owner and backend a dedicated system account with a private
home. Prepare their system units as that account with
`omnitron service install --scope system --prepare`. The plan emits both units
and the private supervision record. Review the unit contents before installing
them with administrative privileges. systemd uses the account's primary GID.

For a new resident slave, initialize the account **before** preparing the
units. Give the dedicated account its own verified unpacked runtime tree
outside `~/.omnitron`. The account must own the entries, with no group or
other write access. From the directory containing `RUNTIME.json` and `node`,
set `SRC` to its physical path and `HASH` to the approved full runtime hash.

```bash
"$SRC/node" "$SRC/packages/0/dist/cli/omnitron.js" --json backend install "$SRC"
"$SRC/node" "$SRC/packages/0/dist/cli/omnitron.js" --json backend select "$HASH"
```

The first selection writes
`~/.omnitron/runtime/bin/omnitron`. Use that launcher for the following steps.
Do not run `up` to initialize this host. Both the system and the account's
user manager must confirm the absence of both roles.

1. Run `omnitron --json service initialize-system-slave --check`. Check the
   account, home, selection, launcher and proposed configuration digest.
   The fixed policy selects the slave role and enables resident execution.
   Its initialization timestamp is the original bootstrap selection time.
2. Run `omnitron --json service initialize-system-slave <review>` with that
   digest. This creates the private `config.json` under the installation
   and policy locks. No service starts. For a lost reply, repeat the same
   digest before proceeding and require `initialized`. A missing or different
   file with a retained `runtime/initial-slave.json` intent requires
   reconciliation. Existing configuration is never replaced.
3. Run `omnitron service install --scope system --prepare` in plain output
   mode. The private record has its own review and uses a different digest.

For the **first** private record on an empty Linux host, use the selected
`~/.omnitron/runtime/bin/omnitron` launcher for preparation and both commands
below. Run all three as the same dedicated non-root account, with its normal
login home and the same clean environment. The initialized slave must have
`executionHost.enabled` set to true and the default `execution/` directory.
Both roles must use the first selected bootstrap runtime (revision 1, no
predecessor). Keep both native registrations absent throughout publication.
The system and login user's systemd managers must both be reachable and
report both roles missing, inactive and without pending jobs or overrides.
An unavailable user bus stops the procedure.

1. Run `omnitron --json service publish-initial-system-plan --check`.
   Review the account, home, selector and SHA-256 values for the policy,
   launcher, private record and both units against the prepared files.
2. Pass the exact reviewed digest to
   `omnitron --json service publish-initial-system-plan <review>`.
   A `published` result confirms the private record under the installation
   lease. The command creates the private execution directory if needed.
   It does not install units, reload managers, enable jobs or start services.
3. If the reply is lost, keep the prepared files and native managers
   unchanged and use the same digest again. The command verifies the original
   publication against its retained `runtime/initial-supervision.json`
   intent. An incomplete intent, changed file identity or earlier registration
   requires reconciliation. Preserve that evidence and stop on any mismatch.
   Later replacements use `publish-system-plan` with both predecessor and
   target digests.

For first registration, pass the confirmed publication to the administrator.
Encode its exact `.data` as compact UTF-8 JSON in the original key order,
without a trailing newline, then unpadded base64url. Keep this value in
`P`. Retain the replies outside the service home. Leave the service home
and runtime unchanged until both units are confirmed.

Run the independent, verified administrator copy in `ROOT_RUNTIME` directly
as root from `/`. Use physical root-owned paths and a clean environment
with `HOME=/root` and no `NODE_OPTIONS`, `NODE_PATH` or `OMNITRON_HOME`.
The service account launcher sets `OMNITRON_HOME` and is unsuitable here.

```bash
admin=("$ROOT_RUNTIME/node" "$ROOT_RUNTIME/packages/0/dist/cli/omnitron.js" --json service system-pair-initial)
"${admin[@]}" review --publication "$P"
# Verify the account, instance, runtime, private record and both unit hashes.
# Set R to the administrator review's .data.review.
"${admin[@]}" install --publication "$P" --review "$R"
"${admin[@]}" observe --publication "$P" --review "$R"
```

If the install reply is lost, use only `observe` with the original inputs.
Require `installed` and both roles present, loaded and stopped. A partial
result requires reconciliation. Installation leaves both roles disabled.
For the first start use a fresh `system-pair review` and `system-pair start`
as described below. Use the same instance path for both path arguments,
the published record digest and the same initial runtime for all four
role hashes. Skip the replacement step on this first start.
After starting, require a ready owner, guardian and child backend on the
selected runtime. Confirm the application checks independently before
opening traffic. Registration alone leaves startup on reboot unconfigured.

The registered SSH administrator and the resident service can have different
Linux accounts. When root's private Omnitron configuration is an explicit link
to the service account's private `~/.omnitron/config.json`, the controller
uses its owner to locate the instance. It checks the link and file permissions
and adopts the service UID and groups before reading the supervision record or
loading the installed SDK. A second supervision record under the administrator's
home makes this selection ambiguous and stops admission.

For this split-account installation, import the selected release into the
recipient's canonical store before starting the remote stack. Admission checks
each assigned archive against the manifest. During installation the service
account copies the archive into its new application directory and verifies
the on-disk byte count and SHA-256 before extraction. The same account runs
migrations, registers applications and verifies their health. The SSH
administrator holds the machine deployment lease under `/opt/omnitron/locks`
and opens the declared route from the gateway. Application directories under
`/opt/omnitron/projects` and `/opt/omnitron/artifacts` belong to the service.

When a directly built application declares a request-only bootstrap, passive
preparation installs the same archive in two private directories. The receiver
checks both launch declarations against the pinned manifest and requires the
same closure digest. Only the compiled entry may differ in the second origin.
An imported application cannot inherit a producer's listener privileges.
Preparation leaves both installations stopped and grants no worker authority.

Automatic guardian replacement currently supports a Linux system instance only
when its private state and running guardian belong to root. The coordinator
checks the real and effective operator UID, the guardian's four kernel UID and
GID values, its sealed executable, and the loaded unit's stop effects.
The sealed guardian and backend load compiled JavaScript directly. Project
TypeScript configuration is evaluated by a separate reader. An older guardian
can retain an `esbuild --service` child from its TypeScript loader. The extra
process blocks a hot guardian replacement. A backend-only rollout can retain
that guardian when its usual admission checks pass. To replace a guardian
whose stop group stays occupied, use a reviewed cold transition.

For a dedicated system account, use the cold procedure below. The private
socket, runtime registry, candidate verification and supervision record belong
to the service account. The host administrator owns the two unit files and
dispatches the native start.

When moving an existing instance to a different account, retain the original
units and a consistent copy of its private state. Verify the runtime selections,
absolute paths, node identity, application registrations, and recovery history
under the new account before enabling the services. Stop the original writers
before taking the final copy. Rehearse how the previous runtime will read any
records accepted after activation.

For the first change of Unix account, prepare both native definitions in the
new account's view of the instance. Install the reviewed private
`runtime/supervision-plan/supervision.json` byte-for-byte at
`runtime/supervision.json` under that account with mode 0600. This file binds
the two roles to their releases and carries the retained private environment.
The administrator installs both reviewed definitions and reloads systemd.
Check each kernel UID, GID, process, cgroup and serving backend reply. A
rollback also needs the previous private record and the data accepted since
the cutover. A renamed directory can invalidate absolute paths in the registry.

#### Completing a registered Linux user-manager update

Use this path for one managed release stack. A and C are the retained
source and target native builds. For a complete replacement, supply
`backend.baseline` (the absolute path to A's NATIVE.json), `backend.runtime`
(C's native runtime directory), `backend.managedRegistry` and, when
applicable, the exact `backend.handoffIntent`. Fleet checks A, stages C
and replaces the backend while A still owns the processes. Omit `backend`
only when C already serves the backend with the owner and guardian on A.
A system service receipt cannot authorize a user service replacement.

1. Retain the original native receipts for A and C in order. Qualify an
   independent operator on that pair with the user-manager rehearsal.
   Run `pnpm exec xec host-operator "$operator" --native-run "$native" --proof-run "$proof" --direct-builds "$pair" --user-pair --output "$newDirectory"`.
   The controller registers the exact archive and the verified proof. The
   host also needs an independently installed passive receiver that supports
   `service user-operator`. Neither receipt selects an active service.
2. Obtain a current enrollment observation with
   `omnitron --json fleet rollout user-enrollment "$observation"`. Use a physical
   file owned by the operator with mode 0600, encoded as compact JSON or
   two-space indented JSON with a final newline. Supply schema 1, scope
   `user`, `activationAuthorized: false`, the registered `recipient` from
   `fleet rollout delivery-recipient`, the inspected passive receiver
   `{inboxId, manifest, review}`, its runtime digest as `observerArtifact` and
   the expected selected runtime digest in `current`. The receiver must
   support `service user-enrollment`. An independently qualified observer
   can coexist with the receiver used to place the operator. Keep the
   placement receiver independent of the operator revision.

   Compare the current selection and recipient before using the returned
   `account`, `machineIdSha256` and `revision`. The revision is the current
   selection counter. For a pending backend replacement, the pair proposal
   uses the next counter, checked against Fleet's preflight. An observation
   cannot install, stop or select a runtime. A stale observation requires a
   fresh review. Keep the receipt private.
3. Use a private file with schema 1 and kind `user`. Follow
   [userDeploymentPolicy](src/services/user-operator-placement.ts) for the
   exact fields. Pin the enrolled recipient, service account, machine,
   receiver installation receipt and operator qualification. Include the
   registered project and stack, their runtime scope, the active release ID
   and manifest, both source commits, target version, runtime hashes and
   selection revision. Use a fresh request UUID for a new operation.
4. Run `pnpm exec xec update deploy "$policy" --dry-run`. Check the original
   generations, retained services, application artifacts, release and
   both stop inventories. Run `pnpm exec xec update deploy "$policy" --review "$review"`
   with the exact digest. The command places the operator first, then
   holds the gateway, prepares the replacement, submits it once, verifies
   recovery and releases its own hold. It verifies readiness again after
   release.

Resume with the same file and digest in the same checkout. An interrupted
transfer uses inspection and an uncertain application uses observation
under the original command ID. Preserve the private deployment journal,
operator catalog and node receipts. A missing or expired hold, changed
enrollment or unconfirmed application recovery prevents acceptance. A
return requires a separately reviewed command bound to the original apply.

#### Passive delivery of an administrator build and a reviewed plan

Use an independently trusted receiver with `service system-delivery` on the
Linux x64 host. The incoming archive cannot establish trust in the receiver.
For a host without a receiver follow the [first installation procedure](../../.xec/host-update/README.md).
It uses the original native archive, an independent Linux rehearsal,
the pinned Xec verifier and a one-time Fleet operation. Stop on an uncertain
result and inspect the original request. Keep the maintenance runtime
unselected. Receiver installation alone does not qualify a service change.
The receiving administrator needs two independent Xec descriptor digests.
Obtain the first from `xec host-operator`. Obtain the second from a fresh
`xec host-update --check --after-backend` with the operator directory and
its review after both successful Fleet handoffs. Keep the original bytes.

##### Upload from the registered controller

Use a qualified receiver in the separate root-owned maintenance installation
described under stage inspection. Import the same verified Linux build into
the controller kernel catalog. Fleet verifies its archive before taking the
deployment lease. Keep the
original operator directory private. The controller import copies reviewed
files into its own private store. It never connects to the node. Run the
following from the primary checkout with the installed controller CLI.

```sh
pnpm exec xec host-delivery "$NODE_ID" --inbox-id "$ID" \
  --receiver-artifact "$RECEIVER" --operator-directory "$OPERATOR_DIR" \
  --operator-review "$OPERATOR_REVIEW" --account "$ACCOUNT" \
  --instance "$INSTANCE" --state "$STATE"
```

Use a fresh lowercase UUIDv4 as `ID`. Save the returned `manifest` as
`MANIFEST`. The following review contacts the node under its deployment lease.
Verify the recipient, administrative registration, service units and account
before setting `REVIEW` to the returned review digest.

```sh
omnitron --json fleet rollout delivery review "$ID" --manifest "$MANIFEST"
```

For the first delivery, send only the operator. The controller records its
intent before allocating the inbox, checks the administrative session and
endpoint between files, then requires a separate matching inspection.

```sh
omnitron --json fleet rollout delivery operator "$ID" --manifest "$MANIFEST" --review "$REVIEW"
```

For the later plan, repeat the local import with a fresh ID and add
`--plan-review "$PLAN_REVIEW" --host-review "$HOST_REVIEW"`. These digests
identify the descriptor and the exact host assessment saved by Xec. Review the
recipient again with the new ID and manifest. Use `delivery plan` in place of
`delivery operator`. Neither command authorizes an activation.

If a reply is lost, preserve the original ID, manifest and review. Use
`delivery inbox-status` to check allocation or `delivery inspect` to verify
publication with the original arguments. Do not resend. An inbox receipt
alone cannot establish that a package was delivered. Both the controller
and CLI compare the publication's original inbox ID to the imported ID.
The operator and its later plan have independent IDs. A hard remote
timeout can leave an unresolved execution record and block even an
inspection lease. In that case retain the record and stop for independent
host reconciliation. The managed kernel stage recovery command is scoped
to kernel staging and cannot clear a delivery lease.

##### Receiving command contract

On the controller, an administrator reads
`omnitron --json fleet rollout delivery-recipient <node>`. Compare the
registration before and after delivery. Stop on any difference. This reads
the registered node ID, host key fingerprint and endpoint digest without
opening a remote session. Supply them as `--node-id`, `--fingerprint` and
`--endpoint` on each receiving command, alongside `--operator-review`,
`--account`, `--instance` and `--state`. Use the service's view of the home
for `--instance` and its physical directory for `--state`.

1. Run `service system-delivery review`. Independently compare the local
   binding with the intended machine, account, state directory and service
   units. Pass its digest as `--review` on each subsequent command.
2. Record a fresh lowercase UUIDv4 before requesting
   `service system-delivery inbox --inbox-id <uuid>`. Verify the
   `inbox-ready` reply against that ID and the reviewed recipient. Transfer
   only `operator.json`, `NATIVE.json`, `runtime.tgz` and
   `system-transition-proof.json` through the approved administrative
   channel. Run `service system-delivery operator` with `--input` set to
   `/var/lib/omnitron-system-inbox/<uuid>`.
3. Once the operator is verified, issue a separate inbox under another
   recorded UUID for the compact descriptor `plan.json` and the unchanged
   schema 4 plan `host.json`. Include the second digest as `--plan-review`
   when requesting that inbox and when running `service system-delivery plan`
   with its exact `--input` directory.
4. Verify the result with `service system-delivery inspect` without an
   inbox. Include `--plan-review` to check both receipts. After a lost
   response inspect the original destination. An existing receipt cannot
   be overwritten. A failed comparison requires investigation.

If the response to allocation is lost, run `service system-delivery inbox-status`
with the original arguments and UUID. This confirms the directory identity
and purpose independently of any contents. A successful status does not
prove that files arrived. Never allocate another inbox to resolve a lost
response. Keep the inbox and its private receipt until reconciliation.

Both inboxes must be physical root-owned directories with mode 0700 and
private regular files with mode 0600. The receiver checks the local public
host key and the administrative binding again before publishing into
`/var/lib/omnitron-system-delivery`. It verifies the sealed tree without
running the incoming program. The two receipts grant no permission to
switch services. Retain the original build and separate plan for the
subsequent transition review.

#### Reviewed transition of a live dedicated system pair

For an already delivered, verified schema 4 plan, [host-auto](DEPLOYMENT.md#delivered-linux-platform)
drives this phase and observes the replacement. Use one coordinator for
the entire transition. The commands below describe the underlying operations.

After Fleet confirms the separate plan delivery, use the **plan** inbox ID
and its import manifest. The recipient review identifies the administrative
binding from delivery. The selection revision comes from the current
instance. Keep both values unchanged through the whole operation.

```sh
pair=("$PLAN_INBOX_ID" --manifest "$PLAN_MANIFEST" --recipient-review "$REVIEW" --revision "$REVISION")
omnitron --json fleet rollout system-transition prepare "${pair[@]}"
```

Compare the returned host review, native review, resident review, stacks,
application count and container count with the approved maintenance scope.
Save the returned `review` as `TRANSITION_REVIEW`. Only issue the next command
inside the approved interruption window.

```sh
omnitron --json fleet rollout system-transition apply "${pair[@]}" --review "$TRANSITION_REVIEW"
```

Read the controller journal with the same selection and no transition review.

```sh
omnitron --json fleet rollout system-transition status "${pair[@]}"
```

This reads the local delivery and transition records without contacting
the host. A completed operator reply is only confirmed after the final
registration and audit checks. An unconfirmed intent cannot grant a retry.
An older journal without the final acknowledgement needs independent
inspection. Never synthesize that acknowledgement.

For a schema 5 plan that Fleet delivered but **never attempted**, an
independent administrator may already have completed a direct installation.
In that case use the original plan inbox and recipient. From the service
instance's `omnitron --json runtime update status --journal` verify
`receipt.phase` is `accepted`, `receipt.plan.systemPair.direct` is true and
`receipt.plan.systemPair.hostReview` matches the delivered review. Set
`REVISION` from `receipt.plan.before.revision` and `TRANSITION_REVIEW` from
`receipt.digest`. Keep the private journal on the host.

```sh
pair=("$PLAN_INBOX_ID" --manifest "$PLAN_MANIFEST" --recipient-review "$REVIEW" --revision "$REVISION")
omnitron --json fleet rollout system-transition status "${pair[@]}"
# Proceed only for the original delivered plan or the same interrupted external observation.
omnitron --json fleet rollout system-transition observe-external "${pair[@]}" --review "$TRANSITION_REVIEW"
omnitron --json fleet rollout system-transition status "${pair[@]}"
```

Fleet verifies the original operator and plan under the registered lease. Its
only transition command on the host is `observe`. The original operator must
confirm its completed record against the current instance receipt. Fleet
records the observation separately, reserves that resident selection and
audits acceptance. Check for `phase: accepted` and the same
`externalReview` and `receipt.review`. This cannot authorize another apply
or recovery. On interruption only the same external observation can complete
its partial record. An absent completion record, a changed installation or
a pending Fleet apply requires a separate investigation.

Each operation uses a registered administrative lease. Fleet checks the
original delivery before preparation and application. It records intent on
the controller before each dispatch. After a lost reply, reconcile the
original instance and operator receipts before deciding on recovery.
Reissuing an operation or importing the same selection again cannot clear
a prior intent. An accepted application and a confirmed rollback are
distinct results. A rollback during application reports a failed apply.

For an independently approved return, use the same controller, original
plan and prepared digest.

```sh
omnitron --json fleet rollout system-transition recover "${pair[@]}" --review "$TRANSITION_REVIEW"
```

Before recovery, `service system-delivery inspect-return` reconstructs the
original unit bytes from the qualified source or target of each service
and checks their hashes against the original recipient. The native operator
also checks its own journal and transition token. A confirmed return requires
a final ordinary inspection with both original units in place.

`service system-transition` coordinates one Linux system instance independently of
its two services. This command requires a separately installed administrator
build that contains the transition operator. A staged backend alone does not
install that operator. Qualify the installed command in an isolated systemd
environment for the actual three artifacts before scheduling an interruption.
The command is for cold maintenance. It interrupts all included applications.

##### Confirm a completed replacement without restarting services

On a retained backend, a cold start can switch an infrastructure manager
from reconciliation to preservation. A strict digest mismatch can leave the
instance receipt in `recovery-required` even when both replacement services
and all new application generations are healthy. Inspect the original host
plan, the seven native effects, and the instance receipt before proceeding.
Use the original selection revision and both original review digests with
a separately qualified administrator CLI that supports reconciliation.

```sh
omnitron --json service system-transition reconcile \
  --account "$ACCOUNT" --instance "$INSTANCE" --state "$STATE" \
  --revision "$REVISION" --plan "$PLAN_FILE" \
  --host-review "$HOST_REVIEW" --review "$TRANSITION_REVIEW"
```

The command accepts only a complete forward dispatch and two identical
observations of the replacement. It rechecks the installed release payloads,
launch configuration, container identities and health. For a changed intent
digest, the previous handoff checkpoint must reproduce the original digest.
Exactly one local manager may have adopted its reviewed preservation receipt
and retired its managed network cleanup. A missing checkpoint, another
resource change or any rollback activity blocks acceptance.

The only allowed transition is from the paired infrastructure refusals to
`accepted` in the instance journal. A subsequent check compares the existing
acceptance without rewriting it. This command cannot dispatch systemd actions,
reissue an update or clear a controller delivery lease. Retain the original
Fleet result separately. A failed reconciliation can report a fixed observation
stage alongside the worker source location. For example, `restart-snapshot`
identifies the private restart review, while `restart-binding` identifies the
comparison with the recorded launches. These labels cannot authorize a retry.
If evidence is incomplete, keep the original records
for inspection and leave the serving generation in place.

The owner and the selected backend can each keep up to 16 compiler services.
A new release review may start the first set of backend compilers. Each role
must use a single verified version and image. The reviewer binds the entire
ordered PID set before publishing the plan. The service
account checks each compiler against its parent's sealed package graph.
The administrator verifies the direct parent, process lifetimes, executable,
arguments, account, mount namespace and service cgroup. A compiler parented
by the guardian or any other unclaimed process blocks the transition.
The operator verifies that all original compiler processes and application
children have exited before starting a replacement.

For a classic application with one instance and no managed children, review
the optional direct native child in the administrator's prepared receipt
`/var/lib/omnitron-system-pair/<review>.json`. Confirm `applicationChildren`
against independent evidence of the parent, generation, executable and command
hashes before applying the exact digest. Raw arguments stay on the machine.
Both processes must share the application's session, process group, mount view,
credentials and service cgroup. Each application may have one such child, up
to 16 per operation. Its executable must belong to the selected release under
`dist/native` or the administrator-owned, versioned `native` directory beside
an accepted project's `releases` directory. A replacement must launch the same
bytes and arguments. A release can change only its owner-specific installation
suffix. Unaccounted processes block the stop.

If the controller loses the prepare reply, an administrator can inspect
`refusal-<host-review>-<uuid>.json` in that directory for the failed step and
source location. This optional diagnostic cannot authorize an operation or
prove that a request was never issued. Check both journals before proceeding.

Use the Xec host readiness workflow to save and independently recheck the
plan, including the stack evidence for all three releases. Keep the original
plan unchanged, with `activationAuthorized` false. A verified package release
or an independently accepted immutable project must account for every enabled
local application. Project evidence binds the registration and its resolved
path, the delivery and release manifests, the acceptance receipt, the launch
definition and all declared file hashes. The operator refuses incomplete
origins, active backups, watches, a local Console, infrastructure changes and
unconfirmed generations.

Choose the review that matches the actual roles, in owner, guardian and
backend order. A, B and C denote the three pinned Linux builds.

* Schema 3 covers A/A/B with C staged. A cold return restores A/A/B.
  The serving startup configuration must match the one the registered
  projects would load on cold boot. Register a new site's projects before
  its first launch. Changes to the registry after that launch can invalidate
  the review even when application generations have stayed the same.
  Preparation refuses an installed payload tied to the owner's package
  because an ordinary cold start cannot relocate its executable.
* Schema 4 covers A/A/C after two separately admitted Fleet handoffs.
  It requires the actual selector to name C as both active and bootstrap
  release and B as its immediate predecessor. Save a fresh plan with
  `--after-backend`. Retain the private launch definitions and the original
  startup reviews in the service account. Verify every installed payload,
  including imported applications. Only paths inside an installation may
  move. The pair changes to C/C/C and returns to A/A/C without a selector
  revision change. The independent hot return from C to B needs its own
  current review and acceptance, including the launcher and unchanged
  application generations.

Each resident publication is bound to the independently checked host plan.
After a return with an unchanged selector, obtain a new plan covering the
restored generations. A consumed resident review is rejected before service
shutdown. Preserve the original operator and its receipts for recovery of
that exact transaction.

The isolated transition workflow exercises both cases and the final hot
return. Require a successful proof from the exact operator and builds
before scheduling service work. A successful test on the disposable guest
does not establish permission to interrupt an active host.

The administrator supplies the checked raw JSON plan in a root-owned regular
file. Its host digest covers the compact JSON serialization of that object.
The revision is the native selection revision of the serving backend.
Use the same parameters for all steps. For example, in Bash:

```sh
site=(--account "$account" --instance "$instance" --state "$state"
      --plan "$plan_file" --host-review "$host_digest" --revision "$revision")
"$admin_omnitron" --json service system-transition prepare "${site[@]}"
```

Preparation reads the running roles, checks cgroup membership and mount
identity, verifies the two possible cold starts, and records the local plan.
It leaves services running. Review the returned digest, scope, application
counts and independent rollback evidence with the operator. Only in a
separately authorized maintenance window, issue one request using that digest.

```sh
"$admin_omnitron" --json service system-transition apply "${site[@]}" --review "$transition_digest"
```

The administrator holds the native lock and confines privileged changes to
the two reviewed units. A transient helper runs under the dedicated account
using `systemd-run` with the original instance and read-only mounts. Selection
and private records stay with that account. The instance holds the runtime
update lock, admits the entire application inventory together, and records
each phase. The administrator records native intents and observed outcomes
in `/var/lib/omnitron-system-pair`. Preserve these receipts and the private
instance journal through acceptance and recovery.

On a confirmed failure the coordinator attempts the reverse transition.
It restores the original owner and guardian and the independently selected
backend, even when those versions differ. The reverse boot must pass the
application and retained-resource checks. A failed application can trigger
rollback only with a known, quiescent controller. A new owner by itself may
be retired only before any guardian dispatch, with its original lifetime,
empty private inventory, unclaimed grant and matching kernel evidence.

After a disconnected operation inspect the original journals. Do not issue
another apply or invoke individual installation commands. For a reviewed
recovery of the current transaction use the same operator and original digest.
Recovery of an accepted transition explicitly requests its rollback.

```sh
"$admin_omnitron" --json service system-transition recover "${site[@]}" --review "$transition_digest"
```

Unknown ownership, a pending native job, an unconfirmed guardian start,
an unclean owner exit or mismatched receipts can leave recovery pending.
Keep the evidence intact. Never infer an empty instance from a missing reply.

##### Restore the selected target after an external service restart

Use this procedure only for an independently reviewed Linux system pair.
The original operation must have completed all seven forward effects and
stopped at the two documented infrastructure refusals. Both services must
now belong to a later generation on the same boot. The new execution owner
must be empty and unclaimed, and the guardian must be blocked without a
backend. A live replacement still belongs to the original reconciliation
procedure. A partial publication, another boot, an unverified process or a
rollback requires separate investigation.

Qualify the exact administrator build on main using the isolated system
transition workflow with `forward=true` and delivery disabled. Require both
jobs in the same attempt. Use `xec host-operator` with `--require-forward`
and retain the additional `.forward.json` next to the unchanged delivery
directory. The second job must reproduce the refusal, replace both native
processes, reject a stale review and recover with the same selected runtime,
projects, releases and live container identities. It writes and reads back
test data on an isolated runner. Its proof confers no host authority.

Keep the original readiness file, operator journal, retained handoff,
selection revision and transition digest. From the qualified operator use
the same `site` arguments as for the original transition.

```sh
"$admin_omnitron" --json service system-transition review-forward "${site[@]}" \
  --review "$transition_digest"
```

Review the new digest, applications, stacks, excluded members and retained
infrastructure before authorizing a boot. The review checks both systemd
cgroups and process lifetimes, the first target's claims, the controller
epoch, idle operation journal, immutable project paths, installed payloads
and their original archives. Existing containers must still pass their
original physical preservation review. The administrator stores a separate
review. No service action or new boot is issued at this point.

```sh
"$admin_omnitron" --json service system-transition resume-forward "${site[@]}" \
  --review "$transition_digest" --recovery-review "$boot_digest"
```

The operator rechecks the evidence and records a single authorization.
The instance archives the predecessor in its original refused state. Under
the update, policy, selection and catalogue locks, it atomically publishes
the successor in `starting`. The resident guardian performs its next ordinary
cold start. The operator has no service stop, install, rollback or restart
action in this protocol. The retained controller enforces its existing
one-claim-per-stack rules. The administrator checks the new process pair
before publication and during acceptance. Older controllers do not themselves
enforce the new generation fields. Keep other service maintenance paused
throughout the operation.

If the response is lost, inspect both journals. Never repeat the authorization.
If the administrator recorded authorization while the predecessor is still
current, leave the hold intact for investigation. With the exact successor
already current, use the following observation to finish or confirm acceptance.

```sh
"$admin_omnitron" --json service system-transition verify-forward "${site[@]}" \
  --review "$transition_digest" --recovery-review "$boot_digest"
```

Require the same new owner, guardian and first controller, every reviewed
stack with healthy new generations, the exact infrastructure, unchanged
archives and a matching administrator acceptance. A failed observation
does not authorize another boot. Retain the original Fleet history separately.

#### CLI for a dedicated Linux service account

When the administrative login and the service have different homes, a global
npm binary can open a dormant second installation. Inspect both units, their
user and working directories, the account database and the selected CLI under
the service home. Keep the independent maintenance receiver for supervisor
operations. Do not start or migrate a second daemon to fix a command on PATH.

Create one unprivileged client entry point for the host with
`pnpm exec xec host-client --account USER --uid UID --home HOME --output FILE`.
Use absolute paths and the observed UID. Publish the file to an unused staging
path through Omnitron Files. Install a root-owned copy in the destination
directory with mode 0750 and the service group. Match its SHA-256 to the
command output **before** execution. Check that its `--json status` returns the
serving PIDs, epoch, applications and versions. Replace only the identified
obsolete command atomically and repeat that check through the normal PATH.

The entry point executes the selected launcher as the service account. A
later upgrade changes that launcher automatically. A change to the service
UID or home requires a new entry point. Do not symlink a root command
directly to a service-writable executable.

#### Cold maintenance of a registered dedicated system pair

Use a root-owned CLI installation and Node executable for the administrative
commands. Run the instance commands as its dedicated account inside the same
mount view as both services. The runtime selected by that account remains
eligible for a native start through its existing sealed `managed-entry.js`.
The administrative commands verify the Linux host locally and require
`systemctl`, `busctl`, `flock`, cgroup v2 and native process evidence.

1. Retain both role hashes, root-owned unit files, the active record SHA-256
   and a consistent private backup. Review application and infrastructure
   retention separately. Drain the instance and stop its two native services
   in the approved maintenance window.
2. In the service account, use the normal `backend select` and
   `service install --scope system --prepare --owner-runtime <target-owner>`.
   Inspect the active and prepared record hashes with `sha256sum` in that
   account's view. Publish the exact proposed record with
   `omnitron service publish-system-plan <active-sha256> <prepared-sha256>`.
   This acquires the installation lease, checks the selected artifacts and
   stopped processes, and retains the previous bytes under
   `runtime/supervision-plan/retained-<active-sha256>.json`.
3. As the host administrator, run the following three commands with the same
   account, paths, role hashes and record SHA-256. Take the review digest
   from the first command. `install` rebinds the registered units while they
   are stopped. `start` checks the loaded commands, starts the owner then
   the guardian, and confirms their kernel credentials and executables.

```bash
pair=(--account "$service_account" --instance "$instance_home" --state "$backing_directory"
      --from-owner "$original_owner" --from-guardian "$original_guardian"
      --to-owner "$target_owner" --to-guardian "$target_guardian" --record "$prepared_record_sha")
"$admin_omnitron" --json service system-pair review "${pair[@]}"
"$admin_omnitron" --json service system-pair install "${pair[@]}" --review "$review"
"$admin_omnitron" --json service system-pair start "${pair[@]}" --review "$review"
```

The host path and the path seen by the services can be identical. The
supported separate view uses both `TemporaryFileSystem=<logical-parent>:mode=0755`
and one `BindPaths=<backing-directory>:<instance-home>` inside each trusted
fragment. Both roles use the generated Omnitron unit format and the same
dedicated account. Existing application copies may have separate
`BindReadOnlyPaths=<physical-copy>:<original-directory>` entries under
`/opt`, `/srv` or `/var/lib` in the service view. Use a physical directory
under administrator-owned parents. The review pins each source inode. Start
checks the mount seen by the process and its read-only flags. Verify each
package's contents and the service account's access to its entry point and
required data separately. The administrator independently supplies the role hashes.
The tool changes the existing `ExecStart`, `WorkingDirectory` and
`OMNITRON_CWD` for each role. An unknown directive, drop-in, pending job,
different private record, changed inode or changed loaded command stops the
operation. The service account receives no systemd administration grant.

After an interrupted unit replacement, repeat `install` with the same
review while the pair is still cold. After a lost start response, repeat
`start` with that review to observe the exact active roles and start a
remaining stopped role. Confirm the public backend PID and application
readiness through the instance CLI. For rollback, stop the pair, select the
retained previous runtime as the service account and run
`omnitron service publish-system-plan <current-record-sha256> <original-record-sha256> --restore`.
Review the inverse role bindings and original record SHA-256, then run the
native install and start for that review. This restores the native pair and
its supervision record. Data-format compatibility and the retained application
inventory still require their own checks.

Review container permissions separately. Access to a rootful Docker socket
grants host administration to its clients, including processes that inherit
the service account's groups. Record which processes require that access and
verify the permitted operations against the retained containers and volumes.
[Docker Engine permissions](https://docs.docker.com/engine/install/linux-postinstall/)

### Retention of control-state archives

An operator-created `control-state.tar` kept alongside unit files for a cold
transition has its own lifetime. The database backup scheduler prunes indexed
backup records by database and origin. It does not scan host backup directories
for standalone archives. Changing its retention count leaves these files in place.

Record the transition ID, service identity, role hashes, archive checksum,
allocated space and rollback deadline with the maintenance receipt. Keep the
active recovery set and any sets referenced by unfinished operations. Before
retiring an older set, verify the replacement recovery path and review the
exact archives with the operator. A sparse archive's apparent length can
exceed its allocated space.

## Local development rollout

Finish a reviewed batch on a macOS development machine from Omnitron's clean
primary `main` checkout. Xec builds the backend, Console and their transitive
build dependencies from local Git using the frozen pnpm lockfile and the Turbo cache.
`OMNITRON_DEV_CACHE` selects a private build cache on the development
volume. During preparation, Xec reuses the sealed runtime for the same commit,
platform and Node version. Omnitron installs that runtime and records its identity
in the plan. Applying a reviewed plan resolves the installed runtime by digest
and uses its bundled Node, even if the shell now runs another Node version or
the build cache has been cleared. The Omnitron checkout must stay clean at
the reviewed commit. Teams can keep editing their applications during a
[runtime update with an unchanged registry SDK](#registry-sdk-checks-during-a-local-runtime-update).

For a fresh build, run Xec with a standalone Node distribution such as the
official Node binary. Xec checks the producer before creating the build
checkout or installing dependencies. A verified cached runtime uses its own Node.

When repacking an installed runtime, the build tool verifies the input with its
own verifier. It checks the same filesystem snapshot again after copying the
packages and records the digest of the new runtime.

```sh
pnpm exec xec update local-sync
pnpm exec xec update local-sync --review <plan-sha256>
pnpm exec xec update local-sync --status
```

When Docker takes longer to create a container than the local worker pool
keeps its PIDs, reserve the stopped Console before reviewing the processes.
From the primary clean main checkout, run these commands in order.

```sh
pnpm exec xec update local-sync --reserve-console
pnpm exec xec update local-sync
pnpm exec xec update local-sync --review <fresh-plan-sha256>
pnpm exec xec update local-sync --status
```

Reservation keeps the incumbent Console and applications running. It records
the creation nonce before issuing one Docker request. If that request times
out, repeat `--reserve-console` on the same revision to observe the original
request. An inconclusive observation blocks preparation. Once the stopped
container is verified, the next review binds its immutable ID, nonce, target
build and incumbent publication to a fresh process inventory. Applying the
reviewed digest checks the stopped container again before admission. A
changed process inventory requires a fresh review. A completed or aborted
plan consumes its reservation. Recovery of an interrupted plan still uses
its recorded digest. Rollback retains its independent Console allocation.

Use `pnpm exec xec update local-sync --discard-console` to abandon an
unassigned reservation. This revokes the claim before cleanup. If Docker
has yet to report the outcome, repeat the discard command once the original
container becomes visible. Cleanup verifies the stopped instance and its
creation identity. It cannot remove the serving Console.

Legacy pre-admission cancellations remain revoked and eligible for cleanup.
An archived request without issuance evidence can coexist with a different
release only after the old publication is gone. Omnitron checks the previous
container ID, the recorded name and the creation label. Missing or conflicting
observations block the reservation. A late container remains tied to its
original cleanup record and can never satisfy the new review.

For an unchanged development scope, `local-auto` performs preparation,
comparison, activation and final verification through `local-sync`. Set
`OMNITRON_DEV_CACHE` to a private mounted build directory and `COMMIT` to
the full qualified Omnitron commit. It must descend from the last accepted
build. The preview leaves services running.

```sh
pnpm exec xec update local-auto --commit "$COMMIT" --dry-run
```

Check the listed stacks and plan for the interruption. Activation restarts
the reviewed applications.

```sh
pnpm exec xec update local-auto --commit "$COMMIT"
```

The previous receipt must be accepted and include Console. Only healthy
working-tree stacks with the same launch reviews, infrastructure, watches
and excluded stacks qualify. A changed selection or backup requires explicit
review. Use `local-stage` to prepare a build independently. After a lost
response, Xec checks the exact accepted digest without repeating activation.
Inspect `local-sync --status` for interrupted operations before another batch.

For a review followed by activation, pass the same full `--commit SHA` to
both invocations. The second invocation can reuse the prepared runtime and
plan when the producer, instance, sealed artifact and running generations
still match. It reads the journal again immediately before dispatch. Native
admission still validates the installed bytes and recomputes the plan under
its lock. A changed scope requires a fresh explicit review.

Console shows elapsed time from submission separately from target progress.
After a lost response, check the original review in the same tab. Console
reads the controller's records for that operation without issuing another
launch. A deployment requires a matching launch confirmation and live
generations. If the result remains uncertain, inspect the original operation
before requesting a new review.

Both `accepted` and `current` require a fresh owner observation, the same
clean build from the installed CLI, all three running roles and the local
Console, and an online generation for each accepted application. The first
check after activation also matches the exact accepted generations. A later
check permits generation changes from the source watchers. If verification
fails, inspect the live status and receipt before taking any recovery action.
An HTTP failure after acceptance does not authorize a second restart.
Keep the installed `omnitron` launcher on your normal shell PATH. For
controller operations, Xec skips the package manager's `node_modules` shims.
For a reusable local build, Xec passes the same environment to the package
manager version check, frozen install and compiler. This includes host,
toolchain, package manager and proxy settings and variables referenced by the
workspace manifests and configuration. Declare other compiler inputs by name
in `OMNITRON_DEV_BUILD_ENV`, for example
`OMNITRON_DEV_BUILD_ENV=COMPILER_PROFILE,BUILD_FEATURES`. Changes to any
value passed to the producer invalidate the dependency key. Operator session
labels stay out of the build. Each build gets fresh private temporary storage
at a stable path under the development cache unless a configuration explicitly
references a temporary path. Install hooks that require the original shell
environment still require a fresh installation.
After a dependency key miss, the optional input comparison reports fixed
categories. It compares the last verified checkout and toolchain. A local
Git name comparison does not fetch missing history. Concurrent environment
changes can also contribute to a reported project change. When neither
comparison explains the miss, inspect the build environment, settings and
local inputs. No extra fingerprints of these inputs are stored. Older
receipts retain their original admission rules and gain comparison metadata
only after a successful checkout and dependency verification.
Use `pnpm exec xec update local-auto --status` to compare the running
installation with its last acceptance without building a new revision.
The result reports the live commit even during work on a newer checkout.

Preparation checks every byte of a reused dependency tree. Up to 16 readers
work concurrently, with results hashed in path traversal order. A slow file
leaves other readers available. Cancellation drains open reads before moving
the workspace. Use the separate byte and metadata timings to identify slow
storage. Each registry SDK verification also reports its phase and elapsed
milliseconds.

### Registry SDK checks during a local runtime update

For a confirmed registry installation, both `local-sync` and `local-auto`
can update Omnitron while the application team edits files, stages changes
or advances `HEAD`. Xec leaves the team's index and files alone. A successful
runtime update does not certify the application's current source revision.

The controller takes `registrySdk.revision` from the original SDK launch
or the accepted stack review for the exact retained stop. It resolves that
commit and tree in the consumer repository. Keep those Git objects available.
The registered path must still resolve to the same physical project root
and configuration directory. The controller checks the working root manifest
and lockfile against the recorded revision, then verifies workspace manifests,
effective pnpm settings, imports, installed files and release archives.
Keep the separate rollback checkout clean at its recorded revision.

An earlier watch rebuild can supply a new application generation when the
same watch is still registered and the owner confirms its latest build.
Use `omnitron --json watch status <app>` to check that the application is online,
the registration matches the running generation and the build is `stable`
with `accepted` equal to `attempt`. A pending, failed or unverifiable build
cannot pass. A generation change during the scan invalidates the observation.
After the watch stabilizes, obtain a fresh plan before activation. The
replacement owner must confirm the watches and running applications again.

With the same launch approval, `local-auto` skips `sdk status`. If the
prepared plan replaces an existing `scopedReview`, Xec requires a new stop
with `--keep-infrastructure` and an independently approved [preserve
launch](SDK-REATTEST.md), even at the same application revision. The
installed CLI reopens the new `registrySdk.scopedReview.digest` when
comparing the plan and again before activation. Xec issues this read
automatically, even if the team has made further edits since approval.
Here `ROOT` is the physical project root, `STACK` is the local stack name
and `SCOPED_DIGEST` is the approval's 64-character lowercase SHA-256 digest.
This operation requires the owner and cannot be combined with `--explain`.

```sh
omnitron --json sdk status --project-dir "$ROOT" --stack "$STACK" --runtime-review "$SCOPED_DIGEST"
```

Both replies must contain `refresh.evidence.kind` equal to `runtime-reattest`
and confirm the same approval, owner, epoch and previous platform receipt.
Registration, SDK installation, application membership, start review and
watches must match. A watch rebuild or static asset review cannot authorize
another stop. Adding or removing a `scopedReview` requires explicit review.

If the installed CLI lacks `--runtime-review` or the replies differ, Xec
stops before activation. Ordinary `sdk status` still checks the application
checkout and cannot substitute for this evidence. Inspect
`pnpm exec xec update local-sync --status`. Resolve any missing
launch evidence, review a fresh `local-sync` plan and use
`pnpm exec xec update local-sync --review <plan-sha256>` only for the plan
you approved. Native admission still checks the installation and live scope.

Each phase checks up to three independent SDK roots at once. When one finishes,
the next eligible project can start. Stacks sharing a project, a physical
directory or a parent directory remain sequential. Every consumer verifies
its installed files and the SHA-512 of every archive. During one update only
the parsed contents of an identical, unpatched archive can be reused.
The controller rechecks the live inventory after the scan whenever an owner
is available. Timings never authorize reuse or a restart.

### Retained infrastructure during a local runtime update

For a local working tree, an earlier Redis preset may have inherited the
two-minute infrastructure wait. The current preset waits up to 30 minutes for
startup. When the same containers have restarted, the plan can record this
change in `preservationRenewal.startupWait`. It must reproduce both launch
digests, the complete earlier declaration without the default and the current
declaration with it. Explicit timeouts and service overrides need a separate
review. The Redis health check still requires PONG. Neither the database nor
the container is replaced by this renewal.

A catalogue can omit the release for a local source stack. The plan keeps
`savedSelection.kind` as `unreported` in that case. For a Redis wait renewal
the retained launch must explicitly confirm a working tree, with no selected
release and no application reporting a confirmed release. The reviewed
`selection.kind` then reads `working-tree`. Both observations are checked
again before shutdown.

A refused preservation review identifies the node, the affected resource and
the failed check. Run `omnitron stack start <project> <stack> --dry-run --infrastructure preserve`
to inspect the full report while applications are serving. For a service
with mounted configuration, the running container records the specification it
was created with. Editing a mounted file changes the desired specification.
After deploying the changed service, obtain a fresh review before updating the host.
Migration admission and backend handoff also report the affected resource.
If its replacement satisfies today's declaration, a handoff can still refuse
because the running controller recorded the previous container ID. Compare
the new review with the controller's recorded identity before selecting a recovery path.

Stack review reads the Docker ownership labels and full container IDs in one
listing. It inspects the declared containers by name and verifies each ID against
that listing. An unrelated container waiting on its own native operation does
not have to answer an inspection for the stack review to proceed.

### Studio and Flows when returning to an earlier backend

Run the capable manager's `omnitron --json backend upgrade <retained-runtime>/packages/0/dist --check` against the exact recovery target. The check opens the controller's SQLite journal read-only. The serving controller stops admitting new public requests and Flow work, waits for admitted requests, disk samples and deliveries, then checks the journal again before releasing ownership. A drain timeout resumes that controller. A new manager carries the verified target digest through the private guardian request.

| Current journal | Returning to the individual-conversation backend at `6c98e39f` |
| --- | --- |
| Individual conversations only, at most one queued or running turn per thread and one running turn per connector | The legacy backend can open the journal and continue those conversations. |
| A team room exists, including an idle one | Select a retained backend that understands team membership and separate provider conversations. The old backend can dispatch a peer's turn using the lead's provider session. |
| A live namespaced Studio connector, or a saved room, policy or member references a custom provider ID | Select a backend declaring `studioProviders: 1`. An expired registration with no saved references can remain in the journal. |
| Several outstanding turns in a thread or several running turns on one connector | Allow the work to settle or select a compatible backend. The legacy constructor attempts to recreate both unique indexes and can fail after creating the first. |
| An active flow or a queued or dispatching external delivery | Continue with a compatible runtime. To retire that automation deliberately, inspect original receiver IDs, settle outstanding work and review the pause in Flows before checking again. |
| Inactive flow drafts and historical receipts only | The old backend leaves these tables on disk. A compatible backend can reopen the same history later. An unconfirmed receipt still requires observation of its original command. |

A hot rollback after team collaboration or while monitoring is active uses a sealed backend that declares the required versions in `shared/controller-journal-formats.json`. When the only retained backend predates that declaration, prepare a compatible forward recovery build. Run the same check for this alternate target, review its ordinary transfer and retain the current journal. Restoring a pre-update database discards work admitted since that backup. Inspect compatibility before opening the journal with a legacy binary. Its constructor executes DDL even when the intended operation is a read.

The physical SQLite regression in `test/integration/studio-controller-compatibility.test.ts` can load both compiled releases. Point `OMNITRON_TEST_STUDIO_PREVIOUS_DIST` at the clean `6c98e39f` dist and `OMNITRON_TEST_STUDIO_CURRENT_DIST` at the candidate dist. A full source checkout can also compile the previous ledger from that exact Git object.

For a stack in `preserve` mode, preparation compares its saved review with
the retained launch and infrastructure for its next start. Inspect both with
the following read-only commands.

```sh
omnitron --json stack status <project> <stack>
omnitron --json stack start <project> <stack> --dry-run --infrastructure preserve
```

Compare `data.infrastructureReview` in the status with `data.digest` in the
start review. The latter includes launch selection, local bootstrap bytes,
declarations, environment and the infrastructure review from each placement.
A bootstrap edit can change this digest even when every native container passes
its checks. Verify the intended changes with the stack operator. Once the
operator authorizes and performs a stack start with the reviewed digest, run
`pnpm exec xec update local-sync` again to prepare the host plan. After a
refusal, `--status` can still show an earlier plan. Check its target commit
before reviewing a plan for application.

On macOS, an installed operator can run the same workflow against user services
with a sealed runtime and no source checkout. For a registered Linux server,
start with `omnitron fleet rollout plan <commit> <node>` on its controller.

```sh
omnitron runtime verify <runtime-root>
omnitron runtime update prepare <runtime-root>
omnitron runtime update apply <plan-sha256>
omnitron runtime update status [plan-sha256]
omnitron runtime update reconcile <plan-sha256>
omnitron runtime update recover <plan-sha256>
```

During `xec update local-sync`, the native updater reports each change of phase and
the reason it is waiting on stderr. The final receipt remains available on stdout.
`omnitron --json runtime update` keeps its usual single-result format. A caller can
opt into newline-delimited progress events on stderr with `OMNITRON_UPDATE_PROGRESS=1`.
An older installed operator may report only the final result.

For a quick progress check, run `omnitron runtime update status`. Agents can
read the same private records with `omnitron --json runtime update status --journal`,
optionally supplying a plan digest. This read works while the daemon is down or
the candidate is unavailable. The journal validates the plan digest and records
when the updater first entered each phase in `receipt.phaseEnteredAt`. For example,
the interval from `stopping` to `accepted` includes shutdown, startup and the
final service checks. Older receipts can have partial timing. For the verified
executable path, use `omnitron --json runtime update status <plan-sha256>`.

`verify` checks the artifact without executing it. Preparation and application
run through the verified candidate's own Node and CLI. `status` returns the
prepared plan, current or requested receipt, and verified candidate paths. It
remains available while the daemon is stopped. `reconcile` checks a candidate
which has already started; it cannot stop or start services or repeat an effect.
Xec status and recovery accept
`--cli <executable>` when selecting an installed operator. Mutation authority
for this host operation comes from the local private instance and native user
services. The HTTP API exposes no host-update mutation.

Ordinary CLI startup resolves the selected executable from the private registry,
manifest and physical entry-point checks without hashing the entire runtime.
Writable installation and admission modules load only when needed.
`InstalledRuntimeCli` is an executable selection, not an admitted
`BackendArtifact`: install, select, service startup and handoff still require
the full runtime digest and their applicable preflight checks.

Within one host preparation, the verified target retains its process-local
filesystem proof. Reuse checks the complete metadata inventory, including inode,
ownership, permissions and change time, instead of reading every file's contents
again. A changed entry invalidates that proof permanently; restoring its old bytes
does not revive it. JSON paths and digests are descriptions, not reusable proofs.
A new process, a distinct installed copy or another operation verifies independently.

Dependency materialization copies up to four independent packages together and
creates links only after every package copy succeeds. Application roots finish
before their nested dependency graph. Installation flushes at most 16 regular
files together, flushes directories after their descendants, then publishes the
directory. Failed copies and flushes settle before cleanup; neither parallelism
nor proof reuse changes the reviewed selection or permits a partial installation.

After Xec seals a new runtime outside its build checkout, `local-stage` can
install it and `local-sync` can prepare its plan while a background worker
removes the checkout. Use `xec update local-cleanup --status` with the same
`OMNITRON_DEV_CACHE` to inspect the cleanup receipt. Run `xec update local-cleanup`
to retry pending work. The installation and update plan have their own receipts.
`local-check` and `local-apply` wait for cleanup of any checkout they build.
On a slow external volume each cleanup attempt has the same 30-minute limit
as dependency installation. An interrupted attempt retains its receipt.
Retrying checks the recorded device, directory identity and lock again.

### Retiring installed development runtimes

After an accepted local update, Xec hands cleanup to a separate process.
Use `pnpm exec xec update local-sync --status` to compare the cleanup review
with the accepted update digest. A queued job has only been handed off.
The worker checks the current receipt, owner grant, cache and live controller
again before it scans anything. A newer acceptance supersedes the old job.
If cleanup is deferred, inspect its cache and installation results separately.
Never replay a successful update to recover disk space.

The collector keeps the update journals. It can release an obsolete role
reference only along a continuous sequence of successful owner transfers
ending at the current selection. A break, conflicting revision or failed
recovery preserves the earlier references. All other references still apply.

In the primary checkout, run `pnpm exec xec update local-cleanup --installed --status`.
Inspect `protected` for the retention reasons, `candidates` for the exact
artifact IDs and source revisions, and `pending` for interrupted cleanup.
The inventory covers the active user installation, local process handles and
the selected local Docker engine including stopped containers. Keep any other
offline consumers or external recovery commitments in mind before approval.
The five newest versions and all versions touched in the last seven days
are protected, along with the bootstrap, rollback and referenced versions.

Run `pnpm exec xec update local-cleanup --installed --review SHA256` with
the returned digest to retire that set. The collector verifies release
contents, checks the inventory again under the installation and reader locks
and moves each selected tree into a private cleanup job on the same disk.
It releases those locks before physical removal. A changed plan or interrupted
job requires another status check and review. Keep the private queue intact
during recovery. The ordinary build cleanup command cannot retire installations.
Measure the filesystem after completion because clones may still share blocks.

### Application archives and receiver uploads

After a fresh deployment or handoff confirmation the controller can retire
verified archives in its private releases directory. It keeps the five latest
complete builds per project, selections, running processes, rollback targets,
static assets and referenced producer builds. A shared override through
`OMNITRON_RELEASES_DIR`, incomplete placement evidence or an outstanding
operation prevents automatic retirement. Under the state writer lock the
controller rechecks ownership and renames the release's `artifacts` directory
to `.retired-artifacts` on the same volume. Only verified archives are removed.
The release disappears from the deployable list. Its directory, static files,
manifest and preparation logs stay at their original paths. If removal is
interrupted, the detached directory stays unavailable for deployment.
This procedure leaves deployed application directories on workers intact.

For a single managed allocation, a controller that retires a consumed Files
publication can notify its enrolled worker after recording the retirement.
The worker must have recorded that exact private Files upload and the prior
launch at its own completed stop. It rechecks the publisher, active owner,
running revision, application generations, local references and five-build floor.
It verifies all archives needed for rollback against the prior manifest and
checks their file identities again under the local writer before removal.
Only that publication's verified application archives in the private
`releases` store qualify. Existing deliveries without a receipt, handoffs,
shared stores, incomplete operations and changed ownership stay untouched.
The controller records `release.retention.recipient-archived` on confirmation
or `release.retention.recipient-deferred` on a busy publisher or an uncertain reply. Check the
worker's inventory before counting space reclaimed. Never repeat deployment
to obtain a cleanup acknowledgment.

A subsequent confirmed launch can revisit up to four deferred publications.
The controller checks the original upload and the current deployment history
again. An audit entry alone cannot authorize removal. If the worker already
retired the archives and its reply was lost, it can confirm the saved outcome
after verifying the original publication, the new launch, the rollback and
the empty directory at its original device and inode. This path never
unlinks a second time. Older receipts without this binding stay unresolved.

Files keeps a transfer in its 100-job window while the controller is checking
the preparation. It can evict a completed transfer once it saves a compact
proof on the matching prepared attempt in the same transaction. If proof
storage fails, Files tries another eligible slot or refuses the new transfer.
The proof permits no new transfer or deployment. A refused or interrupted
preparation grants no cleanup authority.

A Linux receiver with the retention capability can discard the preceding
upload after both ordinary installations have been verified. It keeps the
installed copies, the verifier and the evidence for rollback. A timeout or
an ambiguous reply defers cleanup. Inspection does not repeat the request.
After an acknowledged retirement, Fleet records `upload-retired.json` with
the previous delivery. If its archive is needed again, Fleet checks both
installations, the receipt and the remaining verifier before selecting the
catalog transfer. A missing archive without this evidence still blocks reuse.
Neither process deletes seed transfers, database volumes or backups.

### Free space for local builds

Offline runtime sealing has a separate 90-minute deadline for materialization
and verification. Independent verification allows up to 60 minutes. Both
run before the application stop and retain cancellation and free-space checks.

Before `local-auto` or `local-sync` builds a missing revision, Xec checks the
space available to the current user on the cache volume. On macOS, if
`/Volumes/<name>` is a mounted disk image, Xec also checks the volume holding
the image. It resolves the attachment once per build with `hdiutil` and
`plutil`. A nested cache also checks its enclosing volume. An unreadable or
ambiguous attachment stops preparation. Ordinary physical disks need no
additional setting.

For other image layouts set `OMNITRON_DEV_CACHE_BACKING` to a physical
directory on the volume containing the image. When Xec can identify the host
volume automatically, a configured directory must be on that same device.

Each filesystem keeps 1/64 of its capacity free, rounded up to a whole MiB,
with a minimum of 1 GiB and a maximum default of 8 GiB. Set
`OMNITRON_DEV_CACHE_RESERVE_MIB=12288` to keep at least 12 GiB free for
other services on each filesystem. Use a positive whole number of MiB.
A lower value cannot reduce the default. The volume with the least free
space after subtracting its reserve determines whether the build can start.

`xec update local-cleanup --status` reports `space.freeBytes`,
`space.reserveBytes`, `space.requiredBytes` and `space.sufficient` for that
volume. `space.limitedBy` identifies it when it differs from the cache.
`space.observedAt` marks the end of the sample in UTC. Each entry in
`space.filesystems` reports the current device number (`dev` as a string),
its measured `roles` (`cache`, `intermediate`, `backing`), `capacityBytes`,
`freeBytes` available to this user and `reserveBytes`. When several paths
share a device, the report keeps the most restrictive reading once.
Device numbers can change after remounting. Capacity above the safe JSON
integer range is a decimal string. Never add free space across an image
and its backing device.

A fresh checkout needs 2 GiB above the reserve. On filesystems of 512 GiB
or larger this means 10 GiB free by default. With the 12 GiB setting it
means 14 GiB. Remaining estimates drop to 1,792 MiB at installation, 1 GiB
at compilation and 512 MiB at sealing. Publication needs only the reserve.

Xec checks the reserve every two seconds during checkout, installation,
compilation and sealing. It verifies the devices at phase boundaries and
during sampling. If a mount disappears, a device changes or the reserve is
exhausted, Xec cancels the command and waits for it to settle. Restore the
original mounts and inspect `local-cleanup --status` before retrying.
Sampling cannot prevent writes already in flight or reserve blocks against
other processes.

Only one new build can use a cache at a time. If the cache itself limits
the build, Xec can evict old outputs from its own
`OMNITRON_DEV_CACHE/turbo` directory under that build lock. It starts with
the oldest archives and stops when free space reaches the checkout
requirement plus 1 GiB, or when another volume becomes limiting.
Each archive needs matching Turbo metadata, a file manifest
and a clean source revision different from the one being built. All three
files must be regular files owned by the user, each with one hard link
and at least 24 hours old. An explicit `TURBO_CACHE_DIR` disables this eviction.
Status checks leave the cache untouched.

On low space Xec retries
registered workspace cleanup and measures space again before starting a
checkout. An active producer, a replaced tree or a linked receipt prevents
removal of that workspace. Cleanup leaves sealed runtimes, SDK snapshots,
native archives, shared dependency caches and unrelated paths intact.
If space is still low, inspect the report and retry after freeing space.
Reusing a verified runtime and recovering an installed version do not need
the scratch budget.

If Docker loses the reply to a Console create, the local update observes
the original request for up to 20 minutes in total, while the old applications
continue to serve. The create call itself is limited to five minutes. The CLI
reports elapsed time every minute. For a plan still in `draining`, use the exact
`local-sync --review <plan-sha256> --rollback` command. Before admission, a
verified serving predecessor and a confirmed missing staging name allow the
update to abort with `consoleCleanup.creation` pending. This preserves the
original request identity in case the stopped container appears later.
An inspection error, a different owner or a running replacement blocks cleanup.
Subsequent preparations check deferred allocations. The collector records
the verified Docker ID before removal and records `completedAt` afterwards.
A retry of the same inputs uses a new staging name tied to `retryAfter`.
Applying a reviewed digest uses the installation identified by its plan.

Preparation stages the candidate alongside the running installation. The plan
names both native process owners, the serving Console, physical container IDs,
logical project and stack names, application generations, source watches and
verified release pins. Review the affected stacks and rollback identities with
their operators. A change to reviewed launch policy, payload or process inventory
requires reviewing the new digest. Active work, including backups, is reported
by the controller. The plan records the exact locally owned backup attempts
that application may cancel. Preparation does not cancel work, pause schedules
or grant shutdown authority. Restores, unknown outcomes and operations without
confirmed local ownership block admission.

The retiring PID list comes from the resident owner's private protocol-1
snapshot. It includes classic applications, supervisor children and every
registered worker in each pool. An already stopped application contributes
no PID. A partially running application contributes its observed members.
A registered worker with an unknown PID prevents admission. The updater binds
the snapshot to the public owner and controller epoch, checks it again before
shutdown and checks the candidate under the rollback hold. Prepare a fresh
plan if an earlier CLI recorded only the representative PID from a pool.

When preparing or rechecking a plan, each owner-snapshot check waits up to 60 seconds
for admitted work to finish. The owner's activity count includes scheduled
child-metrics drains. During this wait the CLI repeats only the private
snapshot read and checks the same owner, controller epoch, application
generations and inventory digest. Immediately before stopping a process,
the CLI verifies the idle owner and the identities recorded in the plan again.

A running application can report lower health while a reviewed update is being
applied. If its process identity still matches and it reports a definite grade,
the handoff proceeds. The receipt records the affected applications and their
two grades in `preflightHealth`. The replacement still has to meet the grade
from the review. Missing observations for a previously monitored application
and changes to the reviewed process or release require inspection. Local
Console reads, process ancestry checks and private control connections allow
up to 30 seconds, bounded by the observation deadline.

Infrastructure preview reads the live controller through authenticated private
RPC, including while its owned backups run. The response marks this observation
as `reviewed-declarations`; it does not publish a recovery certificate. Offline
preview keeps `certified-declarations` and `historical-declarations` distinct,
and historical evidence cannot admit an automatic local update. A refused live
review never falls back to an older journal entry.

Cold infrastructure review binds configuration, resource ownership and native
container identities. Health-probe timestamps and reconciliation clocks are
observations, so advancing them does not invalidate the review. The candidate
separately proves the exact snapshot bytes it inspected; changed declarations,
container identities or non-retain actions still refuse the transition.

Each restart capture verifies an installed release once and shares that result
with its infrastructure review. Verification is repeated in the next capture
and at startup; no inspection cache survives an operation.

Runtime-only preparation captures the serving controller's effective project
definitions and resolved next-start environments in a private file; the public
plan records its digest and `basis: retained-next-start`. It compares those
definitions with the owner's current restart entries, without claiming the
original environment of a running process. Snapshot integrity covers the entire
file, including project `loadedAt` timestamps. The restart-intent comparison
excludes only that observation timestamp: reloading identical definitions does
not change restart authority. Owner and inventory identity, registry digest,
definitions, launch order, environment and selected releases remain bound.
The serving and target controllers
must advertise `runtimeRestartProtocol: 1`; an older serving controller first
needs a verified warm backend upgrade. The serving controller also advertises
`runtimeRestartAdmissionProtocol: 1` for read-only review and scoped backup
admission. Ordinary release deployment keeps its
source-closure admission checks. Updating unused project imports therefore
does not redeploy them during this reviewed runtime restart.

Application first records `draining`, pauses backup admission for this plan,
and cancels only its reviewed backup attempts through the operation journal.
A backup that already finished keeps its terminal receipt and is not replayed.
A new attempt or changed active revision requires a new review. Before any
process is stopped, the controller must publish a fresh recovery certificate
and confirm the reviewed restart intent against a fresh, fully verified snapshot.
Scheduled and manual backups remain paused across backend replacement and
restoration while the current native update receipt is nonterminal. The new
controller reads that same receipt before arming schedules and before admitting
an effect; no second pause journal or release RPC is involved. If admission fails,
Omnitron releases only this plan's pause and records `aborted`; applications
continue without a rollback restart. A lost release acknowledgement remains
`draining`. Recovery of that phase only releases the same plan's pause.

Once `accepted`, `rolled-back` or `aborted` is persisted, the backup scheduler
reconciles the receipt and resumes the saved policy. While held, one observation
runs at a time and rechecks after one second; disposal closes that observer before
clearing timers. A lost CLI reply therefore cannot leave schedules paused forever.
A missing previously observed receipt, malformed state or an unproven older
terminal digest keeps admission closed with a visible `unconfirmed` reason.
`backup schedules --json` includes `admission` with the reason and, when known,
the current update digest/phase. The human command reports the same pause.
These transitions do not edit user schedules or release unknown backup claims.

Database backup execution uses the shared Xec executor. PostgreSQL in Docker
runs each dump or restore in an owned, resource-limited job using the database
container's immutable image and network identity. The operation journal records
intent before effects, then the daemon identity and full job ID before start.
Cancellation waits for Xec's confirmed cleanup; it does not inspect the same
completed job a second time or infer termination from a closed Docker client.
Existing completed archives and persisted schedules survive cancellation.

Backup RPC exposes operation receipts through `listOperations` and
`getOperation`. Administrative `cancelOperation` and `reconcileOperation` take
only an operation ID and its reviewed revision; the controller obtains any
execution observation itself. A repeated operation ID never repeats its effect.
An unknown outcome retains its resource claims and staging files across restart.
For a local command whose leader exited while a descendant retained a pipe,
Xec reports uncertainty instead of signalling a potentially reused process
group. Such an operation cannot grant update admission.

### Migrations from a prepared local release

An administrator can run the candidate's sealed configuration while the
selected release continues to identify the existing containers. Prepare and
admit the candidate against the registered local stack first. The current
manifest, installed payloads, retained native PostgreSQL binding and launch
definitions must still be verifiable. This operation does not select a
release, replace a gateway, run an application or reconcile infrastructure.

Use an independent ledger from a rehearsal of the exact release. Supply a
strict JSON array up to 512 KiB, with one entry per selected declaration in
declaration order. Set `program` to its package-relative `releaseConfig`.
Independent programs on the same database have separate histories. Include
the entire approved prefix and pending suffix, with checksums for both.
Include up-to-date histories with an empty `pending` array.

```json
[
  {
    "app": "api", "service": "postgres", "database": "sample",
    "program": "dist/db/config.js",
    "executed": [{"name": "001", "checksum": "first-v1"}],
    "pending": [{"name": "002", "checksum": "second-v1"}]
  },
  {
    "app": "api", "service": "postgres", "database": "sample",
    "program": "dist/audit/config.js",
    "executed": [{"name": "001", "checksum": "audit-v1"}],
    "pending": []
  }
]
```

```sh
omnitron --json infra migrate api --stack sample/production --release "$candidate" --ledger approved.json --dry-run
```

Review the consumer, selected revision, producer commits, exact compiled
program hashes and package source changes. The returned ledgers are the
approved input. A dry run opens no database connection.

Check `release.gatewayTransition` on both the running and stopped reviews.
It is `null` when the infrastructure and mounted artifacts match. The only
allowed difference is one read-only gateway mount's source. For that change
the review identifies the retained `container` and full `containerId`, the
`binding` and payload `app`, and the selected (`from`) and candidate (`to`)
release IDs, manifest hashes and artifact hashes. Compare `sourceSha256`
on each side and the common `targetSha256` against the corresponding
prepared mounts. Each is the SHA-256 of the exact UTF-8 path string without
a trailing newline. The review omits the paths. An older controller that
omits the field cannot confirm this comparison.

Only a completed stop with retained infrastructure gives this command an
executable digest. That digest covers the reviewed change and the original
mount evidence. It authorizes migrations only. The gateway remains on the
selected release (`activationAuthorized: false`).
Verify backups and a compatible return release before applying. Repeat the
review after the stop, then use the stopped review's exact digest.

```sh
omnitron --json infra migrate api --stack sample/production --release "$candidate" --ledger approved.json --review "$digest" --request-id "$id"
omnitron --json infra migrate --stack sample/production --status "$id"
```

The owner checks every ledger through the application's public migration API
before the first write. A short-lived session on the retained endpoint must
be visible to the application's pinned connection in the same PostgreSQL
database under the same user. Each program rechecks the approved history on
that connection, runs `up` only for a nonempty approved suffix, and verifies
the resulting history with no pending entries. Ledger reads run in read-only
transactions. The operation is not atomic across programs or databases.
If execution might have started, an interruption retains the existing
`unknown` fence. Read the receipt and inspect the histories before recovery.
Never assume the former application can read an upgraded schema.

### A reviewed dump on a retired PostgreSQL container

For a single local application, run `omnitron infra migrate <app> --stack <project>/<stack> --dry-run`
while the stack is running. A previously reviewed unknown dump without a recorded
job ID can pass this check only when its original database namespace is gone.
The owner verifies the same Engine, an empty exact Xec operation label search,
absence of the old container in a complete inventory and a healthy replacement
created after the review. The declared service, resolved loopback URL, database,
network and published PostgreSQL port must agree. A missing or ambiguous
observation blocks the migration before any stop is recommended.

The optional `retiredBackup` entry identifies the old receipt and its revision
and binds the evidence to the migration digest. A running stack still receives
no executable digest. After the normal stop with preserved infrastructure,
review again. The owner repeats inspection at admission and around readiness,
and compares the reviewed receipts inside the claim transaction. A fresh
backup or a changed target can block admission. The historical outcome stays
`unknown`, restore remains fenced and no archive is certified by this check.

These ownership APIs require Xec 0.13 or newer. Source qualification against a
private Core build is not npm compatibility or permission to activate a runtime
still declaring Xec 0.12.

Application then replaces the user launchd services through Omnitron. The resident
owner restores enabled local stacks from the private reviewed definitions and
their saved launch selections. The existing release installer verifies and
stages the same payload for the replacement owner's runtime, preserving
operational working directories, environment and readiness policy.
Acceptance checks roles, new generations and health, release receipts, source
watches, retained launch definitions, the served Console `BUILD.json` and retained
infrastructure as one observation. Its 15-minute deadline covers the complete
check, including the remaining budgets passed to CLI and RPC reads. Only an
explicit pending observation is retried: for example, the serving controller's
own startup lease, an unsettled recovery certificate or application readiness.
If the deadline expires, the CLI reports `RUNTIME_OBSERVATION_TIMEOUT` and the
budget in `details.timeoutMs`. When a subsystem reported a pending state,
`details.lastObservation` includes its stage, reason and any reported PID.
The update journal preserves that last observation in `receipt.error` for
offline inspection.
A foreign lease, changed intent or invalid evidence cannot become a retry by
matching an error message. An accepted digest can be checked again without
restarting a stack. The instance keeps the previous receipt when a new reviewed
batch begins.

Cold startup owns the Console container. When the review records an enabled
Console, the target controller mounts its own Console on apply. During rollback
the cold controller mounts the exact previous Console artifact and verifies its
served `BUILD.json` before transferring the backend and guardian. A previously
disabled Console stays off in both directions. Preparation checks the cold
controller's `coldConsoleProtocol` capability when rollback would mount a
different artifact. Recovery also checks that capability in the installed cold
controller before retiring a candidate, including when the backend is unavailable.

`omnitron webapp start` uses the serving daemon's local administrator socket,
HTTP port, bind address and seeded-password check. `--force` requests replacement
of the owned container. `webapp open` can start it temporarily and preserves the
boot preference. `webapp stop` disables automatic start and can remove the owned
container by its full Docker ID while the backend is down. `webapp status` reads
the actual Docker publication. Operator mutations and update admission share the
instance policy lock. An unfinished update holds manual Console changes until
its receipt reaches a terminal phase.

Native Console lifecycle uses the local Unix administrator socket and the Xec
kernel file lock on macOS and Linux. Omnitron's daemon and CLI register the Unix
socket transport. Windows local administration would require integrating Titan's
named-pipe transport and a matching native lock.

If acceptance times out or a read loses its result, the receipt becomes
`recovery-required`; this is not evidence that the candidate failed. The update
does not stop that candidate automatically. Inspect status, then choose the
operation whose evidence is available:

| Observation | Command | Effect |
| --- | --- | --- |
| Candidate roles and applications are serving the reviewed state | `runtime update reconcile <plan-sha256>` | Record full acceptance without a restart |
| Candidate cannot be accepted and restoration is required | `runtime update recover <plan-sha256>` | Prove retirement and restore the recorded roles, or retain an unconfirmed outcome |
| Admission stopped before process retirement | `runtime update recover <plan-sha256>` | Release only this plan's admission |

On macOS a cold candidate can lose its first backend before that backend publishes a recovery snapshot. For a reviewed plan with empty application, watch and backup lists, `runtime update recover` can retire this owner after proving the backend exited, the first controller grant completed, the owner has no activity or application history, and the previous certificate still matches the catalogue. The recovery receipt retains a digest of the native and journal evidence. The command rechecks it immediately before shutdown and on a retry. An earlier operator-reviewed unknown backup keeps its restore fence. Later operations, missing journal history or changed evidence require inspection.

The Xec equivalents are `update local-sync --review <plan-sha256> --reconcile`
and `update local-sync --review <plan-sha256> --rollback`. Neither path rebuilds
the runtime. A deadline ends observation, not the underlying operation's durable
ownership; a late reply cannot publish acceptance.

If a local working-tree update is in `recovery-required` after a dependency
failed its first launch, inspect the applications skipped by that stack start.

```sh
omnitron --json runtime update resume-apps <update-digest> <project> <stack>
omnitron --json runtime update resume-apps <update-digest> <project> <stack> --review <review-sha256>
```

The private controller matches the original stack-start claim to the resident
owner, verifies its retained launches and infrastructure, and lists the absent
applications whose dependencies have recovered. Each reviewed application has
one durable launch attempt. A lost acknowledgement appears as unconfirmed.
After a dependency wave has started, inspect again for newly eligible apps.
Use the original update's reconcile or recovery command for final acceptance.

If the maintenance window depends on a consumer's development SDK, check it while the applications are serving. `omnitron --json sdk prepare --project-dir PROJECT --check` uses the already selected SDK checkout. Supply `SDK_CHECKOUT` after `prepare` for a planned switch. Inspect `data.action`, `data.reason` and `data.snapshotRequired`. A change to a workspace package's `exports` or `scripts` can require `rebind` even when the distribution lock and installed build are current. Resolve unexpected changes before scheduling the stop. For a planned `rebind` or `rebuild`, repeat the command without `--check`, retain its token and budget time for selection during the outage.

If the window includes declared application migrations, an administrator can run `omnitron --json infra migrate --stack PROJECT/STACK --dry-run` before stopping the stack. The owner checks the current SDK bindings, migration programs, installed dependencies and database destinations. A successful online review returns `targets`, `stopped: false` and `digest: null`. A prepared SDK snapshot leaves the active bindings in place, so a migration review can still report the old profile's mismatch. After the stop, complete any planned selection with `omnitron sdk dev SDK_CHECKOUT --project-dir PROJECT --no-watch --prepared TOKEN`, using the `source` returned by preparation and the same revisions and development cache. Repeat the migration dry-run on the stopped stack to obtain the execution digest for the selected SDK.

If recovery depends on an application release, compare its membership before the stop. A complete `omnitron --json stack stop PROJECT STACK --keep-infrastructure --dry-run` has a digest and lists the owner's `PROJECT/STACK/APP` handles in `data.targets[].applications[]`. On the controller, `omnitron --json release list` reports `APP@VERSION` entries in `data.releases[].artifacts.apps`. Among the project's complete releases, match every required application by name, including development-only and web processes. A missing artifact rules out a full-stack rollback to that release. For the chosen candidate, `omnitron --json stack start PROJECT STACK --release RELEASE --infrastructure preserve --dry-run` checks the release policy, artifact bytes and native resources. Verify that the review returns a digest.

For one application outage, review and perform `stack stop <project> <stack> --keep-infrastructure`, then prepare a fresh host update. Confirm the stopped stack appears in `excluded` with reason `disabled`, the host plan has the intended empty local application and watch lists, and the reviewed container IDs are retained. After host acceptance, SDK selection, migrations and the single reviewed stack start each use their own receipts.

For an application-only stop followed by a local native update, stage the exact runtime artifact and use a foreground backup window. This requires a serving backend with `applicationStopBackupWindowProtocol@1` and the local administrator socket. Use a CLI with cold infrastructure review for both commands below. With an older CLI on `PATH`, invoke the staged release's `node` and `packages/0/dist/cli/omnitron.js` directly.

```sh
omnitron stack stop <project> <stack> --keep-infrastructure --for-runtime <artifact-sha256> --dry-run
omnitron stack stop <project> <stack> --keep-infrastructure --review <stop-digest> --for-runtime <artifact-sha256> --backup-window-minutes 15
```

Both commands run the installed candidate's `backend select <artifact-sha256> --check` against the serving controller's infrastructure declarations. They also check the selected rollback runtime when its SHA differs. A stack start dry-run can accept the current gateway while the controller still holds its previous declaration. If either preview predicts `replace` for that gateway, the stop reports its name and action before opening the backup window. The detailed preview lists every container. Review the controller's retained infrastructure and rerun the dry-run after resolving the difference. Once the previews confirm retention, execution requires backup and restore operations to settle while the applications are still running. An unconfirmed operation needs its ordinary reconciliation.

Keep the second command running. In another terminal, confirm the stack's stopped receipt and its `backupWindow`, then prepare and apply the new host plan. The backend transfers backup admission to the native update when its durable `draining` receipt matches the artifact, serving controller and excluded local stack. The foreground command returns that receipt's digest. Backup schedules remain subject to the ordinary native update until it reaches a terminal phase.

The foreground window accepts 1 to 60 minutes. The backend checks the caller's OS process lifetime every second and releases the window when the caller exits or the deadline passes. A controller restart ends a foreground window. If applications already stopped, inspect their stop receipt and the native update status before choosing the next operation. Separate commands own SDK selection, migrations and application restart.

For a short start with an installed SDK, obtain a fresh `reuse` result for the final project and SDK revisions and use its `data.reuseDigest`. Obtain the stack's working-tree launch review separately. The command below checks the reviewed installation again immediately before recording the start request. A change requiring a new snapshot, installation or build ends the command before the first write or start request. See [Source SDK development](README.md#source-sdk-development).

```sh
omnitron sdk dev SDK_CHECKOUT --project-dir PROJECT --no-watch --reuse-only "$reuseDigest" \
  --stack STACK --start-stopped --review "$launchDigest"
```

Cold rollback checks the current journal against both its interim starter and final backend before retiring the owner. A serving controller holds public requests and background Flow work, then checks the journal, catalogue, workers and watches against the recorded shutdown intent. Native service control can retire the reviewed owner while public ingress is held. If the updating process exits first, the controller reopens ingress and resumes sampling. An unavailable backend uses the independent native empty-owner evidence described above. A serving controller without the rollback admission protocol can accept a new stack between its final inventory check and shutdown. Use a compatible managed backend handoff or a newly reviewed forward update on that version.

An empty plan cannot retire an application started after host acceptance. A partially started candidate can recover when its observed processes belong to the original reviewed stacks and app handles. A refusal before any native retirement keeps a previously accepted update available for independent forward recovery. Inspect the refusal in `runtime update status <plan-sha256>`. A migration or SDK change has its own recovery decision.

A confirmed transition failure attempts to restore the recorded roles and Console from the
installed artifacts once clean process retirement is established. For an
interrupted operation, inspect `omnitron runtime update status` before choosing
reconciliation or recovery for its exact receipt.
The receipt records the original error and any recovery failure. Once a
restoration start has been attempted, another recovery invocation inspects
that result and cannot launch the previous runtime again. For retained
configuration, the target controller first restores the previous owner and
applications, then restores previous backend and guardian roles through their
ordinary warm handoffs. Recovery may finish an interrupted handoff after
observing its committed roles. Before guardian effects, the runtime receipt
retains the existing guardian plan's private path and intent digest. A repeat
recover validates that binding and resumes the same `backend guardian apply`
transaction even while its backend is retired or its unit is configured.
It does not prepare another guardian plan or restart the owner.
Startup defaults which an older owner cannot
replace must still match before it is launched. An unproven
execution owner requires inspection before a new installation can start.

The automatic path requires independent supervision and retained containers.
Preparation runs `backend select <artifact> --check --check-return <current>`
when changing versions. One read-only command checks both installed artifacts,
compares the migration sets in each direction and previews each cold start.
Both previews must agree on retained containers and the control plane database.
Selection and configuration must still match after the previews. For an unchanged
artifact the command uses `--check` alone.
The target controller must advertise `coldStackAdmissionProtocol: 1`; it
performs stack restoration in both directions. Each replacement owner may consume the exact
infrastructure review once per enabled local stack in each direction. A retry
checks the durable claim. The stack keeps its saved boot policy and its full
release selection. Preparation reports an unsatisfied review before shutdown.
A stack running with disabled boot intent needs its intent reconciled before
a cold restart. A database expansion, Docker resource change or shared research
data transition has its own Omnitron review. Developer SDK mode and an
application's installed release remain independent of the platform version.

For a backend-only handoff with resident applications running, use
`pnpm exec xec update local-check` followed by `pnpm exec xec update local-apply`.
An explicit sealed `<dist>` is supported for this pair.

During a hot handoff, the candidate checks every retained container against
one current Docker observation. Earlier backends recorded mounts in Docker's
enumeration order. If the canonical check differs, the candidate can verify
the **whole** earlier receipt using that same observation in its original
order. It never tries permutations or selects a different format per service.
The monitor uses the canonical comparison for subsequent checks and retains
the original approval for recovery and return. A return checks the resources
again. If Docker no longer supplies the required evidence, handoff stops.

This check cannot approve a modified gateway configuration. Preserving the
gateway template requires a readable content digest. For a local working tree
with changed bind mounts, compare the mounted files with the recorded launch
before planning a separate configuration update. A running container alone
cannot establish which configuration the workers loaded.

During a hot handoff the serving backend pauses metric pulls and alert evaluations.
It persists samples from any outstanding child pull while finishing the alert rule
or sink transition already in progress. The next admitted backend resumes pending
deliveries from their database receipts, including accepted events whose rule has
since been disabled. If the 30-second deadline expires, the incumbent resumes
service. The error reports the active stages and the metric queue at the deadline.
An alert stage identifies the rule, project configuration, sink transition or
delivery receipt in progress. An older incumbent can report a generic metric
timeout for any of these stages, including alert delivery.

When the reported stage is metric storage, `omnitron metrics` shows the pending
and committed sample counts. On a PostgreSQL controller, run
`omnitron metrics --local-postgres-waits` with the same local database profile
as the daemon. It reads PostgreSQL's table estimates and groups visible non-idle
sessions by wait event, blocking and locks on the metrics table. Compare several
readings with the queue and committed count to distinguish a transient wait from
a sustained slowdown. The query reports aggregates and runs in read-only mode.

The infrastructure preflight reports the container and the first mismatch in
identity, ownership, enforced limits or specification. A saved Docker label
does not establish that a memory limit is enforced. Preservation also checks
the command produced by the image and any entrypoint override, the published
interfaces and the mounted volumes. An anonymous volume inherited from an
image is bound to its exact native identity in the reviewed plan. A change of
volume or restart generation requires a fresh review. Correct real resource
drift and qualify the rollback before stopping the stack.

## Cold-start infrastructure preview

Before a cold selection, run `omnitron --json backend select <sha256> --check`.
The candidate expands its own service presets and compares them with the native
containers. Each entry reports its current ID, predicted action and the names of
changed configuration fields. A historical declaration is labelled with its
capture time. Changes to projects, release mounts or application declarations
since that capture are checked against the actual definitions when each stack starts.
An older candidate can report runtime and migration compatibility only.

Boot and automatic stack resume can create missing services, start matching
stopped containers and apply verified legacy memory limits in place. They hold
an existing stack container when the effective declaration requires replacement.
A missing specification receipt also holds automatic startup. A full native
preservation review can establish the existing configuration before starting
the applications that depend on it.
Review that stack in Console or with `omnitron stack diagnose <project> <stack>`
and apply an intended change with `omnitron stack start <project> <stack> --infrastructure reconcile`.
A verified unhealthy container restarts with its native Docker ID and mounts.
Preparing the replacement image precedes graceful removal during reconciliation.
Reconciliation keeps named volumes and writable bind mounts attached to their
existing destinations. Changing the host directory of a writable mount requires
an explicit data migration. A release may replace a read-only bind mount such
as its static site. Docker inspection supplies the mount's access mode.

The health monitor records a restarting container while Docker owns its
restart, and reports a missing or unobservable service during recovery backoff.
After a lifecycle action, readiness is checked against the container ID that
the action addressed. A preserved stack derives its receipt and service states
from the same native inspection at admission, during monitoring and at handoff.

The master also checks its own PostgreSQL against the native image, process,
published port and mounts. Its data volume and bridge belong to the host.
An older installation can have this database attached to a project's bridge.
When every other setting matches, cold boot moves the running container to
`omnitron_default`. It attaches and verifies the host bridge before removing the
old endpoint and reads both native IDs again after an uncertain Docker reply.
The preview reports both bridges. Other differences hold startup for review.
If the move fails, recovery restores the original attachments. When host SQL
is unreachable after reattachment, the same container can require a second
PostgreSQL restart to restore port forwarding. Recovery checks the cluster
identifier through the container and its published SQL port, and retains the
original transition error.

## Recovery when the previous backend exits before grant transfer

A backend can exit while the owner still holds its original replacement ticket.
If a watched application rebuilt in the meantime, ordinary recovery can refuse
the original inventory. Pause writes to watched entry points **and their
imports**, including shared workspace libraries. Record any expected changes to
application and worker generations. Keep the original checkpoint intact.

Use the CLI from the qualified, sealed guardian runtime. The launcher on
`PATH` can still select a version that predates this inspection. Keep the
original instance home. These commands read the installation, the resident
owner and the original checkpoint while the public backend API is unavailable.

```sh
cli="$guardian_root/packages/0/dist/cli/omnitron.js"
"$guardian_root/node" "$cli" --json backend installation
"$guardian_root/node" "$cli" --json backend recover "$original_checkpoint" --check
```

On a managed macOS user installation, review the following evidence together.

| Observation | Required for this path |
| --- | --- |
| Previous process | `previousProcess` is `dead` and `markedPid` is null |
| Owner | The expected owner PID and epoch, `phase` is `prepared`, `writer` is `previous` |
| Journal | `durable` and `originalTicket` are true, `held` is false and `inFlight` is zero |
| Infrastructure | `previousAdoptionChecked` is true after the previous runtime verifies the native resources |
| Execution | Each running application, worker and generation matches the operator's intended current state |

A successful diagnostic can report `previousAdoptionChecked: false`. Stop in
that case. Compare the current inventory with preflight even if all checks
pass. A new review accepts the observed inventory and leaves the interval
since the checkpoint unverified. A timeout, an absent socket or a missing
PID file alone does not prove that a process exited.

Preparing a guardian plan **installs a sealed runtime** and writes a private
plan. Use the root of a qualified runtime advertising
`preparedSourceRecoveryProtocol: 1`. The previous backend remains selected.
Use the exact `file` returned by preparation as `guardian_plan`.

```sh
"$guardian_root/node" "$cli" --json backend guardian prepare "$guardian_root" --recovery-checkpoint "$original_checkpoint"
"$guardian_root/node" "$cli" --json backend guardian apply "$guardian_plan" --check
```

Review the plan, owner, selected backend and intended supervision change
before authorizing the replacement. Keep the plan private. After approval,
apply that plan once and inspect the outcome.

```sh
"$guardian_root/node" "$cli" --json backend guardian apply "$guardian_plan"
"$guardian_root/node" "$cli" --json backend installation
"$guardian_root/node" "$cli" --json status
```

Verify the previous backend release, cleared activation, new guardian, ready
certificate and unchanged owner. Recheck generations, health, watches and
native container IDs against the reviewed state. If a reply is lost, inspect
the installation and the original checkpoint first. A held preparation can
report `preparationOutcome` before a replacement checkpoint exists. Do not
resubmit a ticket operation or edit either checkpoint.

### When the restored source published a certificate and then exited

On a private, managed macOS user installation, the previous backend may have
accepted a new grant and published a `ready` certificate before the guardian
could confirm recovery. Use this path only for an `unconfirmed` hold from the
`preparedSource` transition above. The previous runtime must still be selected,
and the writer identified by that certificate must be provably dead.

Use a qualified CLI that lists `--certified-source` in its help. It may be
newer than the installed guardian. Keep the original instance home. The installation
identifies the admitted checkpoint. Omit the checkpoint argument and both
`--certified-candidate` and `--current-state`.

```sh
"$guardian_root/node" "$cli" --json backend installation --recovery
"$guardian_root/node" "$cli" --json backend recover --certified-source --check
```

Review the current owner and grant, application generations, workers and
watch registrations. Check the native infrastructure adoption result against
the resources you expect to preserve. A worker can rotate while the owner
continues serving. Investigate any change since certification before accepting
the new observation. The earlier interval remains unverified.

After approval, set `review` to the exact `review` digest from this check.
Submit it once. This hands a fresh same-release activation to the installed
guardian and retains the previous unconfirmed attempt in the history. The
original guardian plan stays intact. Never replay that plan. The guardian's
ordinary automatic recovery and retry policy takes over after acceptance.
Keep other control operations and watched changes paused through verification.
If the process is slow to start, inspect the supervisor and journal before
intervening. Do not issue an additional start.

```sh
"$guardian_root/node" "$cli" --json backend recover --certified-source --review "$review"
"$guardian_root/node" "$cli" --json backend installation
"$guardian_root/node" "$cli" --json status
```

The submission receipt alone cannot confirm recovery. Verify the live backend
release, cleared activation, ready certificate and unchanged owner. Recheck
application health, generations, workers, watches and native container IDs
against the accepted observation. If the reply is lost or activation is still
pending, inspect the installation and live status before any further action.

## Rollback after a candidate publishes its own certificate

During a hot replacement an application can restart after the original backend
retires. The candidate can publish a new recovery certificate before the final
inventory comparison rejects the activation. The original checkpoint then
describes an older set of processes.

Check the pending activation and use its original checkpoint path.

```sh
omnitron --json backend installation
omnitron --json backend recover <original-checkpoint> --certified-candidate --check
```

This inspection requires the candidate to have exited, a ready candidate
certificate and the same active owner with the committed candidate grant.
It checks both releases, the saved controller configuration, the project
registry and the native owner lifetime. A reviewed recovery hold excludes
this mode.

Compare the current applications and PIDs with the preflight results. Review
the original, certified and current inventory digests. Changes during the gap
remain unverified. If the current inventory and the previous release are the
intended rollback state, use the returned `sha256` for that exact observation.

```sh
omnitron --json backend recover <original-checkpoint> --certified-candidate --review <sha256>
omnitron --json backend installation
omnitron --json status
```

The current guardian restores the previous backend with a fresh owner ticket.
The original checkpoint stays intact. Verify the selected runtime, the cleared
activation, the owner PID, recovery readiness and each application generation.
After a lost reply inspect the installation and live status before taking
further action. A changed inventory requires a fresh review.

## Cold recovery after a reviewed writer exits

An `unconfirmed` hold with an admitted checkpoint can outlive the backend that
accepted the grant. This blocks project operations that require that backend.
With a CLI containing this diagnostic, run:

```sh
omnitron --json backend installation --recovery
```

The command reads the held plan, original and admitted checkpoints, selection,
execution journal, project catalogue and writer certificate. It returns the
admitted and durable epochs, digest comparisons, observed PID state, and the
certificate status and invalidation time. The **previous** writer snapshot in an
invalid certificate describes the last certified state. Older journals retain
only the first invalidation reason. Project registration, a matching source
configuration and running app identities cannot establish the final controller
state after that point. A successful inspection reports its findings and keeps
the hold in place.

To recover from the current local registrations, enabled stacks and durable
lifecycle choices, preview the decision while applications are still running.

```sh
omnitron --json backend recover --current-state --check
```

The preview returns `currentStateReview` only when the admitted writer has
exited and the persisted grant, catalogue, checkpoints and writer agree.
For Linux user services it also returns a `userServiceBinding`. Run the check
as the installation account while the services are online. The binding
identifies that account's user manager, both unit definitions and their cgroups.
Once both services stop, the same binding and digest must still match. Omnitron
checks the retained cgroup paths for surviving processes even when systemd has
cleared the units' `ControlGroup` properties.
Review the current declarations, data volumes, release pins and any pending
application operations before scheduling a cold restart. During that window,
stop the managed services normally. Use the preview's exact digest once the
owner records a clean shutdown.

```sh
omnitron --json backend recover --current-state --review <currentStateReview>
```

Omnitron verifies the native services, processes, boot and sockets, then
archives the original and admitted checkpoints, writer receipt, grant and
selection in one SQLite transaction with retirement of the held activation.
The interval since the last certified state is recorded as unverified. Retrying
the same digest returns the recorded decision. The existing rollback runtime
remains selected. Install or select the desired runtime and start the services
using the normal cold-start procedure. Verify stack readiness, queue delivery
and the Console after startup.

## Application releases and coupled hosts

An app release holds `RemoteDeployer.underLease` across `inspectInstalledBundle`, dependency installation, and app activation. Inspection returns `{root, version, commit}` for the immutable installed host and verifies its clean build, live process entry, and supervisor binding. App releases must not install/activate a host bundle or rewrite its service. They refuse an unfinished host upgrade.

`activateBundle` and `activateBundleHeld` are separate, disruptive host operations under the same machine lease. They capture all projects and app states, validate an installed candidate, check declared bindings and operational readiness, and durably write a private receipt before stopping the daemon. They rebind the same app releases, restore the previous boot selection, check exact online identities, supervisor ownership, dependency identity, and declared health. The held variant also checks its gateways before retention. Retention protects both previous and candidate bundles even with `keepVersions=1`.

## Application contract

Each registered project directory declares `omnitron.host-upgrade.json`:

```json
{
  "schema": 1,
  "apps": [{
    "name": "example/prod/api",
    "cwd": "/srv/example/releases/2026-10-25/apps/api",
    "version": "2026-10-25",
    "binding": {
      "kind": "hook",
      "bundleRoot": "/opt/omnitron/versions/0.3.0+local.commit.timestamp",
      "bundleEnv": "EXAMPLE_OMNITRON_BUNDLE",
      "rebind": ["pnpm", "--dir", "/srv/example/releases/2026-10-25", "install", "--no-lockfile"],
      "verify": ["node", "/srv/example/releases/2026-10-25/scripts/verify-binding.mjs"]
    },
    "health": ["node", "/srv/example/releases/2026-10-25/scripts/production-check.mjs", "--online"]
  }]
}
```

Every configured local app, including offline apps, needs its exact qualified identity, immutable canonical cwd, and release version. A framework-independent app explicitly uses `binding: {"kind":"independent"}`. Each previously online app also declares an operational `health` command; package resolution alone is not health. Offline apps are not health-probed or started. Hook executables are checked before disruption. Arguments execute literally without a shell under the recorded cwd. Binding and health commands receive the declared bundle environment variable. There are no project-name or package-manager heuristics.

Rebind hooks must change only framework dependency bindings and be repeatable against either recorded bundle. Verify hooks inspect physical binding/compatibility; health hooks inspect operational readiness. They must not deploy a different app version, migrate application data, replace source, or edit benchmark evidence. The version and source directory are declared release facts, not an independent source-content attestation. After verification the contract's bound root is updated atomically; cwd/version remain unchanged.

## Recovery

Receipts live at `/opt/omnitron/upgrade-receipts/<id>.json`, directory mode 0700 and file mode 0600. Each phase is recorded with a file fsync, rename, and directory fsync before the next mutation. Captured state includes prior/candidate bundle identity, every project and enabled stack, online/offline identities, app release contracts, and systemd unit contents/enablement when applicable. Treat receipts as private because service definitions may contain environment values.

Caught failures restore the previous bundle, original service definition and enabled state, and app dependency bindings; then they verify the previous online set and health. They never prune on failure or restore business data. Failure to complete recovery records `recovery-required`.

A lost controller can leave `running` at any phase. A new activation detects this before probing the serving daemon and recovers the recorded previous state first. It returns failure for the requested new upgrade: retry that upgrade after recovery. Explicit recovery is available through:

```sh
omnitron fleet recover <registered-node-name-or-id> <receipt-id>
```

The command uses the master's stored SSH credentials and the same target lease; the target daemon may be down. `RemoteDeployer.recoverBundleUpgrade` is the corresponding native API. Multiple unfinished receipts require an explicit ID. A changed/missing previous bundle, missing release cwd, unavailable hook, failed health, or lost SSH connection leaves recovery incomplete and retains the evidence.

## Supported boundary and verification

Current support is Linux, with an ordinary native systemd system/user unit or a manually forked daemon. It preserves systemd identity, unrelated environment, unit bytes on rollback, and enabled/disabled state. Native `ExecStart`, `WorkingDirectory`, and `OMNITRON_CWD` framework paths move together. Multiple supervisor scopes, service drop-ins/custom framework paths, other operating systems, enabled remote/cluster stacks, unknown live handles, and missing contracts refuse before stopping.

Existing daemon startup resumes entire enabled local stacks. Therefore a partially online enabled stack or an online disabled stack refuses before stopping; the upgrade does not guess how to preserve a partial stack through that boot policy. Disabled stacks remain offline. Exact qualified identities are required across projects; a bare basename cannot prove stack ownership.

The focused courts exercise phase failures, interrupted receipts, no-prune recovery, operational-health refusal, real filesystem receipt/hook/unit commands, and separate projects with the same app basename. RemoteDeployer adapter tests simulate daemon replies and inject failures; they are not live Linux/systemd deployment evidence. No live host mutation was performed while developing this mechanism.

Validation receipt (2026-10-25): 114 tests passed across 14 focused/neighboring files in 21.20 seconds; package typecheck passed. The current local build used for native preparation is deliberately stamped dirty until coordinated source commits finish. Initial adapter tests exposed rejection of valid semver `+local` versions; the installed-version validator now accepts that format. A read-only production probe exposed the native unit's `OMNITRON_CWD` binding; it is now validated and migrated with the other two native framework fields. No production upgrade result is claimed by these tests.

### Infrastructure lifetime

Project service disposal releases health monitors and janitors without removing
stack containers. Explicit stack/infrastructure teardown remains the operation
that removes them. The slave daemon also disposes its own monitor without
removing the data plane. Regression coverage traverses ProjectService, its stack
manager and a real InfrastructureService, proving that disposal preserves
containers while explicit teardown still removes them.

An already-running older daemon can still execute its former destructive
container teardown on the first transition. Its retained named volumes and
application declarations must be validated and backed up before that transition;
readiness is checked after recreation. A later ingress handoff must capture the
actual post-upgrade legacy container identity, not a stale pre-upgrade ID.

## Explicit infrastructure ownership handoff

After registering a changed local project configuration, the admin native
`OmnitronProject.refreshInfrastructureOwnership({project, stack})` operation
resolves the fresh validated stack through the same container resolver and
requirements merge as stack startup. It returns exact `released` and `adopted`
container names. It does not create, remove, stop, or restart containers.

The project lifecycle lock covers both the source read and the monitoring
handoff. A failed source read preserves the last validated configuration.
An active local runtime update retains its configuration until that update ends.

The operation freezes new monitoring/reconcile work and drains existing work
before changing ownership. Removed services leave the desired set; delayed
health snapshots cannot revive them after the operation returns. Retained
specifications must remain identical. Newly declared services can be adopted
only when already running with matching native ownership labels and spec hash;
missing, stopped, foreign, or changed services are refused. Restore the previous
profile, register it again, and invoke the same operation to restore monitoring
after an ingress rollback. A native ingress takeover must still validate the
exact container identity after the refresh drains prior work. This bounded
operation does not deploy changed service specifications or provision missing
infrastructure; those remain explicit stack deployment operations.

Lease confirmation is retained through reentrant `underLease` calls. Every
subsequent remote command, data command and `uploadToNode` transfer confirms
ownership first; failed confirmation also prevents rollback commands from
racing a new owner. Application controllers should use `uploadToNode`, not call
the bare transport while assuming the surrounding lease confirms each step.
Commands and upload promotion also run under the native host execution fence,
which verifies the lease token and holds its lock for the command lifetime.
Lease acquisition cannot replace a holder while that command is busy or its
durable execution intent is unresolved. A native timeout/abnormal exit retains
unresolved intent and refuses automatic retries; it does not infer that every
possible descendant has died.

A failed final verified-receipt write resets the in-memory outcome to running
before any rollback intent is saved. A crash during rollback therefore leaves
an unfinished receipt discoverable by native recovery, never an `upgraded`
receipt describing a stopped or partially restored host.

## Durable operator workflow barrier

An interrupted operation around a framework upgrade (for example, transferring
public ingress ownership) must also block ordinary app/fleet deployment. Native
`inspectInstalledBundle`, activation and recovery check the host registry at
`/opt/omnitron/platform-operations/<name>/pending.json`. Each journal has schema 1,
an exact `id` and an `outcome`. `running` and `recovery-required` block new work;
unknown, malformed or aliased registry entries fail closed. Finished receipts can
be archived after a crash without undoing the accepted operation.

A recovering orchestrator may pass `{ name, id }` to the native inspection,
activation or recovery call for its own captured journal. That allowance neither
bypasses another pending operation nor accepts a changed/missing identity. App
pipelines use the default unscoped inspection. The barrier is checked under the
host lease, alongside the separate native framework recovery receipts. It does
not replace execution fencing or make arbitrary administrator commands transactional.

Controlled host inspection/activation/recovery currently supports daemon port
9700 only; a different explicit target port is refused before SSH. Supervisor
rewrites first require the on-disk unit to equal the captured original or one
of this operation's two framework-bound variants. Outside unit edits are
preserved and force recovery-required instead of being overwritten.

### Remaining verification boundaries (25 October 2026)

The installed-tree receipt binds all installed dependency bytes and rejects
changes on reuse. The source bundle currently does not carry a generated npm
lockfile for all external transitive dependencies: their first resolution still
occurs during installation. This is not a claim of bit-for-bit dependency
reproducibility across fresh hosts. A lockfile/SBOM build step and an offline
installation check remain separate supply-chain work.

Execution fencing covers native leased commands and guarded upload publication.
An abnormal timeout or killed command retains durable unresolved intent; no
elapsed-time heuristic declares it safe to admit a new writer. Recovery needs
inspection of the recorded operation and host processes. Intentionally detached
late mutations and direct administrator operations outside the deployment
contract are not made transactional by this mechanism. A single physical host
also remains a failure domain; process recovery is not multi-host availability.

### Storage alerts and the 017/001 rollback release

The storage-alert bridge is commit `5be6b9744667ad4fe24fa0a7af17bcbc77b732ff`.
Build and seal it for the host's platform. Keep both immutable runtime roots, their
digests, the installation receipt and the schema plan through the rollback window.
`bf935080` and `1ff20dd5` use the same old registries. Their receivers lack trusted
alert provenance and their evaluators can close and deliver a replicated firing alert.

On the master, use the bridge or expanded release's CLI against the intended instance.
In the commands below, `$bridge_root` and `$target_root` are the sealed runtime roots.
Use their `packages/0/dist` directories for backend handoff. Capture the private file returned by schema preparation
as `$plan`. Review each check before the corresponding operation.

```sh
omnitron --json backend upgrade "$bridge_root/packages/0/dist" --check
omnitron --json backend upgrade "$bridge_root/packages/0/dist"
omnitron --json backend schema prepare "$target_root"
omnitron --json backend schema apply "$plan"
omnitron --json backend upgrade "$target_root/packages/0/dist" --schema-plan "$plan" --check
omnitron --json backend upgrade "$target_root/packages/0/dist" --schema-plan "$plan"
```

The bridge must be the selected and serving backend for schema preparation and application.
Application requires a current recovery certificate. The master records the exact old history,
new migration checksum, runtime digests and database identity. PostgreSQL 018 preserves ambiguous
historical `annotations.node` as an unverified report and keeps it outside automated delivery.
The master can roll its backend back with `backend upgrade "$bridge_root/packages/0/dist" --schema-plan "$plan" --check`
and then the same command without `--check`. Keep the expanded schema and the receipt.
The bridge continues distinguishing local, authenticated and historically unverified alerts.

On each SQLite node first select the same platform's bridge through the ordinary backend
handoff. A managed node needs a guardian advertising `nodeStorageExpansion: 1`.
Use `backend guardian prepare "$bridge_root"`, check the resulting guardian plan, then apply it
if the current guardian lacks that capability. Run `backend upgrade "$target_root/packages/0/dist" --check`
and `backend upgrade "$target_root/packages/0/dist"`. Local startup applies SQLite 002. To return use
`backend upgrade "$bridge_root/packages/0/dist" --check` and `backend upgrade "$bridge_root/packages/0/dist"`.
The bridge recognizes only the reviewed future SQLite checksum and preserves events and their rule.
The enrolled-node comparison also checks the controller ledger migration bodies.
The mesh sender retains storage entries while the receiving master lacks the storage alert capability,
subject to the node's ordinary outbox retention.

The backend handoffs retain the execution owner and application processes. Before either expansion,
the original binary remains a rollback option. After expansion the supported recovery target is
the sealed bridge. A PostgreSQL receipt belongs only to that rollback runtime, and an old SQLite
binary refuses the future history row. Reverting the binary to `bf935080` after expansion would
require a separate data restoration decision involving writes made since the backup.
