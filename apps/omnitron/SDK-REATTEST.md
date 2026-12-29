# Confirm one local stack after an application update

Use this path for a registered development checkout with a previously
accepted registry SDK. The latest local platform receipt must contain
`registrySdk` for this stack in both the reviewed plan and target acceptance.
The same independent owner and build must still serve. The registered
checkout may have advanced to a new clean revision. Keep both original
workspaces, the frozen installation and the retained release archives.

After an application-only stop with `--keep-infrastructure` and its
approved working-tree start with `--infrastructure preserve`, run this
from the Omnitron checkout with the matching installed CLI on PATH

```sh
pnpm exec xec update reattest "$PROJECT" --stack "$STACK" --revision "$COMMIT"
```

The one-shot command confirms and records the observed launch. For an
independent review use `--dry-run` and then `--review "$DIGEST"`. Xec
invokes the installed CLI once, validates its receipt against the requested
workspace, stack and revision, and never resends a failed command. The
equivalent direct command is

```sh
omnitron --json sdk reattest --project-dir "$PROJECT" --stack "$STACK" --revision "$COMMIT"
```

Supply the full 40-character project commit already selected by the
deployment. This command never stops or starts a service. It checks the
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
healthy preserve launch. The public project name, physical scope, exact
preservation review and expected application names must still match.
Two fresh health observations must agree. The CLI compares the owner,
epoch, role processes, application generations, observed child processes,
pool sizes and target watches on both sides of the file scan. A transient
pending ownership observation permits only status reads for up to 60
seconds with unchanged process identities.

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
An owner change, a different generation, a changed watch or an altered
receipt invalidates the scoped evidence. Investigate the observed state
before planning a fresh application change. A failed check grants no
authority to repeat a start, issue a migration or restore files.

The observation binds a working tree and the processes currently serving.
It cannot prove historical application bytes for a mutable checkout.
Registry replacement, an initial unanchored installation and a platform
owner transition retain their own review paths. Remote releases use
immutable placement and launch evidence through [the deployment
workflow](DEPLOYMENT.md).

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
