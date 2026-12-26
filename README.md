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

## Develop the workspace

Use Node.js 22.22.2+ on 22.x, 24.15+ on 24.x, or 26+ for the full development toolchain, and the pnpm version pinned in `package.json`.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm check:scans
```

On a controller with Xec already installed in the workspace, use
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

The local command checks the UI and Xec version inventory against the lockfile.
It then runs the verification, archive and version comparison tests with local
fixtures. It needs no network, controller, registry session or running services.

`--ci` adds the Turbo workspace build and recursive package and application
typechecks. It writes normal build outputs. Source scans, dependency audits,
integration and browser suites, and release qualification remain separate jobs.

Use `--dry-run` with either mode to print a JSON plan without executing steps.
The plan includes `mode` and ordered `steps`, each with `name`, `command`,
`args` and `timeoutMs`. A failed or cancelled step stops the sequence.

### Check UI package versions

Use `pnpm exec xec check-ui-versions --offline` to inventory public Omnitron
workspace packages, direct dependencies of Lumen and Prism, and workspace Xec declarations.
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

Use the pinned Xec CLI on a clean `main` checkout. Choose an unused semantic version. The managed dry run checks the branch, remote tag, [build dependencies](.xec/release-policy.mjs) and version availability for every package. It reserves nothing.

```sh
pnpm exec xec release <version> --dry-run --managed-registry
pnpm exec xec release <version> --ship --managed-registry
pnpm exec xec release <version> --published --managed-registry
```

`--ship` commits versions and the changelog, pushes the exact source, requests Linux preparation and waits for source CI. It accepts the archives, publishes them to Verdaccio at `https://registry.omnitron.dev/` and creates the GitHub release. The controller supplies a reader for verification and a publisher for uploads. GitHub Actions has read access only. Without `--managed-registry`, configure your npm client for this private registry.

The publisher checks every accepted package name, exact version, Git commit and SHA-512 against the registry before creating the GitHub release. It then rechecks the GitHub tag and complete inventory, including on retries. `--published` independently reads the [configured release sources](.xec/release-policy.mjs). By default the GitHub inventory must agree with the registry. Registry-only verification checks the platform package. GitHub-only verification checks the tag and release inventory.

### Inspect or resume a release

Run `pnpm exec xec release <version> --status` in the same clean checkout. This reads local receipts as JSON, including the GitHub run link when known. It works while another terminal holds the publisher lock. Keep `.release-artifacts/` and the version commit intact.

| Local observation | Next action |
| --- | --- |
| `waiting-for-preparation` | Repeat the same `--ship` command. Xec looks up the saved request and checks the successful workflow attempt. An unconfirmed dispatch stays pending. |
| `awaiting-acceptance` | For a local preparation, repeat `--prepare` to retest the retained archives. |
| `partial-publication` | Repeat the original `--ship` or `--finish` with the same registry options. Resolve rejected access first. For `uploads.uncertain`, Xec waits for evidence of the original upload before allowing publication to proceed. |
| `registry-receipts-complete` | Run `--published --managed-registry` to verify live publication. If GitHub creation was interrupted, repeat `--ship` or `--finish`. |

For a local build, use `--prepare` followed by `--finish` with the same version and registry options. `--resume` covers only the registry stage. Use `pnpm exec xec release --help` for individual operations.

### Applications and package checks

For registered private applications, `xec release ID --ship --profile PROFILE.json --issuer INPUT.json --out RECEIPT.json --destination PATH` stages the reviewed build with Files and publishes its identity through the project's Git remote. See [stack profiles, resumption and migration recovery](apps/omnitron/HOST-UPGRADES.md#published-application-releases).

Preparation builds and packs once against the exact source commit. Xec retains those archives before checking three independent npm consumers: the minimal runtime, all public packages together and Lumen on its own. Rejected acceptance can retry the same producer without rebuilding or repacking. Changed source, build environment, driver or archive bytes cause refusal. The final release record appears only after acceptance and cleanup succeed.

`xec release-build`, `xec check-packages` and `xec reproduce` implement these checks. The runtime and Lumen each use an ordinary `npm install`. The complete SDK generates a fresh lockfile and installs it with `npm ci`. Each consumer verifies the installed archives and audits its dependencies. Lumen also runs SSR, MCP and browser checks against its installation.

In CI, `pnpm check:reproducibility --out "$out"` retains the matching runtime and SDK in a new directory. On the same runner, `pnpm check:packages --qualification "$out" --install-consumer "$consumer"` checks the retained archives against HEAD and the producer Node version. Choose an unused path for each directory. If the receipt or package bytes have changed, the check fails before installation. This runs in parallel with workspace type checks.

Finish verifies the accepted archive inventory, canonical producer/acceptance receipts and recorded source, recipe, policy and dependency lockfile. It publishes those exact bytes without repeating builds, consumer checks or runtime-tree hashing. The publisher may use a different Node version or environment from the recorded producer. Missing acceptance, failed cleanup or changed evidence prevents publication.

Add a short description of each user-visible change under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md). The release plan checks this section before a version bump. Xec moves the entries into a dated section with the package versions. Retries use that section from the exact release commit. Preparation writes `NOTES.md`. Publication links directly to the version heading and verifies the text returned by GitHub.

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
