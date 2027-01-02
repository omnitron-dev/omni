# Confirm one local stack after an application update

For an Omnitron update with the same registry SDK and launch approval,
follow the [local runtime procedure](HOST-UPGRADES.md#registry-sdk-checks-during-a-local-runtime-update).
Uncommitted application edits, new commits and a completed rebuild under
the same verified watch do not by themselves require reattestation. A
runtime update keeps the approved SDK revision. It grants no approval for
new application source.

Use `sdk reattest` to confirm a new application launch or an eligible static
asset revision. Both require a registered development checkout, clean at
the specified commit, with a previously accepted registry SDK.
The latest local platform receipt must contain
`registrySdk` for this stack in both the reviewed plan and target acceptance.
The same independent owner and build must still serve. The registered
checkout may have advanced to a new clean revision. Keep both original
workspaces, the frozen installation and the retained release archives.

### Review an application launch

After an application-only stop with `--keep-infrastructure` and its
approved working-tree start with `--infrastructure preserve`, run this
from the Omnitron checkout with the matching installed CLI on PATH

```sh
pnpm exec xec update reattest "$PROJECT" --stack "$STACK" --revision "$COMMIT"
```

The one-shot command confirms and records a launch with unchanged preserve
inputs. A changed preserve launch, including changed bootstrap inputs, requires
`--dry-run` and then `--review "$DIGEST"` with the exact returned digest. Xec
invokes the installed CLI once, validates its receipt against the requested
workspace, stack and revision, and never resends a failed command. The
equivalent direct command is

```sh
omnitron --json sdk reattest --project-dir "$PROJECT" --stack "$STACK" --revision "$COMMIT"
```

Supply the full project commit already selected by the deployment. Use
`git -C "$PROJECT" rev-parse --verify 'HEAD^{commit}'` for the checked-out
commit. Both consumer checkouts must use the same Git object format.
SHA-1 uses 40 lowercase hexadecimal characters and SHA-256 uses 64. The
CLI verifies the commit and tree in the repository's storage format and
rejects abbreviations. Framework and runtime commits remain SHA-1.

This command never stops or starts a service. It checks the
existing start, so wait for startup to finish before calling it. The JSON
result reports `state` as `accepted`, the review digest, application names,
the current registry binding and the predecessor platform receipt. To
separate preview from confirmation, use `--check` first, then submit
`--review "$DIGEST"` with the same inputs. A preview returns `reviewed`
and writes no receipt. Each invocation measures the SDK tree once.

The CLI takes the two existing SDK workspace locks. It verifies the
original acknowledged registry transition, frozen inputs, package bytes,
release and previous checkout. A new keep-stop must follow the accepted
platform update. The stop must have completed and been superseded by a
healthy preserve launch. The public project name, physical scope and expected
application names must still match. The CLI verifies the live preserve
review and includes it in the evidence for this launch.
Two fresh health observations must agree. The CLI compares the owner,
epoch, role processes, application generations, observed child processes,
pool sizes and target watches on both sides of the file scan. A transient
pending ownership observation permits only status reads for up to 60
seconds with unchanged process identities.

An explicit unhealthy or degraded probe can recover during review. The
reader keeps the original stop, owner, process inventory and watches pinned.
Recovery requires two healthy observations newer than the failed probe.
Unknown or stale health, a changed identity or a timeout fails the review.
Only observations are repeated. The CLI never retries a start or writes
a receipt while waiting.

One private receipt per stack and stop is retained under
`.omnitron/dev-sdk/registry-review-*.json`. Repeating the command with
unchanged evidence returns the same digest. A different review for that
stop fails. To inspect after a lost reply, use

```sh
omnitron --json sdk status --project-dir "$PROJECT" --stack "$STACK"
```

The CLI rechecks the installation and current owner. A scoped success has
`refresh.evidence.kind` equal to `stack-reattest`. A later accepted platform
update establishes its own baseline and supersedes this observation.
When `local-auto` verifies a replacement approval, it uses the separate
[`--runtime-review` check](HOST-UPGRADES.md#registry-sdk-checks-during-a-local-runtime-update).
Its `runtime-reattest` result covers the recorded launch after further
application edits. It cannot confirm the current checkout.

An owner change, a different generation, a changed watch or an altered
receipt invalidates the original `stack-reattest` evidence. Investigate the observed state
before planning a fresh application change. A failed check grants no
authority to repeat a start, issue a migration or restore files.

The observation binds a working tree and the processes currently serving.
It cannot prove historical application bytes for a mutable checkout.
Registry replacement, an initial unanchored installation and a platform
owner transition retain their own review paths. Remote releases use
immutable placement and launch evidence through [the deployment
workflow](DEPLOYMENT.md).

### Review a static asset change without stopping applications

One classic application in the retained launch may explicitly declare
a list of browser assets that it serves directly. For example, an entry
with its own directory can set these fields before the owner is accepted.

```ts
{
  name: 'site', cwd: 'apps/site', script: 'server.js', watch: false,
  staticCheckoutFiles: ['public/site.css', 'public/logo.webp'],
}
```

The operator must ensure that no managed process uses these files for
startup, configuration or builds. Declare exact, tracked, non-executable
paths relative to the application's working directory. The list accepts
CSS, PNG, JPEG, WebP, GIF, ICO, WOFF and WOFF2. The accepted private launch
must already contain this declaration. Changing it requires a launch review.

Use the installed CLI to check a new clean revision. Review the stack,
confirmed members and revision before approving the returned digest.

```sh
omnitron --json sdk reattest --project-dir "$PROJECT" --stack "$STACK" --revision "$COMMIT" --check
omnitron --json sdk reattest --project-dir "$PROJECT" --stack "$STACK" --revision "$COMMIT" --review "$DIGEST"
```

The check compares the retained and current Git trees, physical tracked
files, SDK, owner, processes and watches. It requires the same accepted
stop and serving generations. The separate `registry-checkout-*.json`
receipt confirms the reviewed checkout only. It cannot authorize a new
launch. A previous scoped launch review is eligible once an accepted
local update has recorded it. The CLI reopens that approval and its
original owner receipt, then verifies the complete renewal history.
Each revision is compared with the checkout in that accepted update.
Approving a later revision leaves the earlier receipts intact.
Keep the tree stable throughout confirmation and recheck with
`sdk status --stack` after an uncertain response.

Use the application launch procedure above for code changes, a file
addition or deletion, a watch overlap, links, a scoped launch that no
accepted local update covers, or a missing declaration. A directory marked `watch: false`
alone provides no evidence about build inputs.

### Review a changed launch before the platform update

If the installed CLI cannot verify the new launch, use the exact approved
Omnitron commit at the tip of the clean primary `main` checkout. Set
`OMNITRON_DEV_CACHE` to the absolute path of the private local runtime cache
on the mounted development volume. Keep `COMMIT` set to the application
revision and `READER_COMMIT` to the separate Omnitron revision.

```sh
pnpm exec xec update reattest "$PROJECT" --stack "$STACK" --revision "$COMMIT" \
  --reader-commit "$READER_COMMIT" --dry-run
```

Check the returned stack, revision, SDK binding, confirmed applications
and owner. Use the resulting `digest` as `DIGEST` to record this launch.

```sh
pnpm exec xec update reattest "$PROJECT" --stack "$STACK" --revision "$COMMIT" \
  --reader-commit "$READER_COMMIT" --review "$DIGEST"
```

Xec verifies the sealed runtime, producer and both build stamps. A cache miss
can build the exact revision in an isolated workspace even during preview.
Before invoking the sealed CLI, Xec rechecks the primary checkout, its clean
HEAD and the CLI stamp. A failed verification stops the command. Neither
invocation selects a runtime, changes the serving owner or installs an SDK.
Keep the accepted SDK and owner in place until the separate platform update.

### Keep development caches outside the installation

Some Vite launches write both `node_modules/.vite` and
`node_modules/.vite-temp` between the frozen install and acceptance. Set
`cacheDir` to a project-specific directory outside the owned paths. When
the runtime can load the configuration directly, use
`configLoader: 'native'` with Vite's JavaScript API to avoid bundling a
temporary configuration into the installation. Check both configuration
loading and dependency optimization in the consumer. Apply the same rule
to test transform caches. Never exempt those paths from ownership checks
or rewrite the reference receipt to bless a changed tree.
