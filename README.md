# Omni

Omni is a TypeScript platform for building, connecting and operating applications. Titan supplies backend lifecycle and dependency injection; Netron connects services and clients; Prism supplies React UI; Omnitron supervises applications; Lumen builds documentation from the same document model used by its UI and services.

The packages share contracts while keeping their responsibilities separate. Applications own domain logic, identity and deployment policy. TypeScript types help callers use an API; server-side validation and authorization remain explicit.

## Packages

| Area | Packages |
| --- | --- |
| Applications and operations | [Omnitron](apps/omnitron/README.md), [Console](apps/omnitron/webapp/README.md), [Titan](packages/titan/README.md), [process management](packages/titan-pm/README.md) |
| Service communication | [Netron browser client](packages/netron-browser/README.md), [React bindings](packages/netron-react/README.md), [protocol contracts](packages/netron-protocol/README.md), [HTTP core](packages/netron-http-core/README.md) |
| UI and documentation | [Prism](packages/prism/README.md), [Lumen](packages/lumen/README.md), [document AST](packages/lumen-ast/README.md), [Lumen UI](packages/lumen-ui/README.md), [migration](packages/lumen-migrate/README.md), [Titan Lumen](packages/titan-lumen/README.md) |
| Data and storage | [Database](packages/titan-database/README.md), [Redis](packages/titan-redis/README.md), [cache](packages/titan-cache/README.md), [storage](packages/titan-storage/README.md), [knowledge base](packages/kb/README.md) |
| Application services | [Authentication](packages/titan-auth/README.md), [access rules](packages/access/README.md), [events](packages/titan-events/README.md), [notifications](packages/titan-notifications/README.md), [mailer](packages/titan-mailer/README.md), [scheduler](packages/titan-scheduler/README.md) |
| Coordination and observability | [Discovery](packages/titan-discovery/README.md), [locks](packages/titan-lock/README.md), [rate limiting](packages/titan-ratelimit/README.md), [health](packages/titan-health/README.md), [metrics](packages/titan-metrics/README.md), [telemetry relay](packages/titan-telemetry-relay/README.md) |
| Shared utilities | [Common](packages/common/README.md), [CUID](packages/cuid/README.md), [event emitter](packages/eventemitter/README.md), [MessagePack](packages/msgpack/README.md), [testing](packages/testing/README.md) |

Each public package is published under `@omnitron-dev`. Package READMEs describe installation, the public entry points and the required host services. The Console is a private workspace application.

### Install a published package

Use `https://registry.omnitron.dev/` for the complete dependency graph. The registry provides public reads for `@omnitron-dev`, `@xec-sh` and `@kysera` and proxies third-party dependencies. Consumers and CI need no registry token. In a separate project, set the following entries in the project's `.npmrc` before installing a package. Keep publishing credentials out of that file.

```ini
registry=https://registry.omnitron.dev/
@omnitron-dev:registry=https://registry.omnitron.dev/
@xec-sh:registry=https://registry.omnitron.dev/
@kysera:registry=https://registry.omnitron.dev/
```

```sh
pnpm add @omnitron-dev/lumen
```

## Develop the workspace

Use Node.js 22.22.2+ on 22.x, 24.15+ on 24.x, or 26+ for the full development toolchain, and the pnpm version pinned in `package.json`.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm check:scans
```

For an explicitly authenticated install on a controller with Xec already in the workspace, use
`./node_modules/.bin/xec workspace-install --managed-registry` to install
the locked dependencies with the controller's registry reader. The command
closes the reader session before building approved dependencies. After
editing manifests, run it first with `--lockfile-only`, inspect the lockfile
diff, then repeat without that option to install.

### Verify a checkout

Run these commands from the repository root after the frozen install.

```sh
pnpm exec xec verify --dry-run
pnpm exec xec verify
pnpm exec xec verify --ci --dry-run
pnpm exec xec verify --ci
```

The local command checks the UI, Xec and Kysera version inventory against the lockfile.
It then runs the verification, archive and version comparison tests with local
fixtures. It needs no network, controller, registry session or running services.

`--ci` adds the Turbo workspace build and recursive package and application
typechecks. It writes normal build outputs. Source scans, dependency audits,
integration and browser suites, and release qualification remain separate jobs.

On a shared machine, use `pnpm exec xec verify --ci --serial` to run one
workspace task at a time in both Turbo and pnpm. The same checks and timeouts
apply. Individual compilers can still use multiple threads.

Use `--dry-run` with either mode to print a JSON plan without executing steps.
The plan includes `mode` and ordered `steps`, each with `name`, `command`,
`args` and `timeoutMs`. A failed or cancelled step stops the sequence.

### Check UI and SDK package versions

Use `pnpm exec xec check-ui-versions --offline` to inventory public Omnitron
workspace packages, direct dependencies of Lumen and Prism, and all workspace
declarations of Xec (`@xec-sh/*`) and Kysera (`@kysera/*`). This includes
development, optional and peer dependencies and npm aliases. The checker
rejects aliases that replace a named Xec or Kysera package with a different package.
On a controller, `pnpm exec xec check-ui-versions --managed-registry` also
checks each distinct package once against `registry.omnitron.dev` with the reader.
Neither mode installs dependencies or modifies the lockfile.

The JSON report includes the lockfile SHA-256, each resolved version, the latest
stable version and the latest version allowed by both the declaration and lock
specifier. For exact patches, `patchHash` records the lockfile hash after checking
the package snapshot. For possible upgrades, `peerConflicts` lists unmet peer
ranges against the same workspace's inventoried direct dependencies. A version
within range may still require a patch port or coordinated peer upgrades.
Inspect `local-ahead`, `outside-range`, unpublished pins and packages
without stable versions separately. Review patches and test consumers before
upgrading. Registry errors and missing lock entries make the check incomplete.
When an inventory is incomplete, the command finishes writing the JSON report
to standard output before exiting with an error. Keep diagnostics on standard
error separate when saving the report.

### Verify the original Xec archives

Use the repository's Xec commands to prepare an offline review for one
pnpm importer. Supply an independently reviewed SHA-256 of the lockfile
and an existing private output directory owned by the operator. Preparation
uses the managed reader for `https://registry.omnitron.dev/` only when
archives are missing.

```sh
pnpm exec xec prepare-xec-archives --managed-registry \
  --lockfile "$LOCK" --lock-sha256 "$LOCK_SHA256" --importer . --output "$ARCHIVES"
```

Retain the returned `receiptSha256` separately from the directory. Each
receipt binds the registry, importer, lockfile digest and sorted archive
list with exact names, versions and SHA-512 integrity values. To cover a
second lockfile, pass the earlier digest with `--reuse-sha256`. Repeat this
option for each trusted receipt that supplies existing archives.
An interrupted or unverified directory cannot authorize reuse.

```sh
pnpm exec xec verify-xec-archives --lockfile "$LOCK" --importer . \
  --receipt "$ARCHIVES/$RECEIPT_SHA256.json" --receipt-sha256 "$RECEIPT_SHA256" \
  --archives "$ARCHIVES"
```

Verification works offline. It follows direct and transitive `@xec-sh`
dependencies through workspace links and exact peer snapshots, then
requires the original compressed bytes for their complete dependency graphs,
including optional platform packages. Each file is named with its lowercase
hexadecimal SHA-512 and the extension `.tgz`. The verifier checks the
embedded package name, version and dependency coverage without installing
packages or running their scripts. An extracted pnpm store cannot replace
an archive. An independently retained receipt establishes what was checked
at collection time. It cannot establish current registry availability.

`pnpm check:scans` runs the reviewed source gates and both worklists. The
destructive-site report separates detected file/function keys that match a
recorded review, new keys awaiting review and historical keys absent from
the checkout. Build-age comparisons show how many packages have both source
and build output.

Use `pnpm check:scans --report <new-file>` to retain every analyzer's counts,
stdout and stderr. Linux CI uploads the same JSON as `source-scans`. Exit 0
allows completed worklist findings. Exit 1 indicates blocking gate findings.
Exit 2 indicates an incomplete check or report, including a missing analyzer
or a process that exited without its completion receipt.

pnpm owns the workspace installation and lockfile. Turbo owns the dependency graph and build cache; Xec orchestrates repository and release workflows. Build through these commands so secondary package outputs are included.

```sh
pnpm test:ci
pnpm test:e2e
pnpm lint
```

Tests use Vitest, Node's test runner and Playwright. Integration suites require the services declared by their fixtures; use dedicated Redis and database instances. Package scripts provide narrower checks. `pnpm check:packages` exercises packed package consumers after a build, and `pnpm check:reproducibility` compares independent release builds.

To use a source checkout from another application, follow the [Omnitron SDK workflow](apps/omnitron/README.md#source-sdk-development). It builds the declared framework graph and manages a private development lock while preserving the registry baseline. Selecting an SDK does not deploy an application.

## Releases and runtime changes

Use the pinned Xec CLI on a clean `main` checkout. Choose an unused stable version and describe the changes under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md). The managed dry run checks the branch, remote tag, [build dependencies](.xec/release-policy.mjs) and version availability for every package. It reserves nothing. The example uses a shell variable holding the selected version.

```sh
pnpm exec xec release "$VERSION" --dry-run --managed-registry
pnpm exec xec release "$VERSION" --ship --managed-registry
pnpm exec xec release "$VERSION" --published
```

`--ship` commits versions and the changelog, pushes the exact source, requests Linux preparation and waits for source CI. It accepts the archives, publishes them to Verdaccio at `https://registry.omnitron.dev/` and creates the GitHub release. GitHub Actions downloads dependencies anonymously and cannot publish. The local operator must specify `--managed-registry` for production uploads. Xec requests the controller publisher only for an admitted upload. The explicit loopback registry option is reserved for isolated tests and cannot use a controller account.

All direct Xec dependencies of the workspace root and the Omnitron CLI must declare and resolve versions in `^0.13.11`. Publication and recovery use `shipRelease` and the scoped `omnitronRegistryCommand` from `@xec-sh/ops/release`. Omnitron checks the entire batch before `--ship` or `--finish` pushes the tag. Each operation that can upload packages requires the latest successful `ci.yml` push for the exact commit on `main`, including the [required jobs](.xec/release-policy.mjs). Xec verifies the destination repository and tag before uploading. A missing or failed check blocks publication even when the packages were prepared elsewhere.

Before creating the GitHub release, Xec anonymously downloads every sealed archive into an empty cache and checks the SHA-512 and distribution channel. Omnitron compares each package name, exact version and `gitHead` to the accepted batch. The final receipt reports `complete: true` only after both sources agree and Omnitron verifies the full release notes and package inventory, including on retries.

`--published` compares the GitHub inventory and tag with public registry metadata without a local archive batch or registry credentials. Both sources must agree for host updates too. To verify the actual downloads and recover a missing GitHub release, use `--github-only` on the sealed checkout.

### Inspect or resume a release

Run `pnpm exec xec release <version> --status` in the same clean checkout. This reads local receipts as JSON, including the GitHub run link when known. It works while another terminal holds the publisher lock. Keep `.release-artifacts/` and the version commit intact.

| Local observation | Next action |
| --- | --- |
| `no-sealed-archives` | Check the version and checkout. Keep the original commit and any preparation files. |
| `waiting-for-preparation` | Repeat the same `--ship` command. Xec looks up the saved request and checks the successful workflow attempt. An unconfirmed dispatch stays pending. |
| `awaiting-acceptance` | For a local preparation, repeat `--prepare` to retest the retained archives. |
| `awaiting-tag` | Repeat the original preparation or receipt step on the same revision so Xec can verify the batch and create the local tag. |
| `prepared` | Use `--finish --managed-registry`. Xec checks the batch before pushing the tag. |
| `partial-publication` | Check `uploads` below. Once resolved, use `--resume --managed-registry` with the original version and archives. |
| `registry-receipts-complete` | Run `--published` to compare both destinations. If GitHub creation was interrupted, use `--github-only`. |

If GitHub finished preparing a release and the download was interrupted,
keep the original checkout and its dispatch receipt. A qualified operator
can fetch that exact run into the clean release checkout. The run, attempt,
source and inventory must match. Use the original full commit ID.

```sh
pnpm exec xec release "$VERSION" --receive "$RUN_ID" \
  --workspace "$ABSOLUTE_CHECKOUT" --prepared-commit "$COMMIT"
```

The receipt step creates only a local tag. Large supported GitHub archives
are read in bounded ranges. A transient read error keeps completed ranges
in memory and reduces concurrency. If the process exits, the next attempt
downloads the archive again. Xec verifies the archive digest and exact
file list before accepting the package batch.

For a local build, use `--prepare` followed by `--finish --managed-registry` with the same version. To push only the prepared commit and annotated tag, use `--push`.

After the exact tag is on the remote, `--publish` and `--resume` are equivalent. Both reuse the sealed archives, reconcile previous uploads and complete the release on Verdaccio and GitHub. A missing or different remote tag blocks uploads.

- For `uploads.rejected`, correct the reported authorization problem before retrying.
- For `uploads.waiting`, Xec checks the original submission and waits for downloadable bytes and the distribution channel.
- For `uploads.uncertain`, a lost reply can mean the registry already has the package. A retry stops if the original upload is still invisible. Reconcile that version with the registry operator. Keep the journal intact and never submit a second upload as a probe.

### Finish a prepared release after main advances

Keep the clean release checkout on its local `main` branch at the exact
reviewed commit. Retain its annotated tag, original archives, preparation
receipt and notes. Use a qualified Xec operator with the public
`pushPreparedReleaseTag` capability. The release checkout and operator
must use the same publication policy and recipe.

```sh
pnpm exec xec release "$VERSION" --finish --managed-registry \
  --workspace "$ABSOLUTE_CHECKOUT" --prepared-commit "$COMMIT"
```

The command checks the repository, source CI and all sealed archives.
It verifies that the remote branch contains the prepared commit and pushes
only its annotated tag. Registry publication and GitHub release verification
then run under the original release lock. A different tip during the push,
a mismatched tag or an unavailable capability stops the operation. Inspect
the remote references and the original release journal before resuming.

### Recover a missing GitHub release

Use the current driver with a clean checkout of the original version tag. Keep the original `.release-artifacts/<version>/<commit>/` there, including the tarballs, `producer.json`, `release.json`, `PREPARATION.json` and `NOTES.md`. Set `CHECKOUT` to that directory's repository root. Omit `--workspace` when already on the release commit.

```sh
pnpm exec xec release "$VERSION" --github-only --workspace "$CHECKOUT"
pnpm exec xec release "$VERSION" --published
```

This operation retains the `--github` alias. It needs access to GitHub and public package reads. It can create a missing GitHub release and leaves an existing release untouched. It cannot request a publisher session, change registry tags, upload archives or trigger CI. GitHub write access is required only to create the release.

The command checks the exact tag, acceptance receipts, original notes and every downloaded archive. For older toolchains, it can read literal dependency declarations from the tagged policy and compare them with the tagged manifests without executing the historical policy. Unknown expressions or a change to the remaining policy block recovery. If GitHub already has a different description or inventory, investigate the mismatch before retrying.

### Applications and package checks

For registered private applications, `xec release ID --ship --profile PROFILE.json --issuer INPUT.json --out RECEIPT.json --destination PATH` stages the reviewed build with Files and publishes its identity through the project's Git remote. See [stack profiles, resumption and migration recovery](apps/omnitron/HOST-UPGRADES.md#published-application-releases).

Preparation builds and packs once against the exact source commit. Xec retains those archives before checking three independent npm consumers: the minimal runtime, all public packages together and Lumen on its own. Rejected acceptance can retry the same producer without rebuilding or repacking. Changed source, build environment, driver or archive bytes cause refusal. The final release record appears only after acceptance and cleanup succeed.

`xec release-build`, `xec check-packages` and `xec reproduce` implement these checks. The runtime and Lumen each use an ordinary `npm install`. The complete SDK generates a fresh lockfile and installs it with `npm ci`. Each consumer verifies the installed archives and audits its dependencies. Lumen also runs SSR, MCP and browser checks against its installation.

After a clean build, run `pnpm exec xec check-packages` to check the public archives without publishing. To inspect an existing batch, use `pnpm exec xec check-packages --archives /absolute/path/to/inventory.json`. The inventory is an array of records with `name`, `version`, absolute `file` and `integrity` (SHA-512). Xec checks those exact bytes again before publishing or resuming a release.

Source maps must work from the package alone. Xec checks JavaScript, CSS and declaration directives, inline maps, hidden maps and indexed sections, including bundled dependencies. Each original source needs either an embedded string in `sourcesContent` or a file in the same archive. A local checkout cannot supply missing files. Errors identify the package and file. Fix the producer and prepare a new batch if a sealed archive fails.

For published TypeScript builds, keep JavaScript maps self-contained with `inlineSources`. Only enable declaration maps when shipping their original sources. Bundled third-party declarations keep their types and omit their development-only map footers. Do not copy extra dependency sources into a package to silence a warning.

In CI, `pnpm check:reproducibility --out "$out"` retains the matching runtime and SDK in a new directory. On the same runner, `pnpm check:packages --qualification "$out" --install-consumer "$consumer"` checks the retained archives against HEAD and the producer Node version. Choose an unused path for each directory. If the receipt or package bytes have changed, the check fails before installation. This runs in parallel with workspace type checks.

Finish verifies the accepted archive inventory, canonical producer/acceptance receipts and recorded source, recipe, policy and dependency lockfile. It publishes those exact bytes without repeating builds, consumer checks or runtime-tree hashing. The publisher may use a different Node version or environment from the recorded producer. Missing acceptance, failed cleanup or changed evidence prevents publication.

Xec moves the reviewed changelog entries into a dated section with the package versions. Preparation writes `NOTES.md`. Publication and retries compare the saved notes with the exact release commit and verify the text returned by GitHub.

### Qualify a runtime update

Use [managed backend updates](apps/omnitron/HOST-UPGRADES.md) after runtime qualification.

```sh
pnpm exec xec release <version> --qualify --previous <full-commit> --push-source
```

It retains the required independent second build, CI and native transition/rollback checks on the configured Node versions. Managed fleet updates use that qualification; publishing npm packages does not grant activation authority. The complete runtime qualification is not a prerequisite for npm publication.

Source development and npm publication do not activate managed applications. Backend and resident-owner updates, application release selection and infrastructure reconciliation have separate reviewed operations. Use the [Omnitron lifecycle documentation](apps/omnitron/README.md) for those boundaries.

After a committed local batch, `pnpm exec xec update local-sync` prepares the
local runtime, Console and stack transition for review. Set `OMNITRON_DEV_CACHE`
to a private development volume. Xec reuses a sealed local release build for the
same commit, platform, architecture and Node producer. Xec verifies the bytes
locally without a CI connection. For a new development build, once the native
plan has installed and verified its own copy, Xec keeps its digest in the cache
and releases the duplicate with the private build workspace. A refused preflight
keeps the sealed candidate for retry. A successful retry releases the duplicate
after checking the independent installation. Use `pnpm exec xec update local-cleanup --status`
to inspect pending work and verified duplicates from older builds. Omit `--status`
to collect them. Xec locks each registered build, verifies both copies against the
same digest and source stamps, then queues only the cache copy. Installed releases,
rollback installations and unrelated directories stay in place.
Apply the returned plan with `--review <digest>` only after reviewing its scope
and recovery instructions. Use `--status` to inspect an interrupted operation.

## Documentation

[Project documentation](https://omnitron.dev) · [Repository workflow](AGENTS.md) · [Release workflow](.xec/commands/release.js) · [Qualification policy](.xec/release-policy.mjs)

## License

[MIT](LICENSE). Individual packages retain notices for bundled third-party assets.
