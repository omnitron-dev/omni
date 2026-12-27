# Reviewed additive migrations

Use `pnpm exec xec migrate-release` as a controller administrator. The ordinary
`preserve` and `seamless` checks still reject additions to migration history.
This separate path requires an immutable active release A on one confirmed
recipient, a prepared candidate B and a distinct prepared return release C.
All three need the same registered execution owner. C must have B's migration
history and static files and must serve data written by B.

The recipient must have an installed data owner that independently authorizes
the exact operation, fences all writers, records durable outcomes, checks
history and physical schema, and proves data and replay continuity. Review
requires a verified restore procedure. Missing owner support or missing audit
storage blocks application. The CLI cannot register an owner. Review
[the installed owner contract and failure cases](../../apps/omnitron/PRESERVED-MIGRATIONS.md)
before preparing release inputs.

## Prepare a same-SDK handler return

Use this profile for directly issued registry applications when the
return needs a reviewed change in an existing TypeScript handler. Start
from the clean primary main commit B. Keep B's migration programs,
installed SDK, lockfile and static artifacts unchanged. An earlier
incompatible application is never a substitute for C.

Place a private JSON list and the replacement files in a mode 0700
directory outside the checkout. Each file must be a physical single-link
file readable only by its owner. Use project-relative paths for existing
handlers and plain filenames for their replacements. For example,

```json
[{"file":"apps/article/src/handlers/approve.ts","source":"approve.ts"}]
```

```sh
pnpm exec xec recovery-handlers --project "$repository" --candidate "$candidate_commit" \
  --sdk "$sdk_commit" --scratch "$scratch" --changes "$scratch/changes.json" --dry-run
```

Review the source diff, old and new hashes, lock and SDK pins. Repeat with
`--review "$review"` in place of `--dry-run` and retain the exact JSON
output as the snapshot. The private Git ref is
`refs/omnitron/recovery/handlers-<review>`. Its sole parent is B. The
operation leaves the main branch, working files and index unchanged.

```sh
pnpm exec xec recovery-export "$policy" "$snapshot" --dry-run
pnpm exec xec recovery-export "$policy" "$snapshot" --review "$snapshot_sha256" > "$staged"
pnpm exec xec recovery-issue "$policy" "$snapshot" "$staged" --template "$return_template" --dry-run
```

The export checks the complete diff and reopens the files from Git.
Its review digest covers the snapshot file, including the final newline.
Use a separate approved issuer workflow ending with `build-return`.
Bind `{{base}}` and `{{ref}}` to the exact parent and return ref.
`{{returnReview}}` is the projection digest in the ref. Supply the usual
commit, tree, bundle, attempt and publisher parameters. The issuer must
verify the bundle prerequisite, registry inputs and exact output tree
in its own workspace. Use the final workflow review digest for the
corresponding `recovery-issue --review` operation. Lost replies resume
that checkpoint. Issuance does not activate applications.

Before using these inputs, verify A independently with
`reviewRegistryCliRelease` from `@omnitron-dev/omnitron/recovery-review`.
Supply the registered root, all application names, A's store and
source roots, release ID and manifest digest, and the SDK and lock
pins. Preserve the exact approved archive differences in the handler
approval. Protocol 3 uses `registryCli.incumbent` and
`registryCli.candidate`, each with `sdkCommit` and `lockSha256`.
The candidate pin also applies to C. List changed derived maps and
declarations in `registryCli.sidecars` with both hashes and their
application-relative output paths. Unexpected outputs are ineligible.

For an issuer with a private build mirror, bind the registered origin
digest and HEAD and the three immutable issuer checkpoint digests via
`registryCli.issuance`. Read the full checkpoints from the controller
account's private automation directory after preparation. Never edit an
origin to make it match an isolated build path. A single-release check
is diagnostic and grants no permission to migrate.

## Qualify the release set

Choose a new output path for the definition. Use the exact release IDs and
full Git commit for the protocol 3 Xec probe. Plan writes only the manual
Pipeline definition to stdout. It starts no run.

```sh
pnpm exec xec migrate-release plan --project "$project" --stack "$stack" \
  --release "$candidate" --recovery-release "$recovery" --probe "$probe" \
  --qa-node "$qa_node" > recovery-pipeline.json
```

For a separately approved handler delta, append both `--approval "$file"`
and `--approval-sha256 "$approval_digest"` to **plan, enrollment, review and apply**.
Use the same physical, single-link UTF-8 JSON file of at most 128 KiB at
each stage. The SHA-256 covers exact bytes including whitespace. The
controller checks the handler changes and all three manifest pins.

Review the definition and stage the verified releases, probe and policy
under the enrolled Linux QA account. The digest-pinned QA image and matching
installed verifier must already be available. Follow the
[recovery input staging instructions](../../apps/omnitron/README.md#stage-a-reviewed-handler-rehearsal-offline)
for separately approved changes. For ordinary release inputs on that node use
`pnpm exec xec recovery-inputs --definition recovery-pipeline.json --store "$store" --source "$checkout"`.

Use the [reviewed Pipeline sequence](../../apps/omnitron/README.md#pipelines-pinned-to-releases)
to check and save the graph, prepare the exact saved revision with a new
UUID v4, approve the digest and verify completion. Keep that run ID.
The controller checks the canonical graph and successful isolated full
and partial rehearsals, including replay. An offline report cannot replace
this run.

## Compare the enrollment inputs

After the approved Pipeline run succeeds, a controller administrator can
export the qualification before binding a data owner. Choose a new output
file and restrict access to the reviewers.

```sh
pnpm exec xec migrate-release enrollment --project "$project" --stack "$stack" \
  --release "$candidate" --recovery-release "$recovery" --probe "$probe" \
  --run-id "$run_id" > migration-enrollment.json
```

The command reopens the prepared sources, verifies the native run and
rechecks the placement. It neither contacts the data owner nor reserves
an operation. The response has `deploymentAuthorized: false`. Compare the
three release IDs, manifests, preparation digests, recipient and host key,
selection, revision, generations, migration list, protected record sets,
probe and proof digests with independently retained evidence. If an
approval was supplied, compare its SHA-256 too.

The returned `qualification` supplies the public fields of
`MigrationContext.qualification`. Its `digest` covers that object alone
using SHA-256 over UTF-8 JSON with recursively sorted object keys and
unchanged array order. Verify the separate `owner` fingerprint against the
execution owner before using it for `layout.owner`. This export cannot
authorize a call, install the data owner or substitute for a review.
After binding the independently approved owner, repeat the review below
against the same inputs. A changed placement requires fresh evidence.

## Review before authorizing changes

```sh
pnpm exec xec migrate-release review --project "$project" --stack "$stack" \
  --release "$candidate" --recovery-release "$recovery" --probe "$probe" --run-id "$run_id"
```

Check A, B and C, recipient, inventory, proof, additions, writer and application
sets, every schema fingerprint, replay set and restore proof. Use the returned
`digest` as `review_digest`. Keep it distinct from the Pipeline start digest
and any handler approval. Record a new lowercase operation UUID before apply.

```sh
pnpm exec xec migrate-release apply --project "$project" --stack "$stack" \
  --release "$candidate" --recovery-release "$recovery" --probe "$probe" \
  --run-id "$run_id" --review "$review_digest" --operation-id "$operation_id"
```

Only `accepted` exits successfully from apply. Read the JSON disposition
even if the command exits unsuccessfully.

| State | Meaning |
| --- | --- |
| `accepted` | B passed verification and stable readiness. |
| `returned` | A resumed with the original verified schema, or C passed verification on the advanced schema. Check `release`. |
| `cancelled` | The initial writer fence was refused with evidence of no change. |
| `held` | The operation lacks a proven next action. Keep its reservation and inspect the original ID. |

After a timeout, a missing reply or a hold, inspect the same operation.

```sh
pnpm exec xec migrate-release status --project "$project" --stack "$stack" --operation-id "$operation_id"
```

Status only reads the scoped journal. A null result indicates no visible record
for that scope and ID. A final `issued` event leaves its effect unresolved.
A final `selected` event means the controller committed the placement and
still needs acknowledgement from the recipient. Repeat the identical
approved apply to finish that exchange. This cannot rerun a launch or DDL.
The preceding check identifies the serving role. A complete exchange ends
with `finished`. No intermediate state authorizes a new operation.

Reconcile the owner's durable
evidence first. Any authorized continuation must keep the original inputs,
review and operation ID. The controller never repeats an issued effect.
There is no automatic down migration, infrastructure replacement or forced
opening of writers against an unverified schema.
