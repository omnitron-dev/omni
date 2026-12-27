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
and `--approval-sha256 "$approval_digest"` to **plan, review and apply**.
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
