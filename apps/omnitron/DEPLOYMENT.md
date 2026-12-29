# Deployment paths and incident recovery

Use the controller as the sole authority for changes on a registered node.
An immutable source, an approved transition and a running process are three
different facts. Preserve all three records across controller restarts.

| Change | Entry point | Durable evidence | Success condition |
| --- | --- | --- | --- |
| Application on a registered node | `xec update stack-auto POLICY` | Issuer receipt, Files publication, placement journal, controller review | The selected release owns the launch and passes the health observations |
| Delivered Linux system plan | `xec update host-auto POLICY --review DIGEST` | Verified plan inbox, preparation, selection consumption, operator result and final audit confirmation | An accepted host receipt and two matching observations of the current replacement |
| Development machine | `xec update local-auto --commit SHA` | Prior accepted development scope, candidate digest and live identity | The same reviewed local scope, exact builds and application generations |
| Consumer SDK | [Registry SDK](README.md) | Frozen lock, ownership, recovery snapshot and launch proof | The selected stack acknowledges the installed SDK and its current generations |

## Application release

Use one private policy per placement. The normal invocation resumes the
placement before issuing anything for a newer Git tip. Build, transfer and
recipient checks may run while the old release serves.

```sh
pnpm exec xec update stack-auto "$POLICY" --dry-run
pnpm exec xec update stack-auto "$POLICY"
```

The dry run is optional. A watcher can prepare in advance with
`--watch --until prepare`. A preparation worker cannot own activation.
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

## Delivered Linux platform

This command starts at the [verified plan delivery](HOST-UPGRADES.md#passive-delivery-of-an-administrator-build-and-a-reviewed-plan).
The installed controller and CLI must support the final audit record and
`system-transition status`. Upgrade those components before using this
workflow. A controller built before that support cannot supply this proof.

The current delivery contract accepts schema 4. A, B and C are consecutive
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

An infrastructure sweep can temporarily put the owner's recovery
certificate into `pending`. When a retained SDK or preservation review
requires a shutdown inventory, Xec waits up to 60 seconds on each side of
the SDK check. It reads status again only for that explicit state, with
the same controller, owner, guardian, epoch and process identities.
It does not repeat admission, the SDK scan or the stop. A failed read,
conflicting work, changed process inventory or expired deadline blocks
the transition before shutdown. Final private inventory checks still apply.

## Outstanding delivery boundaries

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
