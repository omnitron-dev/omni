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

The repository driver is the pinned published Xec CLI. Its native project commands own release/update arguments, generated help and validation; `pnpm exec xec release --help` and `pnpm exec xec update --help` describe the supported operations. Turbo supplies the build graph and cache.

Release preparation checks the declared and installed versions of Xec Core, SSH, CLI and Ops against the [build policy](.xec/release-policy.mjs) before changing package versions. The minimum supported 0.13 release is 0.13.2.

```sh
pnpm exec xec release <version> --dry-run --managed-registry
pnpm exec xec release <version> --ship --managed-registry
pnpm exec xec release <version> --published --managed-registry
```

`--ship` commits release versions and the changelog on a clean main branch. It pushes the exact source, requests the Linux preparation workflow, waits for source CI, accepts the archives, publishes to the private registry and creates the GitHub release. Repeat the same command after an interruption. Xec records a request ID before dispatch, verifies the workflow and reuses accepted archives. The workflow has a read-only account. For local builds run `--prepare` followed by `--finish` with the same version and registry options.

The managed option uses the controller's registry reader for checks and its publisher for submissions. Without it, configure the local npm client. The private destination is `https://registry.omnitron.dev/`. The [release policy](.xec/release-policy.mjs) selects the required sources for remote updates. By default the GitHub release carries the inventory digest. Every registry package must match its name, exact version, source commit and SHA-512. A missing record, draft, moved tag or disagreement stops the operation before staging. Registry-only verification checks the platform package. GitHub-only verification checks the tag and release inventory. Use [managed backend updates](apps/omnitron/HOST-UPGRADES.md) after runtime qualification.

For registered private applications, `xec release ID --ship --profile PROFILE.json --issuer INPUT.json --out RECEIPT.json --destination PATH` stages the reviewed build with Files and publishes its identity through the project's Git remote. See [stack profiles, resumption and migration recovery](apps/omnitron/HOST-UPGRADES.md#published-application-releases).

Preparation builds and packs once against the exact source commit. Xec retains those archives before checking three independent npm consumers: the minimal runtime, all public packages together and Lumen on its own. Rejected acceptance can retry the same producer without rebuilding or repacking. Changed source, build environment, driver or archive bytes cause refusal. The final release record appears only after acceptance and cleanup succeed.

`xec release-build`, `xec check-packages` and `xec reproduce` implement these checks. The runtime and Lumen each use an ordinary `npm install`. The complete SDK generates a fresh lockfile and installs it with `npm ci`. Each consumer verifies the installed archives and audits its dependencies. Lumen also runs SSR, MCP and browser checks against its installation.

In CI, `pnpm check:reproducibility --out "$out"` retains the matching runtime and SDK in a new directory. On the same runner, `pnpm check:packages --qualification "$out" --install-consumer "$consumer"` checks the retained archives against HEAD and the producer Node version. Choose an unused path for each directory. If the receipt or package bytes have changed, the check fails before installation. This runs in parallel with workspace type checks.

Finish verifies the accepted archive inventory, canonical producer/acceptance receipts and recorded source, recipe, policy and dependency lockfile. It publishes those exact bytes without repeating builds, consumer checks or runtime-tree hashing. The publisher may use a different Node version or environment from the recorded producer. Missing acceptance, failed cleanup or changed evidence prevents publication.

GitHub Release notes come from the matching section of the committed changelog. Preparation writes them to `NOTES.md`, and publication regenerates them from the same commit. A release with no authored entries still lists the package count and links to its source. [Changelog](CHANGELOG.md)

Runtime qualification is a separate operation:

```sh
pnpm exec xec release <version> --qualify --previous <full-commit> --push-source
```

It retains the required independent second build, CI and native transition/rollback checks on the configured Node versions. Managed fleet updates use that qualification; publishing npm packages does not grant activation authority. The complete runtime qualification is not a prerequisite for npm publication.

Source development and npm publication do not activate managed applications. Backend and resident-owner updates, application release selection and infrastructure reconciliation have separate reviewed operations. Use the [Omnitron lifecycle documentation](apps/omnitron/README.md) for those boundaries.

After a committed local batch, `pnpm exec xec update local-sync` prepares the
local runtime, Console and stack transition for review. Set `OMNITRON_DEV_CACHE`
to a private development volume. Xec reuses a sealed local release build for the
same commit, platform, architecture and Node producer before building again;
reuse verifies its bytes locally and does not require a CI connection.
Apply the returned plan with `--review <digest>` only after reviewing its scope
and recovery instructions. Use `--status` to inspect an interrupted operation.

## Documentation

[Project documentation](https://omnitron.dev) · [Repository workflow](AGENTS.md) · [Release workflow](.xec/commands/release.js) · [Qualification policy](.xec/release-policy.mjs)

## License

[MIT](LICENSE). Individual packages retain notices for bundled third-party assets.
