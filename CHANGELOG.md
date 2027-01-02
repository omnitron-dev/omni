# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.52] - 2027-01-02

### Added

- An administrator can request a complete Linux update from Nodes in Console. Xec binds the request to a verified release and an independent rehearsal, then checks the new owner, guardian, backend and installed service files twice before acceptance.
- Dedicated nodes enrolled through Console can receive their first full update without a placeholder application. Both runtimes must confirm the absence of workloads, containers and pending operations. The original receiver remains available for recovery.

### Changed

- Local updates share concurrent package manager discovery for identical SDK inputs. A failed lookup can be retried and every consumer keeps its own installation and dependency checks.

- Console reports progress during package transfer, extraction and verification. A completed installation keeps its status action in the same tab so operators can reopen the original result while the node connects.
- Linux node monitoring now checks the backend under the dedicated service account created by Console, even when the login account has no Omnitron executable on its PATH.
- Local Omnitron runtime updates can proceed while teams edit or commit application code. The controller verifies the approved registry SDK, installed dependencies and live source watches. When a stack has a replacement approval, `local-auto` rechecks it with `sdk status --runtime-review` without waiting for a clean application checkout.

## [0.4.51] - 2027-01-02

### Added

- Console can prepare a registered Debian or Ubuntu x86-64 host and install Omnitron from a verified Linux distribution. The controller checks the dedicated account, required packages, disk reserve and systemd registrations, verifies the two services and three running roles, and checks the managed update path before enabling startup on reboot. Reopening the dialog reads the original installation record.
- `xec publish-initial-runtime` can qualify and download an exact Linux build, resume an interrupted CI request, and publish the verified inventory and pinned Xec verifier for the local controller.
- Lumen can export `llms-full.txt` as an index of size-limited, per-language parts. The default remains a single file.
- Lumen supports a configurable browser title template and a per-page opt-out.

### Fixed

- Lumen omits the article status when no status was supplied and derives implicit titles from visible sections.
- Prism CountrySelect announces the country once, wraps long labels and keeps decorative flags out of the accessibility tree.

## [0.4.50] - 2027-01-02

### Added

- A trusted storage scheduler can bind recovery to a single successor session. With `retainCommit` enabled on a new journal, the scheduler can also look up a settled operation by its original key and approval after a later batch has started. Acknowledge the receipt only after committing the local result.
- A reviewed local working-tree start that preserves infrastructure can use `--wait-healthy` to wait for two healthy observations of the same application generations.

### Changed

- `local-auto` can verify an independently accepted SDK launch after a project revision changes. It rechecks the approval against the installed owner and exact plan before activation. Uncommitted changes and an unapproved restart still block the update.
- Native archive transfers retry stalled ranges within the overall deadline. The installer verifies the entire archive before accepting it.

### Fixed

- Prism keeps keyboard focus in the results when loading disables a table header or removes a bulk action. Expanding and sorting rows preserve focused controls and unsaved edits. Long duration labels and validation messages wrap at high zoom.
- Console keeps the focused control visible in narrow layouts during managed updates.
- SDK diagnostics identify the affected stack and distinguish a changed working copy from a mismatched rollback revision. Titan Database reports when a permanent error stops automatic connection retries.

## [0.4.49] - 2027-01-02

### Added

- Installed workers can inspect a private group of rootless Docker services through `RUNTIME_CONTEXT.observeInternalGroup`. The execution owner verifies the initial containers, commands, dedicated volumes and loopback listeners. The stack can require an optional service, limit port publication and select strict authenticated probes.
- Trusted storage planners can read available capacity after commitments and check a combined data, WAL and scratch peak before requesting admission. Stale or incomplete evidence leaves availability unknown.
- Prism's `AdminDataTable` exposes its scrollable region through `viewportRef`. Temporary drawers and `useOverlayFocusReturn` accept an ordered list of fallback refs when the original control disappears. Drawers use their title as an accessible name by default and support a localized `closeLabel`.
- Trusted storage schedulers can record a final refusal before approval, read the same decision after a lost reply and compare the observed topology with `storageTopology`. A refusal consumes one journal slot. Schedulers persist an `attemptId` before asking for a decline guard. The guard blocks competing work in the same job and owner handoff until the application records the outcome.
- Titan Database reports completed query counts, elapsed time, slow queries and their threshold separately from health probes. Consumers can detect unavailable measurements and counter resets without collecting SQL or parameter values.
- Fleet operators can revalidate a sealed deployment against the current preservation plan and observe the controller receipt after an interrupted response.

### Changed

- A local update pinned to a commit waits up to ten minutes for unfinished edits in registered projects, then rechecks the accepted installation. Previews report changed projects immediately. Dependency installation reports progress every 30 seconds.
- SDK verification reads the workspace inventory and effective module paths concurrently under one package manager check. It stops if workspace settings change during the read.
- Linux qualification fetches the native archive in one bounded transfer and can reuse a verified private copy. Activation prepares independent rollback inputs concurrently.
- After confirmation, receivers can retire superseded application archives and proven inactive installations. Later confirmed launches revisit deferred cleanup and reconcile lost replies. Linux runtime cleanup requires successive confirmed updates and keeps rollback and referenced releases.

### Fixed

- Deployment history keeps an uncertain command outcome visible after a transfer is interrupted. Release validation accepts complete Git SHA-256 project revisions alongside SHA-1 revisions.
- A change of service network mode requires an explicit variant for the chosen provider. The controller rejects remote service overrides that would be lost on the receiving node.
- If approval wins a race with a refusal, pass the saved release acknowledgement to `declineReady` on withdrawal and recovery. The journal checks the attempt, receipt and release time against the controller before withdrawing the job. A missing or mismatched acknowledgement leaves the job ready.
- Console restores keyboard focus to the run history when a completed run leaves the active filter while its details are open.
- Prism scales input line boxes, floating labels, buttons and chips with the root font size. Labels and values remain separate at 200% text size.
- Table selection counts and bulk action buttons wrap at narrow widths, including right-to-left layouts. Keyboard focus stays visible at 200% text size.
- Resetting a Prism upload field or rejecting a file clears the browser's stale selection. Keyboard navigation in a horizontally scrolled admin table brings partially hidden actions into view. Form alerts respect reduced motion when scrolling into view.
- Closing a tab after a delay preserves focus when the user has moved to another field or tab.
- Transfer eviction preserves pending preparation. A damaged archive no longer prevents cleanup of unrelated verified releases.

## [0.4.48] - 2027-01-02

### Added

- Trusted schedulers can retain the proof and review of an approved storage job and inspect the outstanding reservation by ID after a lost reply. The read checks both the journal and the live owner without submitting the operation again.
- A dedicated worker can use `@omnitron-dev/omnitron/storage-bootstrap` to attach a trusted storage executor to the exact application and root constructor created by Titan. The launcher checks the installed release, process, declaration and lease, cancels unused approvals, waits for attachment and closes the executor once. Applications with a release alias can pin the declaration separately with `definitionName`.
- Xec can report allocated Linux filesystem usage for a registered machine. Independent receivers can inspect the outcome of an interrupted passive installation. A separate review can close an unconfirmed preparation without repeating the delivery.

### Changed

- Runtime preparation checks deployment and return in one read-only command, retaining independent cold-start previews and migration checks in both directions. Verification shares the initial file inventory and checks it again after reading the release.
- Local builds can reuse verified pnpm installations across compatible checkouts. SDK inspections share a bounded pool of readers, and a receiver can reuse a verified archive already on the host. A single added named export can retain the sealed dependency graph after direct workspace links and nested pnpm validation are checked.
- Fleet checks capacity on the staging and installation volumes before transfer. Host updates verify the service definitions and retained applications needed for rollback.
- After local acceptance a background worker checks the current owner and the installations still needed for restart or recovery. Its progress appears in update status. Completed handoffs can release references to superseded versions while preserving their journals.
- Confirmed application deployments can retire unused archives in the controller’s private store. Linux receivers and direct transitions can discard verified duplicate uploads while preserving independent installations and rollback evidence.
- A repeated preparation checks the exact recorded application directories, including both halves of a managed handoff. It refuses conflicting evidence before staging another copy.
- The optional `strict-v1` JSON-RPC health probe bounds the entire process group on supported images and rejects duplicate envelope fields.

### Fixed

- A capacity refusal after a job is ready keeps its reservation until the owner verifies withdrawal. Partial or lower-bounded S3 list responses cannot prove an empty prefix.
- Prism keeps keyboard focus in the results during page loads, restores an available navigation button when the requested page arrives, and respects focus moved elsewhere. Refreshing dismisses a pending page-size menu and clears stale edits. Long error messages wrap at high text zoom. A keyboard user can navigate back when the last page becomes empty. Scrollable tabs draw their focus outline inside the viewport.
- Confirmation dialogs guard against repeated submissions and keep Escape available after an immediate failure. A delayed search cannot apply to a different field.
- A transient child in the Linux guardian group can settle during the read-only inspection after drain. A second check binds the unchanged group, owner and checkpoint before activation.

## [0.4.47] - 2027-01-01

### Added

- A trusted storage scheduler can withdraw an unclaimed job with `declineReady` and reconcile a proven commit after a fenced owner change with `recoverCommitted`. Both paths verify the original approval and reservation. A missing acknowledgement keeps the obligation open.
- Titan Storage exposes `scanPrefix` for a bounded, uncached S3 inventory and `deleteVersionOnce` for one reviewed version in a versioned bucket. An incomplete listing fails. An uncertain delete must be reconciled using the same key and version.
- On Linux hosts managed by a user service manager, Fleet can stage the backend and transfer the resident services under a single deployment review. A restart checks the installed application receipts, executable paths, infrastructure and release trees. After a lost response the operator checks the original request before taking another action.

### Changed

- Local preparation overlaps independent package copies and reads nearby files together while preserving the ordered content digest. A verified installation can serve a subsequent preflight without rebuilding the runtime.
- A change confined to the controller now leaves unrelated Turbo build keys intact. The runtime verifier resolves the controller from its own package.
- Application delivery shares archive verification across SDK readers and overlaps independent release checks. GitHub native builds can be downloaded in bounded ranges with verification of the workflow, artifact, archive and contained runtime.

### Fixed

- The controller checks outstanding storage obligations before handing over execution. Versioned jobs now confirm the stored version, withdrawal proof and storage topology before a worker can execute.
- Verified S3 requests check the destination, object key and method at dispatch. A change during confirmation leaves the write pending reconciliation.
- Copying an application runtime on Node 22 preserves the verified Node executable when the staging directory already exists.
- Prism restores the committed selection after a quick Escape and reopen in Select, TextField, form fields and pagination. Tables preserve focus by row identity during refresh and hide the size selector for fixed pages. ConfirmDialog suppresses duplicate submissions and dismissal during a pending confirmation.
- Console keeps earlier pipeline pages reachable on a failed request and reconciles uncertain rollout actions before accepting another command. Fleet reports the original selection revision when reconciling an independently completed transition.

## [0.4.46] - 2027-01-01

### Added

- Trusted schedulers can use `openStorageJournal` and `bindStorageJob` to persist bounded approvals, reserve shared capacity and reconcile an interrupted submission by its original business ID. The journal requires a private POSIX directory and a Node.js SQLite runtime with defensive mode. See the storage jobs guide for deployment requirements.
- Titan Storage supports `singleAttempt` for individual S3 PUTs, independent of read retries. `S3Adapter.createVerified` and `assertDestination` pin the bucket, endpoint, region and addressing mode for reads and writes.
- Prism `AdminDataTable` supports explicit refreshes of the same page. Callers can retain rows while interaction is disabled and must clear them when the query or access scope changes.

### Fixed

- The controller limits metrics ingestion under disk pressure and bounds concurrent archive writes while preserving live process health.
- Storage jobs verify the current owner before acknowledging a receipt. A PUT without a usable ETag needs reconciliation. Bulk deletion accounts for each requested key and rejects inconsistent acknowledgements.
- Tables suppress premature empty totals, keep backward navigation on empty later pages and block actions from portalled cells during refresh.
- SDK transitions verify full Git object IDs in both supported object formats. A first registry transition can retain a previous, committed Prism patch for rollback after exact verification of its lock, patch and installed files.

## [0.4.45] - 2026-12-31

### Added

- Netron React exposes `lastReadRevision` and `isReadConfirmed` to observers of a shared query. A disabled observer can subscribe without a query function. Local edits, hydration and late responses from another session cannot confirm a read.
- Omnitron reserves capacity for an identified batch across shared filesystems, per-mount limits and backing storage. The owner checks each submission against a fresh observation. A lost response requires reconciliation before another submission.
- The Console shows storage margins, the latest container probe independently of aggregate health and the last failed watch build after recovery.
- Prism adds image actions, wrapping chips, responsive tabs with focus transfer, modal autocomplete placement and optional math in Markdown.
- Netron supports per-request control over failover, bounded by the original deadline and cancellation signal. Titan can coordinate activation of a prepared generation and aggregate existing health results without repeating checks.
- Prism tables support labelled, collapsible row groups. The Console overview groups processes by their registered project, with issue counts, online totals and a separate section for unassigned processes. Switch to List to compare all applications by resource use.
- The Linux host client runs the selected CLI under the service account from an administrative login.
- Settings and Backups support direct tab links, browser history and permission changes.
- Prism exports `EmptyConfig` and `DashboardBlockLabels` from `@omnitron-dev/prism/blocks`.
- `omnitron backend select --check` lists applications that need a new delivery or a receipt inspection before a user service changes owners.
- Xec can qualify a direct Linux system update on Node 22.23.4 or 24.10.0 using two consecutive native build receipts for the same Node version.

### Changed

- Console navigation keeps the current workspace and filter when returning from an application. Page headings, mobile focus and missing routes follow the same conventions across sections.
- Settings loads sessions on demand. Metrics and Dashboard Builder share a history reader, and changing the time range no longer refetches inventory, log counts and storage status.
- Omnitron uses published Xec 0.13.11 and Kysera 0.10.8. The independently verified Linux file operator retains its own version pin.
- Project starters use the same Xec and Kysera versions as the workspace.
- Fleet reuses verified deliveries, records the staging request at dispatch under the controller lock and resumes reviewed service changes from the saved plan. CI prepares the receiver inventory once. Xec and Fleet check the same recipient review.
- A verified owner can reuse a sealed application installation without repeating SSH checks. After a keep stop and owner replacement, an explicit preserve review can restart the selected release.
- Omnitron samples application processes once per polling cycle. Overlapping polls no longer launch duplicate samplers. The metrics registry reports the exact values committed by replication.
- Titan reads a sliding window and its retry deadline in one Redis operation. Reading status neither consumes an attempt nor extends the key lifetime. Custom storage providers can implement `peekSlidingWindow`.
- Bun now uses the workspace definitions, dependency overrides and lockfile for the full repository. Release preparation continues to use the pinned pnpm version.

### Fixed

- Gateway renewal checks both the page and the API under the renewed lease. A successful page cannot hide a failed API or an HTML fallback.
- Titan Redis preserves explicit reconnect settings and omits absent driver options for consumers using strict optional property types.
- A stopped registry SDK replacement verifies an independent rollback snapshot and the previous launch record before replacing the consumer. Existing receipts keep their original identity checks.
- Project status only polls the selected scope. Returning to the application list restores the original row, filters and collapsed project sections.
- Project registration reviews explain which files and resources remain, and why removal is blocked. Command hints stay within narrow screens.
- Remote status reports bounded failure categories for mesh and direct connections. Direct health requests can now wait for the aggregate application checks.
- Supervised updates support systemd 249 and pass command arguments literally. If the execution owner is temporarily busy, the updater rechecks its status before stopping services. A changed owner or active operation still blocks the update.
- A checkout stack can finish stopping after its routes have been withdrawn. Omnitron checks the serving gateway, the old listener and domain ownership before cleanup. Automatic startup refuses a conflicting route.
- Fleet rejects reused preparations and mismatched replacement operators. Recovery preserves the original refusal and reports the rollback stage when an observation fails.
- New macOS SDK checkpoints use the APFS volume UUID and inode to recognize a remounted volume. Existing receipts without a UUID still require the original device identity.
- Netron cancels stale health probes and closes a transport once when shutdown and reconnect overlap. Redis connection options retain explicit retry settings.
- Prism responsive views hydrate from the same initial state as their server-rendered HTML before applying the browser's viewport and media queries.
- Xec can finish a previously prepared release after `main` advances. Publication and source CI remain bound to the exact version commit.

## [0.4.44] - 2026-12-30

### Added

- Prism supports named Material UI locales through `PrismProvider.muiLocale` and `createPrismThemeWithLocale`. The `@omnitron-dev/prism/components/field/upload` entry provides file upload fields without date pickers.
- Prism `SettingsDrawer.labels` supports localized theme mode names, accessible group names and panel controls.

- `xec update deploy POLICY` stages a qualified Linux system and verifies both launch paths before an interruption. Its independent operator can restore the previous three roles after a confirmed failed start. Project activation requires a qualified owner adapter and a compatible recovery release.
- `xec update reattest` confirms a single local project's new preserve launch on its accepted registry SDK without changing the other stacks.
- `omnitron infra migrate --release` checks the retained PostgreSQL binding and a separate ledger for each migration program. The review identifies both sides of a proposed read-only gateway mount change. Migration approval grants no permission to switch the mount.
- Netron HTTP handlers expose cancellation and deadline information. Nested Node HTTP calls can reuse the remaining budget.
- Prism adds separate appearance and mode icons, selective server-side icon rendering and label placement around map controls. Lumen search can identify the language of an available chapter when a translation is missing.
- Browser leader election exposes heartbeat state and an explicit single-tab mode for browsers without coordination APIs.

### Changed

- Netron delivers a decoded binary packet directly to a single remote peer. Both frame size limits still apply. Additional listeners continue to receive the original events in order.
- Building from source requires pnpm 12.31.0. Console now uses React Flow 13 and tolerates missing network samples during startup.
- Calling Common's `delay` without a value now reflects the possible `undefined` result in TypeScript. Pass a value to get a promise of that type.
- Netron buffers up to 1,000 events per connection while subscriptions are pending. It delivers them in order after acceptance and discards them on refusal or disconnect. Clients must subscribe again on a new connection.
- Prism HTTP retries GET, HEAD and OPTIONS by default when retries are enabled. To retry writes, supply a `retryCondition` only when replay is safe. An unreadable success response now rejects with the HTTP status. Response interceptor failures never replay the operation.
- Notification workers stop accepting work before draining. A stop that exceeds ten seconds now rejects and the worker refuses a new start until the previous operations settle.

- The standalone Titan Metrics RPC service requires authentication for storage diagnostics. Operators, service accounts and administrators can flush samples. Only administrators can run cleanup or evict an application. Anonymous scraping remains available.
- Standalone Netron ACL checks accept `authDefaultDeny`. Set this on Netron itself when using both ACLs and decorated methods. The default remains unchanged.
- Titan reads service fields marked with `@Public()` without constructing the service during import. Use the decorator for public fields so discovery can enumerate them.
- Local development builds can reuse verified frozen dependencies across commits. Each build still uses a clean source checkout and freshly stamped runtime.
- Migration review reports active resource conflicts before application shutdown. Admission checks them again immediately before execution.
- Prism restores focus after a mobile date or time dialog closes and keeps the background hidden during repeated visits.
- Titan Metrics defaults to 10,000 active series per registry. Child process snapshots aggregate by application. Dashboards filtering child metrics by PID should use the application and source labels.
- Storage exposes separate queued read counts and supports cancellation during GET and HEAD. Invalid S3 pagination tokens stop the listing.
- Netron shares HTTP timeouts across sequential batch members and tracks timed-out handlers through shutdown. Verify the outcome before retrying a write.

### Fixed

- Netron Browser `WebSocketPeer` now sends property, method and discovery requests in Titan's positional wire format. Invalidating a service pattern or losing the connection discards cached discovery results so the next lookup fetches the current definition.
- Netron applies `streamTimeout` to a missing frame even when later packets arrive. Live streams can still idle indefinitely when all packets have arrived in order.
- The development launcher removes temporary compiled entry points it owns when a child exits. The watcher ignores these transient files.
- SDK reattestation reports the condition that prevented acceptance, including an expired observation or a mismatched runtime build.
- The packed knowledge base resolves source map paths when pnpm hoists a bundled dependency. Xec still rejects missing sources.
- Deno tests run against the current EventEmitter and Titan APIs with frozen dependencies. The Titan runtime lock no longer changes when the workspace version changes.
- Xec verification and release builds check the actual Turbo tasks and their input hashes against the planned workspace build. A partial run fails even if the runner exits successfully.
- Netron React uses the native subscription tasks on the first connection and after reconnect. Unsubscribing cancels buffered hook updates.
- A failed success observer no longer replays a completed retry callback. Event waits remove their listeners on timeout.
- Prism HTTP keeps cancellation active while consuming a body and during retry delays. Simple accordion panels retain deep links and accessible names through hydration.
- Application startup rolls back after a failed post-start hook. The health worker leaves signal handling to its supervisor and discards late results. Discovery releases connections it owns.

- Netron binds token validation to individual sessions even when two devices share a principal. After revoking a session at its source, invalidate the local cache on every serving instance or disable caching for revocable sessions.
- Nexus separates providers and in-flight requests by registration and scope, preserves cache invalidation during construction and handles cyclic disposal without releasing unrelated callers early.
- Discovery serializes heartbeat writes and ignores late replies after shutdown or registration changes. Scheduler and Events release retired cron registrations while keeping paused jobs resumable.
- Published JavaScript source maps include the original source text. Declarations and the Prism map worker no longer reference missing files. Xec checks source maps in the packed archives before release, including when resuming publication.
- Netron preserves `Retry-After` on structured 429 and 503 refusals before RPC dispatch, rejects mixed responses and waits for missing stream segments before reporting completion.
- Resetting a token bucket clears only the requested subject in Redis and in memory.
- SDK review can wait for temporary probe failures while verifying the same owner, processes and watches. Gateway checkout review identifies physical mode differences even when Git reports a clean tree.
- Prism rejects clicks and marker drops outside the globe. Lumen validates chapter anchors and keeps keyboard selections visible in search.

## [0.4.43] - 2026-12-28

### Added

- Omnitron can verify a retained development gateway and both backend artifacts during handoff. A reviewed local restart can attest an unchanged registry SDK against the current project revision and the new application generations.
- Container health reports include the last completed native probe for the current run. New JSON-RPC checks can budget their own transfer, verify the response envelope and use a read-only directory with an atomically refreshed probe account.
- Projects can commit individual package script deadlines in `omnitron.release.gateTimeoutMinutes`. Release outcomes record the effective limit.
- Netron React supports sensitive reads scoped to a visit, with revocation and a shared refresh after page restoration. Lumen corpus tools can register on an application MCP server with their own input limits.
- Prism provides icon focus indicators, shared-range comparisons, decorative map labels, typed chart intervals and a fixed left-to-right provider at `@omnitron-dev/prism/core/ltr`.

### Changed

- SDK retention copies independent entries concurrently, reports completed files and bytes, and verifies the resulting trees before switching. Registry inspection streams hashes in bounded workers.
- Titan Cache reduces tag bookkeeping and batches in-memory writes. Netron sends small JSON responses directly. Lumen stops obsolete indexing and reuses anchor counters when rendering document fragments.
- Prism loads date pickers on demand, preserves virtual list measurements and avoids parsing superseded reviews. Docusaurus callouts retain nested titles, literals and source coordinates.

### Fixed

- Titan Cache prevents late fills, decorator results and buffered writes from reviving invalidated values. Queued entries keep their original expiry. LFU eviction and weak entries now respect their own lifetimes.
- Titan Health shares outstanding database and Redis checks after a timeout. Process health results belong to the current generation. The scheduler bounds outstanding work, retires queued fires and lets handlers stop retries before irreversible effects.
- Titan Database separates commit outcomes from hook failures and blocks unsafe transaction replay across independent effects. Titan releases resolved deadline timers and discards retired dependencies.
- Netron binds connection deadlines, cancellation and replies to the originating request and socket. Ambiguous writes and failures after response handling no longer trigger automatic replay.
- Prism discards obsolete file selections and search results, releases upload previews, preserves input on rejected edits and keeps unavailable editor controls out of keyboard navigation.

## [0.4.42] - 2026-12-28

### Added

- Netron React and Prism can share concurrent reads within an explicit access scope. The client limits queued work, stops abandoned reads and reports aggregate activity. Titan exposes admission counters and respects retry windows for shared RPC traffic.
- The Omnitron CLI and Console can review and reset metrics or operational logs separately. The reviewed operation writes an audit receipt in the same transaction.
- Operators can review a retained development gateway after a cold boot, including the checked-out configuration change and the current container generation.

### Fixed

- Lumen keeps the initial client dependencies together when handing off server-rendered styles. Shared components see the existing styles before their caches start, while interactive examples still load on demand.
- The Console registers inventory permissions before the first read, suspends background polling for hidden views and uses the current error formatter.
- Netron isolates refreshes and retries across browser sessions and stops reconnecting when access is refused. CommonJS consumers of Netron React can load the same protocol exports as ES modules.
- Prism cards fit narrow columns, date filters honor the selected locale, and declaration files preserve the required types without importing bundled CSS. Lumen UI keeps focus on the preview when its replacement is hidden from assistive technology.

## [0.4.41] - 2026-12-27

### Added

- Operators can rehearse an additive PostgreSQL migration with an incumbent, a candidate and a compatible return release. Xec verifies the three releases, the independent data owner and the results of a full and an interrupted rehearsal before accepting a deployment review.
- A PostgreSQL data owner can coordinate writer access across multiple databases, verify monthly partitions and keep durable records of migration and launch decisions. If a candidate fails readiness checks, the reviewed return path preserves committed writes. An uncertain outcome holds the operation for reconciliation.
- Titan Database migration hooks can build online indexes between committed migrations and verify them on the same locked connection. Both parameterized SQL and Kysely are available during the callback.
- Xec can prepare a reviewed return release from the candidate's SDK and verify migration programs in older registry archives against their source and issuance records.

### Requirements

- The new migration workflow requires separate application and migration logins, external control over all writers, a verified restore point and a successful isolated rehearsal with retry evidence. Existing deployments keep their current migration policy until explicitly enrolled.

## [0.4.40] - 2026-12-27

### Added

- Console groups controller and project tasks in the sidebar and command palette. The Backups page shows coverage and searchable archive records with their source and date.
- Operators can review a local gateway Lua change against the original checkout and the live mounted files. The reload checks the running gateway and verifies the replacement workers while preserving the container.
- A refused direct gateway upload can be reviewed for a single retry of the static files. Both the controller and the receiving CLI must support this review. It verifies the original request, the two installed trees for each application and the serving selector before reusing the installations.

### Fixed

- The gateway receiver writes incoming archives as the service account with private permissions and checks the file identity before publication.
- Backend recovery verifies the previous process, supervisor state and health observations before resuming an interrupted handoff. Titan shares the requested shutdown deadline across graceful stop phases.
- Console checks the selected project, stack and process before application actions. Editing an SSH destination clears the previous credentials.
- Prism releases the navigation drawer's focus trap and scroll lock when a wider screen replaces it with the desktop rail.
- Lumen keeps focused links visible when document tabs activate and avoids moving a pressed link before its click.
- Prism names the expanded knowledge graph dialog from its title and returns keyboard focus to the opener when it closes.
- `xec check-ui-versions` finishes writing the full inventory to a pipe before reporting an incomplete check.

## [0.4.39] - 2026-12-26

### Added

- Prism exposes `createUpdateMonitor`, `useUpdateMonitor` and `UpdateNotice` from `@omnitron-dev/prism/components/alert`. Console uses the same monitor to announce updates while protecting in-progress work.
- Lumen layouts can look up the public URL of a local binary emitted by the client build with `clientAssetUrl`. A font preload can now use the same fingerprinted URL as the stylesheet, including on a subpath.
- Automatic stack updates can review a published branch ahead of the running checkout with an explicit `builder.publishedSource` policy. The review binds the local and published revisions independently.

### Changed

- Lumen evaluates compiled server modules in memory during preview and production builds. Identical server and client styles in the same asset directory share a request without reordering the cascade.
- Console separates live readings, readiness and metrics by application generation. Log history follows the local handle and can span launches. A failed route load leaves retained editors and terminals mounted.
- Titan Events transaction batches are single-use. Commit awaits each acknowledgement in order and stops at the first failure. Previously acknowledged effects can persist. Use a transactional outbox and idempotent consumers for durable retries.

### Fixed

- Prism uses the selected palette for the document canvas before external styles load. The documentation sidebar restores the current row before activation and respects keyboard focus, anchors and manual scrolling. Custom indexes can opt in with `useDocSidebarPrepaint`.
- Console clears protected snapshots on access denial and ignores late replies from previous views.
- Closing a code copy tooltip with Escape keeps it closed when the icon changes under a stationary pointer.
- Release checks require the Console browser job to finish successfully. Installing dependencies no longer consumes the browser test time limit.
- Infrastructure checks can validate an entire historical mount receipt from one current Docker observation while retaining the original proof for rollback. Changed mounted configuration still prevents an unverified handoff.
- Native delivery accounts for both local archive passes when budgeting extraction time.

## [0.4.38] - 2026-12-26

### Added

- Titan Events supports `emitAcknowledged` for immediate local consumers and metadata-only event history. Producers can wait for delivery before committing an outbox acknowledgement.

- On compatible hosts, `xec update stack-auto` can stage one existing OpenResty Lua module with `--stage-gateway-lua --stage-direct-gateway --until prepare`. The review binds the running gateway, workers, source and destination trees and the return release. Read the host upgrade guide before using this opt-in change.
- The release command can repair a missing GitHub Release from a verified workspace with `--github-only --workspace <directory>`. It checks the tagged source, notes and registry archives before writing to GitHub.

### Changed

- Release automation uses Xec's shared registry and GitHub release checks. Package downloads during CI use anonymous access. Publication still requires the designated publisher.
- Local runtime preparation seals the package once and gives offline verification a separate deadline.
- Align database clients with Kysera 0.10.7 and Kysely 0.29.10. MySQL starters validate the connection URL and pass TLS options to mysql2.

### Fixed

- Lumen moves the Prism color initializer into the document head so a blocking stylesheet cannot expose an empty navigation shell on page changes.
- Titan Database resolves repositories against their own transaction and preserves schema and plugin views. Native PostgreSQL callbacks can borrow an independent client with explicit lock release and failure cleanup.
- Keep connection policies active across reconnects, release replaced plugins and reject conflicting audit journal names. SQL migrations accept a typed transaction without assuming a post-migration schema.
- A retained deployment checks fresh HTTP samples before acting on a failed launch. Repeated reads of a cached health report cannot establish successive failures.
- Offline bundle reuse rebuilds pnpm links from verified package content so stale installations cannot enter the new bundle.

## [0.4.37] - 2026-12-26

### Added

- `xec update stack-auto <policy> --until prepare --stage-direct-gateway` can stage static assets while the current site stays online. The switch and its return verify both sets of files and the gateway selection.
- Prism and Lumen UI expose `DocLayout mainRef` so embedded readers can track headings within their own scrolling element.
- `xec verify` checks workspace versions and archive contracts offline. `--ci` adds the build and type checks. `--dry-run` prints the ordered plan.

### Changed

- `xec update stack` and `stack-auto` now default to `preserve`. Applications restart while verified infrastructure stays running. A full stack stop requires an explicit `--transition reconcile` review.
- Remote activation can reuse prepared applications after checking the installed files against the reviewed release, runtime and launch settings.
- `xec registry-bundle --managed-registry` gives the selected controller client up to 240 seconds to obtain the reader account.

### Fixed

- Automatic rollback after a confirmed launch requires three distinct failures of the same readiness probe in one process generation. Xec rechecks the cause before dispatch.
- After a confirmed installation failure before launch, Xec can return to the previous release using the recorded stop and matching infrastructure.
- Standby HTTP probes follow the application's assigned loopback port.
- Stack diagnosis checks pinned Docker image IDs directly when the local image listing omits them.

## [0.4.36] - 2026-12-25

### Added

- Lumen can bundle a site-wide client stylesheet with the existing static stylesheet and omit redundant code line wrappers. Both options are opt-in.
- The SDK CLI can prepare a verified registry rollback snapshot while the application is running and revalidate it before a reviewed transition.

### Changed

- Lumen prioritizes critical server-rendered styles ahead of module hints, reduces repeated work during parsing and indexing, and reuses output directories during publication.

## [0.4.35] - 2026-12-25

### Added

- The Omnitron SDK CLI can review registry SDK replacements against the published package archives and verify the previous installation before restoring its dependencies.

### Changed

- Lumen builds highlighted code directly as syntax tree nodes and shares the code block foreground and background colors across static pages.
- Lumen generates Pagefind files without constructing a second full search index in memory.
- Lumen UI avoids rendering unchanged islands again when neighboring islands start. Prism keeps scroll tracking subscriptions for headings that remain in the document.

### Fixed

- Island activation now ignores stale visibility callbacks and handles elements reattached before the next DOM mutation notification.
- Highlighting preserves inline styles when a custom style writer declines a token.

## [0.4.34] - 2026-12-25

### Added

- `omnitron sdk vendored --previous CHECKOUT` reviews a switch between two committed SDK distributions. With `--start-stopped`, the CLI restores the previous dependencies and stopped state after a confirmed application readiness failure. It preserves infrastructure and leaves uncertain start or stop results for reconciliation.
- Titan Redis exports `scanRedisKeys`, `escapeRedisGlob` and `assertRedisPipelineResults` for cursor scans, literal key patterns and per-command error handling.
- Operators can review and verify a separate forward boot after replacing an idle system service pair.

### Changed

- Netron shares overlapping anonymous discovery requests on the same live peer. Titan Database shares in-flight pool checks. Omnitron narrows replication reads and skips duplicate Xec output snapshots.
- Static documentation pages share syntax highlighting styles and provide more compact keyboard navigation.

### Fixed

- Netron React keeps mutation state separate for each call and avoids replaying writes after observer errors. Prism isolates retries and prevents duplicate pages during concurrent requests.
- Titan Notifications bounds Redis scans and checks writes before removing dead-letter entries. Titan Database counts rows on tables without an `id` column.
- System service upgrades verify the reviewed compiler and application processes during recovery. Readiness checks distinguish a fresh failed probe from a cached result.

## [0.4.33] - 2026-12-24

### Added

- The Omnitron recovery SDK can review esbuild inputs for migration programs and changed handlers, then stage reviewed inputs for isolated QA without constructing a pipeline by hand. Staging grants no deployment authority.
- `xec update qualify` can prepare the next Linux release while a previous backend handoff is serving. It checks both retained receipts, the completed Fleet handoff and live role identities before and after qualification.

### Changed

- Project release builds in the CLI, Console and release service default to no optional tests. Choose `--tests affected` or `--tests all` to run them. Required checks, deployment health and recovery rules still apply.
- The managed Xec toolchain now uses 0.13.4. Titan Notifications no longer declares an unused optional Twilio dependency.
- `xec check-ui-versions` checks the full Omnitron release set, verifies exact patch references in the lockfile and reports direct peer conflicts for candidate updates.

### Fixed

- Lumen search recognizes leading abbreviations in titles and first headings such as `DNS（名前解決）` and `DNS — Domain Name System`. Exact titles still rank first.

## [0.4.32] - 2026-12-23

### Added

- Lumen adds localized icon buttons for copying code from Markdown, home page examples, tabs, React blocks and diagram sources. Clipboard feedback is accessible by keyboard and screen reader. The original source remains selectable without JavaScript.
- Lumen UI provides `ArticleFeed`, `ArticleCover` and `orderArticles`. Static cards show the newest articles first, preserve heading anchors, reserve image space and format publication dates in UTC. Eight languages include localized labels.
- The Lumen `documentIndex` callback can include the same ordered list of visible articles in Markdown mirrors and `llms-full.txt`. It resolves the published routes and respects audience restrictions.
- Managed processes can set `rateLimit` in `defineSystem`. HTTP requests, batch entries and WebSocket traffic share a budget in each worker. The process manager retains a separate health channel.
- Netron React's multi-backend client exposes `removeQueries()` and `clear()`. Mounted views reset their results and stay subscribed to later writes.
- The Omnitron recovery SDK checks imported release histories in nested workspaces. Isolated QA can retain the ten protocol 3 observation pairs and review a separately approved change to application handlers. The builder records static migration imports for supported package-local ESM programs. A successful rehearsal grants no deployment authority.
- Offline archive inspection can inventory a web subtree and compare native outputs across independently verified producer commits. It keeps mount and serving checks separate.
- The repository's Xec commands `prepare-xec-archives` and `verify-xec-archives` collect original registry archives and verify the reachable Xec dependency graph against workspace locks offline.
- `xec check-ui-versions` inventories the Lumen, Prism and Xec dependency versions offline or compares them with stable releases in the managed registry.

### Changed

- Lumen and Prism use the same Playwright, DOM testing tools and Node declarations. Both Lumen CLIs use Commander 15.1.0. Markdown processing uses updated directive and HTML conversion packages. Prism tests run with the same version of React Router as React Router DOM.
- Lumen reuses one Markdown rendering per visible document for both static exports. Search recognizes uppercase abbreviations in parentheses in titles and first-level headings, including full-width forms. Literal matches remain first.
- Prism tab panels accept an explicit tab order. By default the selected panel is keyboard accessible, including when it contains only text. Inactive panels keep stable accessibility targets while their content can still unmount.
- Prism document sidebars and active Lumen navigation links preserve the current page on repeat selection. Static headers can opt in with `staticPageLinkProps`. Explicit fragment and query destinations, modified clicks and different pages continue to navigate normally.
- The native QA verifier identity includes transcript verification and canonical serialization. Use matching controller and qualification worker builds.

### Fixed

- Lumen reserves space for the copy icon during server rendering so that loading JavaScript after a reader scrolls keeps the same lines in view. Code labels and icons follow the page theme.
- Prism writes the MapLibre worker next to its browser chunks when a build selects a custom output directory.
- Netron React honors invalidation on remount, including queries with infinite freshness and cached paginated results. Superseded responses and errors no longer overwrite newer cache writes.
- Titan and the process manager coordinate shutdown so that a managed worker handles signals once and reports a failing exit on fatal errors.
- Full-stop deployments can recover from a confirmed refusal before launch. Recovery rechecks the pinned return release before restoring it. Linux service tests cover automatic owner and guardian recovery with a fixed backend.
- Updated the locked dependency graph to domutils 4.1.1 and es-toolkit 1.53.2.

## [0.4.31] - 2026-12-22

### Added

- Wide Mermaid diagrams in Lumen now have a **Fit diagram** control and a **Readable size** control. Accessible labels, source controls and loading and error messages follow the page language in eight locales.
- Fleet can prepare a passive Linux receiver and deliver an independently qualified operator with a reviewed host plan. Recovery checks verify both the selected and return releases, including replay of a write whose response was lost.
- The CLI, Console and daemon health check report PostgreSQL metric sweeps that remain incomplete for an entire cleanup interval.

### Changed

- Release builds can reuse verified registry inputs offline. A return build refused for insufficient space can be retried after verification that the previous build never started.
- PostgreSQL metrics cleanup resumes when the writer clears its queue. Fast, full pages can run more frequently while slow commits and vacuum activity still give writes priority. Log and receipt cleanup also yield during index maintenance.

### Fixed

- Prism and Lumen center small diagrams at their natural size and preserve readable labels on large diagrams. Keyboard users can reach both edges. Lumen remeasures labels when their fonts load.
- Lumen search recognizes word boundaries next to supplementary Unicode letters on Node 26.
- Docker inventory checks cancel outstanding operations when their health deadline expires.
- Updated mysql2 to 3.25.0 and aligned the generated MySQL starter with that version.

## [0.4.30] - 2026-12-20

### Added

- On macOS, `local-sync --reserve-console` can prepare one stopped Console while applications continue to run. Review a fresh plan that binds the reserved container before applying it.
- Foreground release builds can use a verified registry bundle on an isolated build host. Xec checks the locked inputs before transferring the dependencies.
- Host update reviews can compare both retained stack previews after a completed backend upgrade. A successful review does not authorize a service interruption.

### Changed

- Lumen preloads static client dependencies and starts Pagefind initialization alongside the first committed input. Search metadata uses a cache key tied to the index.
- Search promotes verified whole-word phrases and improves Japanese and Chinese results in crowded result sets. Both search modes keep the configured limit on fragment reads.
- Titan limits PostgreSQL retention work during index vacuuming. Replication acknowledges confirmed progress when a batch completes only in part.

### Fixed

- Pagefind retries interrupted downloads once, including failures after HTTP headers arrive. An unsuccessful initialization can recover on the next search. Rebuild and deploy the complete search directory to update both clients.
- The release pipeline uses the verified CLI of the serving installation on managed build hosts.
- Fleet verifies early backend recovery against the original dispatch. Local updates wait for the reviewed ownership checkpoint without repeating a restart request.
- Lumen keeps external SSR styles active as Emotion moves them. The client reuses loaded rules before hydrating a page, including on hosts that disable CSS caching.
- Lumen identifies home pages as websites in Open Graph cards, respects explicit page types and emits a single type declaration.
- Equal asset inventories produce byte-identical JSON manifests regardless of render completion order.

## [0.4.29] - 2026-12-20

### Added

- Prism exposes `useDocSidebarScroll` for static navigation, accessible names for menus and a visible fallback for drawer focus. Lumen islands support explicit keys for focus and scroll position.
- Verified applications can register rollback compatibility facts at startup. The execution owner checks every process against the live application generation. Missing evidence from older processes prevents automatic handoff.
- An administrator can review a refused installation and authorize a single new attempt against the same completed Files transfer. The retry preserves the original receipt and does not activate the release.

### Changed

- Japanese search uses a small, verified rule table derived from the indexed text when the browser and Pagefind split words differently. Rebuild and deploy the complete search directory to use it.
- Lumen ranks CJK and mixed-language phrases by consecutive Pagefind positions before fetching fragments. It checks the original text for contiguous matches and preserves the result limit, exact title priority and strict quoted search.
- Local runtime verification now uses the workspace operation deadline and supports cancellation during verification.

### Fixed

- Search and drawers restore focus without moving the page. Lumen lets an active press finish on the server-rendered control before replacing it. ScrollSpy ignores unrelated dialog and nested scrolling events.
- Lumen retries transient failures of individual and grouped Pagefind fragments once. Both browser modes preserve successful fragment reads and report persistent failures in the search dialog. Rebuild the site to update both generated clients.
- Passive installation checks the regular and request-only entry points against their respective verified archive contents.
- Gateway publication validates the bound routing configuration and reserves time for draining connections and restoring the previous route.

## [0.4.28] - 2026-12-20

### Fixed

- Lumen retries a transient Pagefind index or filter failure once in both browser modes. An unavailable shard now produces a localized error. Retrying the search can recover in the same dialog. Rebuild the site to update both generated clients.
- When an exact CJK phrase yields no hits, Lumen checks a bounded set of candidate fragments for the contiguous phrase. This recovers matches when the browser and index disagree on word boundaries.
- Managed gateway enrollment checks the serving owner, listener installations and fresh rollback evidence. Missing evidence blocks the transition.

## [0.4.27] - 2026-12-19

### Added

- Lumen search supports eight languages, localized status and error messages, exact title and heading matches, and language-specific Pagefind filters. The dialog waits for IME composition and reuses recent local results.
- Static builds can share fingerprinted Emotion styles and compiled Prism themes across pages. React layout metadata and resource hints are emitted in the document head.
- Omnitron can stage reviewed application releases and preserve verified infrastructure. Installed standby transfers check listener readiness, process ownership and the previous generation before assigning background work.

### Improved

- Lumen indexes document routes and aliases, limits concurrent durable writes and reuses verified identical output.
- Search keeps its result list inert during loading, clears stale links and filters weak partial matches for long words.
- Managed workspace installs verify the committed SDK, package hooks and frozen dependency graph. Release preparation resumes from checked source and capacity receipts.
- Replication prioritizes critical alerts and adapts PostgreSQL writes to each sender. Retention resumes from the previous batch and log rotation reopens the active file.
- Archive preparation can overlap compilation and verification. Files can reuse verified chunks at the destination.

## [0.4.26] - 2026-12-17

### Fixed

- SQLite metrics retention yields to incoming writes between small batches. It uses the timestamp index to remove expired samples, reduces batch size on slow disks and reports cleanup progress. Pending replication entries retain their own delivery state.
- Replication now rechecks acknowledgements between cleanup batches. If the buffer still exceeds its limit after delivered history is reclaimed, it evicts only the oldest pending entries needed to cover the remaining bytes.

## [0.4.25] - 2026-12-17

### Fixed

- Cold update previews now check the configuration directories delivered to a Linux node and the gateway's static mount. Unchanged services can be retained. Changes to their files, permissions or ownership still prevent automatic approval.
- The workspace uses semver 7.8.6 and Vite 8.3.8. Lumen keeps platform-specific build dependencies in the consuming project's installation.
- Registry setup follows the npm launcher installed with Node, including Homebrew installations. The new `xec workspace-install --managed-registry` command removes the controller reader configuration before dependency builds.

## [0.4.24] - 2026-12-15

### Fixed

- Host update reviews now track the selected release when an application reuses a previous build. A different selection invalidates the review even if the process and artifact stay the same.
- Release preparation stops before a version bump when the changelog has no authored entries. GitHub releases link to the exact version heading, and the publisher verifies the published text alongside the package inventory.

## [0.4.23] - 2026-12-15

### Added

- Run `pnpm exec xec update local-auto --status` to compare the installed CLI, backend, execution owner, guardian and served Console with the last accepted development update. The command also checks the running applications. It works with uncommitted source changes and does not build or restart anything.

### Fixed

- Xec update commands now use the installed controller CLI even when the package manager puts a workspace executable first on `PATH`.
- Pipeline history queries use PostgreSQL syntax when the database adapter and the caller load separate copies of Kysely. This fixes failures while reading deployment history across runtime versions.
- Linux upgrade rehearsals can replay a historical receiver build made by a later, verified workflow revision. The check still binds the archive to its source commit, workflow run and attempt.

## [0.4.22] - 2026-12-15

### Added

- Preview a release with `omnitron release build <project> --for <stack> --preview-tests --tests affected`. The CLI and Console show selected and omitted suites. Projects can also allow `--tests none` while retaining their required checks.
- Deployments can capture build inputs on the issuer, review the exact recipient and follow the same Pipeline run across reconnects. The CLI can follow that run and its output.
- `xec update local-auto` can repeat a reviewed local development update when the stacks, watchers and infrastructure still match. `xec host-update` reviews a staged Linux runtime and its rollback candidate before a maintenance window.
- Fleet can publish immutable assets on a managed Linux host and recheck the identities of preserved Docker containers without restarting the applications.

### Changed

- Release admission checks the original producer's required gates. The publisher reconciles interrupted uploads and checks the complete package inventory against the registry and GitHub.
- Expired PostgreSQL metrics are removed in short, resumable batches. Local builds check available space and clean up their own temporary workspaces.

### Fixed

- Deployment health samples now belong to the running application generation. Reconnecting to a build preserves the original run and its recorded manifest digest.
- Local updates wait for Docker to confirm the prepared Console before stopping the serving processes. An interrupted allocation can be reconciled by its original identity.

## [0.4.21] - 2026-12-13

### Fixed

- `omnitron fleet rollout reconcile --superseded-by` can close an unresolved handoff after a later installation replaced all three roles. Fleet checks the replacement twice, records the old rollout as failed and leaves the running services untouched.

## [0.4.20] - 2026-12-13

### Added

- `omnitron status` and `omnitron remote status` show the requesting CLI, the versions and commits reported by each role, and child process names, PIDs and states under each application.
- `xec release --ship` can deliver a reviewed application build through Files, prepare the receiver and publish a Git tag before activation. `xec update plan-recovery` prepares a migration rehearsal from retained build receipts.
- `xec update qualify` rehearses a Linux upgrade and rollback against the running node's published baseline before any live role changes.

### Changed

- SDK packages use `registry.omnitron.dev`. Before preparing a remote update, Xec checks that the private registry and GitHub agree on the source commit and package checksums.
- Services can set `startupTimeout` in milliseconds and `docker.stopTimeoutSeconds` for graceful shutdown. The Redis preset allows up to 30 minutes to load persisted data.
- Prism shares responsive layout and controls across pages. Documentation navigation separates links from controls that expand a section.

### Fixed

- The execution owner delegates durable log writes to a worker so SQLite contention no longer blocks its event loop. Deployments reads startup logs from the confirmed receiver.
- A local runtime update can resume reviewed applications skipped during startup without restarting the applications that are already serving traffic.
- Netron releases completed HTTP peers and preserves positional RPC arguments. Lumen now resolves document paths consistently in navigation, search and Markdown mirrors.

## [0.4.19] - 2026-11-27

### Added

- Operators can qualify a recovery release that keeps records written after a database migration. Omnitron checks the candidate and recovery migrations on an isolated copy and records the application and portal files covered by the rehearsal.
- The vendored SDK workflow builds archives twice from the tagged source on Linux and compares them before producing the consumer manifest.

### Fixed

- Titan Database applies the requested PostgreSQL transaction isolation and connection settings. Titan Events cancels queued deliveries when a batch handler is removed. Titan Metrics handles delayed samples and uses consistent label keys in storage and queries.
- CLI examples, documentation and tests use sample paths and identifiers. Operator verification records are kept outside the shared repository.

## [0.4.18] - 2026-11-26

### Added

- Fleet verifies the enrolled receiver, its current execution and migration history before a release changes placement. The CLI and Console show which migrations a previous release can read. Operators can inspect a stopped PostgreSQL and MinIO copy against its original Pipeline receipt before using it for recovery.
- `stack prepare-rehearsal` creates independent PostgreSQL and MinIO copies on the verified receiver for testing a candidate release. The controller binds the copy to the reviewed release and records its identity so the operator can reconcile an interrupted request.
- Omnitron's management MCP server negotiates the protocol with standard clients and supports concurrent calls and cancellation through the existing Netron permissions.
- A persistent release builder can reuse a verified vendored SDK reproduction across application commits when the source, archive bytes, toolchain and platform match.

### Fixed

- An interrupted passive Fleet installation can recover its original receipt. A repeated application start can reuse the infrastructure it already provisioned and confirms the processes with their execution owner.
- Linux installations verify systemd unit ownership separately from the service process. Release extraction preserves executable permissions and honors declared modes on public configuration files. Titan PM isolates worker sockets by service account.
- SQLite backups publish only after the completed snapshot passes its integrity check. Object backups record when they contain only current bodies. Restoring a versioned bucket requires the physical data needed to retain historical versions and links.
- The default MinIO preset builds from a pinned Alpine image and signed packages. Explicit image selections remain available for existing installations.
- Titan Notifications reports the outcome of each delivery channel. Scheduled delivery coordinates concurrent replicas through Redis. Scheduler jobs honor their UTC offset and immediate activation.
- Netron rechecks stateful policies and changes to a caller's roles. Queued requests in Netron and Titan RateLimit reserve one slot when storage admits them and honor cancellation while waiting. HTTP outcome-based quotas refund each batch against the windows that admitted it.

## [0.4.17] - 2026-11-25

### Added

- An installation owner can enroll a passkey and offline codes in Console to recover access to a paired application. Netron binds each approval to one account and operation. Application replicas can reconcile cancellation or a lost response through a signed receipt.
- Application developers can use `@omnitron-dev/titan-auth/owner-recovery` to sign and verify recovery grants and receipts. Titan exposes the current HTTP request's origin through `readRequestOrigin` and omits recovery payloads from Netron audit logs.
- Project releases can require committed SDK archives with `omnitron.release.frameworkInput: "vendored"`. The producer reproduces each archive from the specified upstream commit before installing the project.
- `omnitron sdk vendored` restores a project's committed SDK after local development. `sdk status` verifies the Git blobs, lockfile integrity and installed framework files, including transitive dependencies.

### Changed

- GitHub release notes use the entries from the matching version in this changelog.

### Fixed

- Titan Storage copies S3 objects whose keys contain Unicode, spaces or literal percent escapes while preserving the original key.

## [0.4.16] - 2026-11-23

### Changed

- Remote deployments record the recipient's startup result and distinguish health checks still in progress, a partial start and a lost connection. Retrying a reviewed deployment can reuse the installed files and the receiving node's receipt.
- A stopped stack can move to a newer release on the same node after Omnitron verifies its previous declaration and the current execution. Operators can set a database migration deadline for local and remote deployments.
- The execution owner batches acknowledgements for application log writes and commits them before rotating a log. A Pipeline can record its completed outcome after journal storage recovers while the same daemon is serving.

### Fixed

- Lumen preserves table headings and column alignment in HTML, Markdown and PDF exports. Authored HTML tables retain their cells. Prism breadcrumbs follow the active color scheme even before hydration.
- Lumen bounds syntax highlighting on wide lines while preserving the full source text in the browser and the generated page. Code comments meet a 4.5:1 contrast ratio on both default backgrounds.
- Titan project starters use the generator's installed Titan version. The controller loads TypeScript declarations in CommonJS projects.
- Linux deployment uses the enrolled service account to stage management binaries and verify signed APT candidates. Named Docker volumes retain their identity during preparation. A gateway that uses private Unix sockets leaves the host TCP firewall unchanged.
- Common's `defer<T>()` returns a complete, typed promise handle. Rotif releases waiting publishers when shutdown interrupts startup, clears its background timers and preserves colons in subscription patterns shared between processes.
- Netron browser authentication clients own independent in-memory sessions by default. Prism preserves component state when a provider list is rebuilt and checks the types used by provider props, server data grids and persisted store projections.
- Netron React applies the requested memory, session or local token storage to the transport client and to standalone authentication providers.

## [0.4.15] - 2026-11-22

### Added

- Studio project rooms can connect agents from multiple registered adapters, assign work to team members and share memory within the room. Project interviews produce a starter that an operator can review before creating the project.
- Operators can edit and preview flow graphs in Console, run approved graphs from controller events, and transfer an inactive draft to another enrolled controller for review.
- Linux nodes report degraded software RAID and NVMe faults through mesh alerts. An alert links to its reporting node and shows which storage observation triggered it.
- A controller can prepare a disabled release allocation on a replacement node, stage verified service binaries and data, and review the transfer before activating the recipient.

### Changed

- Local update plans record phase timings and verify the consumer SDK, application processes and Console container before retiring the serving owner. A saved backend review can be applied from the CLI.
- `omnitron release prune --project <name>` limits retention to one project's releases. The CLI protects active builds and accepts additional rollback release IDs with `--protect`.

### Fixed

- Netron React ties connections and query observers to the active backend pool. Prism marks matching navigation links as active on child routes and sizes breadcrumb icons consistently in server-rendered pages.
- Lumen yields between pages during parallel static generation so suspended renders can finish. Serving an already published generation skips loading the renderer.
- A release that requires its checks to pass stops before packaging when a check fails. The controller can recover the original prepared pipeline receipt after losing the RPC reply.

## [0.4.14] - 2026-11-19

### Added

- Operators can preview a registered local stack's migrations while it is serving. After the stack stops, its execution owner binds the reviewed migration programs, installed dependencies and database destinations to a single request. The CLI can retrieve its recorded outcome after a lost connection.

### Changed

- A one-shot development SDK check reuses a current installation while applications are serving. A reviewed first start can reuse the same build. Both verify the package selection, Turbo inputs and output hashes. Dependency changes still require a retained recovery snapshot and stopped consumers.
- Xec reports native update phases as they happen. Applying a reviewed update reuses its installed artifact when the invoking shell has a different Node version or cache path.

### Fixed

- A failed Console startup preserves the controller recovery path. A cold rollback can verify ownership after the first controller exits, including the case where it exited before saving a recovery checkpoint.
- A failed stack migration reports the affected database and a redacted PostgreSQL diagnostic. Operators can inspect the migration ledger before deciding whether to retry.
- Release archive verification supports an empty npm user configuration in unattended builds.
- An interrupted backup submission is followed by its original operation ID. Migration review accepts registered SDK dependencies used by nested workspace packages and verifies their installed contents.

## [0.4.13] - 2026-11-18

### Added

- Pipeline runs retain the reviewed definition, targets and command receipt. Operators can inspect a failed run in Console, reconcile a remote deployment with its target, then continue the remaining steps. Independent projects use the same Titan service over Netron and the same Xec executor. A step whose external outcome is unknown stays blocked pending evidence.
- Backup operators can inspect and reconcile attempt receipts from the CLI. A reviewed runtime update pauses new backup admission across backend replacement and preserves the outcome of each previously admitted attempt.
- Hosts can exclude a specific stack or database from scheduled PostgreSQL dumps through `backups.scheduledDatabaseExclusions`. The CLI reports exclusions, existing archives are retained and manual backups remain available.

### Changed

- Omnitron and its repository CLI use published Xec 0.13.2. Release admission rejects older execution and release drivers before preparation; Docker recovery retains container identity after cancellation.
- Release preparation finalizes authored changelog entries together with package versions through Xec. Publication and resume preserve the accepted source and archives.
- Console follows the selected project and stack across navigation, browser history, logs, deployment actions and pipeline recovery. Stack details show application readiness, health and retained receipts. The Resource distribution panel has a keyboard-operable heading and keeps its title and controls vertically aligned when collapsed or expanded.
- Prism applies saved appearance before the first frame and previews theme changes until they are saved or dismissed. Narrow select controls leave room for the current value and chevron. Documentation sidebars retain their scroll position across navigation and reveal a newly selected row when needed.
- Lumen builds a search index for each document locale, resolves results under the site's mount path and activates document controls in the default client. Static rendering bounds parallel work while preserving document order.
- The source SDK verifies independent recovery inputs concurrently and reports elapsed time for retaining and verifying its before-image. Standalone database migrations resolve their owner from the project's stack declarations.

### Fixed

- Runtime acceptance verifies retained containers through one native inventory even when stopped stacks no longer appear in boot declarations; missing or replaced identities still refuse acceptance.
- Runtime updates wait for the backend-owned Console startup instead of racing a second container creation. `runtime update reconcile` and `xec update local-sync --reconcile` can confirm the exact serving candidate after a lost result without restarting applications or bypassing rollback intent.
- Local runtime updates isolate human lifecycle output from their JSON parent. Recovery can confirm an unchanged original owner after a refused stop, and a verified newer CLI can repair an older transaction without changing its pinned roles.
- Stopping a source application drains its build watchers as well as its processes. Shared source changes no longer rebuild stopped applications or block a subsequent runtime update; cleanup failures remain explicit and do not skip process shutdown.
- Titan keeps dependencies available when a dependent service fails to stop. Native update recovery can restore the guardian from its sealed runtime and report a pending acceptance when the serving state still needs confirmation.
- MessagePack encodes and decodes standard map32 objects with 65,536 or more pairs, reads concatenated values at the correct byte boundary and respects input views and buffer cursors. Netron uses the same codec for binary RPC. [Issue #1](https://github.com/omnitron-dev/omni/issues/1)
- Ordinary npm installations of KB and Lumen receive the reviewed picomatch parser backport. Workspace CI and packed-consumer checks verify each installed copy and the dependency paths reported by the audit. The browser-only Lumen UI package no longer pulls in the server knowledge-base package.
- Controlled Prism editors accept external value changes, retain pending equation edits on blur and follow the native caret in equation previews. The shared header keeps its controls centered, including in compact layouts.
- Prism cancels an earlier tab scroll when a new selection takes focus. Both tab exports ship this behavior to npm consumers using the application's MUI theme, including vertical and right-to-left layouts.

## [0.4.8] - 2026-11-14

### Changed

- Console applies the selected project and stack to its application, node and infrastructure views, preserves workspace selection during navigation, and uses the shared Prism theme controls.
- Prism updates its UI dependencies under the workspace supply-chain policy, shares icons for light, dark and system preferences, and packages the MapLibre worker with the map entry.
- Shared cursor navigation supports opaque server cursors, pending feedback, keyboard focus and localized controls.
- Lumen shares accessible document pagination and component previews through Prism. Document tabs provide readable server-rendered content and keyboard interaction after hydration.

### Fixed

- SDK development checks the selected workspace before building, including when invoked from another pnpm script.
- Lumen preserves explicit links to published Markdown mirrors and isolates a failing custom island from neighboring content.
- Static compilation releases development WebSocket and file-watcher resources.
- Console retains observed application health and verified launch receipts in local stack reviews.
- Local update admission completes before shutdown intent is recorded, so a refused check preserves the serving installation and its recovery state.
- Kubernetes operations share Xec's command and forwarding lifecycle, preserve named service ports and zero-valued options, and report authorization or connection failures when reading a pod.


## [0.3.1] - 2026-10-26

### ✨ Features

- feat(prism): add timezone-safe calendar inputs and opaque sidebar controls
- feat(titan): share portable access policy and object storage adapters
- feat(prism): derive application theme overrides from resolved mode
- feat(prism): add provider-neutral map search and coordinate contracts
- feat(prism): reveal native scrollbars on hover and keyboard focus
- feat(prism): provide semantic icon slots across research controls
- feat(prism): show typed observation badges in knowledge graphs
- feat(prism): add source-preserving in-place equation editing
- feat(prism): unify collapsible workspace and graph navigation
- feat(prism): export theme-native breadcrumb navigation
- feat(prism): expose accessible corpus navigation primitives

### 🐛 Bug Fixes

- fix(omnitron): retain immutable assets across app releases
- fix(lifecycle): preserve project containers on daemon disposal
- fix(infra): keep the control-plane database outside application stacks
- fix(infra): isolate concurrent stack resource ownership
- fix(infra): honor explicit gateway container declarations
- fix(prism): keep calendar actions in viewport and report required validity
- fix(prism): expose scrollbar without loading optional subsystems
- fix(omnitron): stop every supervised project during shutdown
- fix(omnitron): make watch policy cancel all automatic restarts
- fix(mailer): retry temporary SMTP authentication failures
- fix(prism): reconcile application palettes and responsive workspace geometry
- fix(prism): preserve disclosure outlines beside unrelated content
- fix(prism): resolve table headers from semantic theme surfaces
- fix(prism): center document navigation labels and disclosure markers
- fix(prism): keep one owner for graph selection
- fix(prism): place measured graph labels without collisions
- fix(prism): keep graph labels above crossing edges
- fix(prism): restore equation editing after verification locks
- fix(prism): close the equation keyboard with its owner
- fix(prism): inherit text color in transparent workspace headers
- fix(prism): align equation keyboard with theme layers
- fix(prism): distinguish compact items with repeated title prefixes
- fix(prism): preserve compact panel navigation and stable geometry
- fix(omnitron): reuse Docker networks and gate incomplete stack infrastructure
- fix(omnitron): preserve project identity when activating release paths
- fix(netron): drain rejected HTTP uploads before closing sockets
- fix(prism): unify research editor and graph theme controls
- fix(titan): close unused auth endpoints and release disconnected responses
- fix(titan): reject oversized Node HTTP bodies without killing the server
- fix(titan): preserve authentication provider outages across HTTP calls
- fix(common): allow browser imports without Node globals
- fix(titan): bind HTTP authority to native sessions before listen
- fix(netron): preserve invocation cancellation and validate HTTP responses
- fix(prism): scope Docusaurus heading anchors to source profile
- fix(prism): preserve source metadata and expose theme-native UI primitives
- fix(titan/netron): a handshake the client heard before it listened
- fix(test): the copies a killed test run left behind

### 📝 Other Changes

- Verify native route catchall and current build preparation contract
- Preserve declared HTTP route methods and pathname matching
- Give slave project services their existing local vault
- Inspect immutable local container image IDs without registry fallback
- Retain native audit logs referenced by the verification receipt
- Record native deployment audit checks and remaining boundaries
- Record deployment audit guarantees and remaining boundaries
- Fence remote upgrade commands and preserve captured supervisor ownership
- Reject nonportable links before bundle promotion
- Fence remote deployment commands for their full execution lifetime
- Install native bundles immutably and verify exact reuse
- Fence verified upload promotion under the node lease
- Fence app and fleet operations on unfinished host workflow journals
- Keep interrupted rollback discoverable and confirm deployment lease ownership
- Refresh native infrastructure ownership without container mutation
- Isolate and atomically verify native file uploads
- Make initial ingress takeover and owner rollback resumable
- Add transactional host-owned ingress with tenant ownership and recovery
- Restore shared-host apps and supervision through checked upgrades
- Compile production source topologies and isolate classic app launch context
- Preserve public module exports in deployed Omnitron bundles
- Allow operator pipelines to update without discarding run history
- Align Prism with current UI dependencies and expose verified deployment operations
- Invalidate watched builds when process entry graphs change
- Fix terminal SSH secret input and preserve node authentication method
- Expose shared typography tokens for research components
- Add Titan Mailer with durable notification delivery and recovery
- Expose the themed MUI slider through Prism UI
- Add contextual scientific block editing with shared transactions
- Keep inserted scientific blocks selected for editing
- Search scientific insertions by host-provided keywords
- Add source-preserving scientific editor and typed knowledge graph
- Keep research parser documentation independent of private projects
- Align research diagrams with the host Prism palette
- Preserve research diagram layout through isolated SVG images
- Add source-preserving research documents with scoped Prism widgets
- refactor: make project tool integration generic and keep public source self-contained
- test(titan/netron): six authorization specs that dialled two families


## [0.3.0] - 2026-10-01

### ✨ Features

- feat(omnitron): a node that keeps its own alarms
- feat(omnitron): an alarm delivered
- feat(omnitron): an alert said on the screen
- feat(omnitron): a disk nobody watched
- feat(omnitron): a deployment under whoever was acting
- feat(titan): a cookie no transport would carry
- feat(omnitron): the removal of what the probes left, on the owner's word
- feat(omnitron): a rehearsal of removing what the probes left, on the node
- feat(omnitron): a census of what the probes left, on the node
- feat(omnitron): a secret that had to be shown to be copied
- feat(omnitron): a migration that ran and changed
- feat(prism): a sponsored slot, marked and sized, gone when empty
- feat(omnitron): events that reach the console that asked for them
- feat(omnitron): alerts nobody had to write, and an operator who hears them
- feat(omnitron): a census that says who holds privilege and what a rotation takes
- feat(omnitron): a stand counted without reading it
- feat(prism): a deadline said as how long, and a row the browser scrolls
- feat(prism): a block that could not say «nothing here», or anything in Russian
- feat(omnitron): a secret a stack could not give one app
- feat(omnitron): a host's memory, read from its kernel
- feat(omnitron): a superadmin whose password was in the repository
- feat(omnitron): a unit read in systemd's own words
- feat(omnitron): a daemon on the node asked how far it is
- feat(omnitron): a chain the node already held
- feat(omnitron): a stall that says whether the process was working or waiting
- feat(omnitron): an event loop that stood still, and nothing said so
- feat(omnitron): a stack that lets its probes bring their own accounts
- feat(omnitron): a finding a probe made on a node, kept in its own words
- feat(omnitron): a fleet rolled out one node at a time
- feat(omnitron): a release only the master that built it could deploy
- feat(omnitron/console): the build dialog says how loaded the machine is, before the press
- feat(omnitron): a release's probes run on the node that carries it
- feat(omnitron): a release records the machine its gates ran on
- feat(omnitron): the receiving half of an attestation, so verifiedOn can say yes
- feat(omnitron/console): a plan that says what it did not compare
- feat(omnitron): a release build the console can start, watch and refuse
- feat(omnitron): planUpgrade, so the console can show a rollout before running it
- feat(omnitron): the fleet-rollout contract, declared before it is built
- feat(omnitron): releases you can look at, and remove
- feat(omnitron): a stack that takes releases, and the deployment that brings one
- feat(omnitron): a release built from two commits, not from a developer's disk
- feat(omnitron): fleet upgrade and cluster stacks were writers with no lease
- feat(omnitron): a stack.start row named the project's commit and not the omni that went with it
- feat(omnitron): two masters could deploy to one node at once, and neither would know
- feat(omnitron): nothing asked whether the artifact that arrived is the one sent
- feat(omnitron): a publish that would have gone outward, with a credential already loaded
- feat(omnitron): what a release is, and what earns one the right to reach a stack
- feat(omnitron): a restart that fails on a port says who is holding it
- feat(titan-cache): an invalidation the other processes can hear
- feat(omnitron): a deployment stops compiling what nobody changed
- feat(scripts): which packages run from a build older than their source
- feat(webapp): Upgrade omnitron, from the node's own page
- feat(omnitron): a node can be upgraded from the console
- feat(omnitron): a deployment stops shipping what the node already has
- feat(omnitron): a node upgrade leaves a trace
- feat(omnitron): topology.expose works for a single process, not only a pool
- feat(webapp): an Audit page, now that there is something to read
- feat(omnitron): the audit table has a writer
- feat(omnitron): a node can be given the secret its auth method needs
- feat(webapp): the node page says what the node is running
- feat(omnitron): the fleet view can reach a node the way the master does
- feat(omnitron): a frontend build that refuses to guess needs somewhere to be told
- feat(omnitron): a deployment published its every step and the console could not see one
- feat(omnitron): the node had the artifacts and no idea what to do with them
- feat(omnitron): the gateway served `/` from a directory nobody ever put anything in
- feat(omnitron): a node that blinked once and one down since Tuesday looked identical
- feat(omnitron): a fleet where every node is healthy and no two agree who leads it
- feat(omnitron): a node can be green on every reading and be moving no data
- feat(omnitron): the console showed that a node was down and never why
- feat(scripts): twelve standing checks, and nothing ran any of them
- feat(scripts): 28 tests in a package's own test directory have never run
- feat(prism): let the host name a failed read, as it already names the empty one
- feat(omnitron): a stack on a public host ran on the passwords printed in this repository
- feat(omnitron): the torrc is rendered, reviewable and hardened, and a remote stack gets its gateway
- feat(omnitron): omnitron can provide the systemd unit, so hardening is declared rather than improvised
- feat(omnitron): `bareMetal` described how a service runs from systemd, and nothing read it
- feat(omnitron): a remote stack shipped its applications to a node with no database
- feat(omnitron): the node page could call a node healthy while none of its data arrived
- feat(omnitron): the fleet formed no mesh, and three things had to be true before it could
- feat(omnitron-console): show which node runs which build, and which are behind
- feat(omnitron): install a bundle on a node beside what it is running, and activate separately
- feat(omnitron): omnitron fleet upgrade — one node at a time, stopping at the first failure
- feat(omnitron): build a bundle of this tree that installs itself on the target
- feat(omnitron): plan a bundle of this working tree that does not carry this machine
- feat(omnitron): prepare a remote node automatically, whatever machine it is
- feat(titan-notifications): the realtime signaler could not know what it was signalling
- feat(titan-pm): log the RPC deadline a PM client will actually enforce
- feat(titan-redis): let xadd cap the stream it writes to
- feat(titan-database): give the table-plugin registry its reader, off by default
- feat(prism): AdminDataTable can expand a row, and two console tables stop faking columns
- feat(prism): AdminDataTable had no way to say "this whole row is different"
- feat(prism): `loading` on Table drew nothing, so every consumer drew its own
- feat(omnitron): the daemon says which of its jobs did not register
- feat(titan): export forwardRef from the package root
- feat(titan-scheduler): report what was actually scheduled
- feat(omnitron): doctor grew quieter the more loops an installation had
- feat(omnitron): doctor now reads every registered project's config
- feat(omnitron): doctor now reports what it could not examine, not just what it found
- feat(omnitron): doctor names alert rules that can never fire
- feat(omnitron): doctor checks the console's proxy, and stops guessing where the disk went
- feat(omnitron): doctor tells a large table from a bloated one
- feat(omnitron): doctor names the three faults this host has actually had
- feat(omnitron): doctor asks whether the console serves, not whether nginx is up
- feat(omnitron): doctor reports what the daemon answers without credentials
- feat(omnitron): an MCP agent now hears why a tool is unavailable
- feat(omnitron): app-declared PostgreSQL extensions are actually created
- feat(titan-auth): clock skew was unconfigurable, and the checklist said otherwise
- feat(omnitron): teach `doctor` to read the log table as a symptom
- feat(omnitron): bound the logs table, which had no retention at all
- feat(prism): exact decimal subtraction, and use it for the portal's wallet balance
- feat(titan-scheduler): honour a job's startTime and endTime
- feat(omnitron): teach `doctor` to ask whether the running code is the written code
- feat(titan-database): make shutdownTimeout real, mark the options that are not
- feat(prism): let a table say it could not load, not just that it is empty
- feat(titan-ratelimit): let tiers come from something that can change
- feat(prism): add exact decimal addition alongside the exact formatting
- feat(omnitron): teach doctor to look underneath an app's status
- feat(omnitron): `doctor` — say what is wrong, why, and what to do about it
- feat(omnitron/auth): record the session address server-side, or not at all
- feat(omnitron/console): the control-plane UI shipped with no security headers
- feat(omnitron/auth): sign-in had no brute-force protection at all
- feat(common): add describeError() for AggregateError and cause-chain logging
- feat(titan-database): adopt kysera 0.10 — activation pass-through, transaction retry, count-free listing
- feat(titan-database): compile RLS decorators into a real rlsPlugin
- feat(titan-database): TransactionAwareRepository honors executor plugins
- feat(omnitron): converge enabled stacks — docker-wait at boot + reconciler
- feat(omnitron): `omnitron service` — OS-level daemon supervision (launchd/systemd)
- feat(omnitron/backup): storage, tor-keys and daemon-state backup + `backup full`
- feat(omnitron/backup): persisted, auto-restored backup schedules + retention
- feat(netron-react): NR-1 parity — unified infinite types + suspense/keepPreviousData on all hooks
- feat(netron-react): useErrorBoundary in useInfiniteQuery + useQueries
- feat(netron-react): useQuery keepPreviousData + suspense + useErrorBoundary
- feat(titan-scheduler): SC-1-full — per-fire-window distributed lock
- feat(utils): extract shared PeriodicProbe; unify netron health loops (HEARTBEAT-UNIFY)
- feat(http-core): unify QueryBuilder + ConfigurableProxy + request types (SHARED-HTTP-CORE incr 3)
- feat(http-core): unify RetryManager into shared package (SHARED-HTTP-CORE incr 2)
- feat(http-core): extract shared @omnitron-dev/netron-http-core; unify HttpCacheManager (SHARED-HTTP-CORE incr 1)
- feat(netron-protocol): new shared wire-protocol package — UID + constants (SHARED-PROTO incr 1)
- feat(omnitron): Docker container self-heal + infra/test hardening
- feat(titan-auth): __Host- cookie prefix for session cookies (cookie-mode hardening)
- feat(prism): Map component (MapLibre GL + react-map-gl)
- feat(netron-react): MultiBackendProvider→NetronContext bridge + query cache hardening
- feat(titan-auth): wildcard host patterns in Origin allow-list (T#68)
- feat(omnitron/inspect): per-child diagnostics + log path surfacing (T#66)
- feat(titan-auth): roleExpander option for SharedSessionAuthManager
- feat(netron-browser): multi-tab WS leader-election primitive (T#64)
- feat(omnitron): OmnitronEnvConfig — typed env var source-of-truth (T-6)
- feat(omnitron): migrate Secrets / Backup / NodeManager onto DaemonStateStore
- feat(omnitron): ProjectRegistry on DaemonStateStore (T-7 part 2)
- feat(omnitron): unified DaemonStateStore — SQLite-backed daemon persistence
- feat(omnitron): boot-time discovery of pre-existing managed processes
- feat(titan-pm): foundational primitives — backoff, liveness, discovery, child contract
- feat(nexus): warn on constructor inject arity mismatch
- feat(omnitron): persist crash diagnostics on AppHandle + surface via inspect
- feat(omnitron-config): UPSTREAM_GEO_HOST/PORT for the new geo backend
- feat(prism+netron-auth): XSS hardening + HTTP Origin middleware (T#347, T#368)
- feat(netron+auth): T#176 pluggable token transport — cookie / bearer / composite
- feat(omnitron-cli): daemon-RPC backed project commands + boot-race guard
- feat(prism/layouts): selectionPrefix accepts string | string[]
- feat(prism/emoji-picker): drop skin tones
- feat(prism): EmojiPicker — twemoji-aware drop-in replacement for emoji-mart
- feat(prism/StatusChip): add optional `label` prop for localized text
- feat(admin-data-table): localised pagination labels via optional paginationLabels prop

### 🐛 Bug Fixes

- fix(omnitron): an alarm the node had nowhere to send
- fix(omnitron): a rollback that served the release before it
- fix(titan/test): a port asked about on a host nobody binds
- fix(netron): a close code that said nothing, and a client that waited it out
- fix(test): scans that end by running out of work
- fix(titan-auth): a link issued twice in one second
- fix(test): a port the network could reach
- fix(omnitron): a temp dir the gates left behind
- fix(test): a temp dir the test runner never removed
- fix(omnitron): a lock that failed the deployment it promised to spare
- fix(omnitron): a chunk the last deployment took away
- fix(omnitron): a value the lock assigned and never read
- fix(omnitron): a lock written where the gateway did not look
- fix(netron-browser): a refusal that lost what the server said with it
- fix(omnitron): a definition loader that kept its first graph
- fix(titan): a token that left by the cookie and the body
- fix(titan-database): a shutdown bound nobody set, and a zero that meant «for ever»
- fix(titan-database): a reconnect that spent the name it was rebuilding
- fix(titan-database): a page that did not partition its rows
- fix(omnitron): the gateway's other road — a node's
- fix(omnitron): an onion that resolved its gateway once
- fix(omnitron): a migration that spoke to nobody — on the node
- fix(titan): a restart that answered nothing
- fix(omnitron): a migration that spoke to nobody
- fix(titan): a call accepted while the database closed
- fix(omnitron): an attestation run that left no record and no words
- fix(titan): a service found and not exposed, said in one sentence for three causes
- fix(omnitron): a deployment right after its node restarted
- fix(omnitron): a rollback target the upgrade deleted
- fix(titan): a conflict the server kept to itself
- fix(omnitron): a release the node never ran
- fix(titan-health): a flag the factory returned
- fix(titan-scheduler): a fire named after the tick before
- fix(titan): a circuit that stayed half-open
- fix(omnitron): a container started with the spec it no longer had
- fix(omnitron): a database the health sweep brought back
- fix(omnitron): two spellings of one project, and a mount left the master's
- fix(omnitron): an app that left its workers running
- fix(omnitron): a wallet kept in place, told apart from one removed
- fix(omnitron): a stopped build that reported no gate had run
- fix(omnitron): a write the daemon would undo
- fix(omnitron): a node that kept the first definition it was given
- fix(omnitron): a directory shipped past admission
- fix(omnitron): a mount that existed only on the master
- fix(omnitron): a cleanup the release page did not show
- fix(omnitron): a gateway one tool could not find
- fix(omnitron): a cleanup the record dropped
- fix(scripts): three packages called --name-only, --contains and --filter
- fix(testing,build): a package that built only where it had been built before
- fix(omnitron): a build root nobody removed
- fix(omnitron): a transfer that waited forever
- fix(omnitron): a checkout frozen for files no deployment reads
- fix(omnitron): probes that wrote into what people see
- fix(omnitron): a record that said «runs» of files no process had loaded
- fix(omnitron): a signing key the resolver invented
- fix(prism): an empty block that took the whole viewport
- fix(omnitron): a node's status read through the masker and quoted into the log
- fix(omnitron): a bucket anyone on the network could write
- fix(omnitron): a record the transport rewrote
- fix(omnitron): a password the transport rewrote on its way back
- fix(omnitron): a redeployment that restarted the old environment
- fix(omnitron): a template read once for the daemon's life
- fix(omnitron): a config its account could not reach
- fix(omnitron): a deployment that called a failed daemon healthy
- fix(omnitron): a start cut at its deadline, with no reason given
- fix(omnitron): a table with writers and no reader
- fix(omnitron): a network's ports that nothing read
- fix(omnitron): a log line read four ways, and a remote app with no logs
- fix(omnitron/webapp): a latency that stopped timing the waits and said nothing
- fix(omnitron): a probe printed up to the fields it was sent for
- fix(omnitron): a refusal that ended in a stack frame
- fix(omnitron): a digest answered on a connection nobody challenged
- fix(omnitron): an alert rule that watched no containers
- fix(omnitron): a bundle that named a commit it did not ship
- fix(omnitron): a password after a space, printed by infra inspect
- fix(omnitron): a stack that started when the master did
- fix(titan): a long poll that was the p95 of a whole application
- fix(omnitron): a mainnet daemon given the laptop's password
- fix(omnitron): a health check that knocked on nothing it named
- fix(omnitron): a remote stack «started» when this master attached to it
- fix(omnitron): a latency beside a count of another window
- fix(omnitron): a Sync column that read the batch as lag
- fix(omnitron): a node that read as «Buffering» for ever
- fix(omnitron): a second set of zoom buttons, drawn white on the canvas
- fix(omnitron): a dashboard that summed the daemon into its apps
- fix(omnitron): a containers page that read the name for the label
- fix(omnitron): a runtime that could not be asked, listed as nothing
- fix(omnitron): a topology with edges nobody declared
- fix(omnitron): a test that wrote its probes into the live log table
- fix(omnitron): a breakdown beside a total it did not add up to
- fix(omnitron): a partial start the audit command coloured and did not explain
- fix(omnitron): a partial start the audit page read like any other
- fix(omnitron): an app that did not come up, reported as started
- fix(omnitron): four http processes drawn under one name
- fix(omnitron): an app definition read with the importer's tsconfig
- fix(omnitron): an upgrade that depended on the builder's file modes
- fix(omnitron): a process named beside the app's own memory
- fix(omnitron): a project the daemon had not got to yet
- fix(titan-pm): a metrics answer rebuilt from four fields
- fix(omnitron): a containers page that hid a stack
- fix(omnitron): a deployments page that said none were made
- fix(omnitron): a system page that waited for Docker
- fix(omnitron): an audit page that named the CLI «omnitron…»
- fix(omnitron): a prune the console could not see
- fix(omnitron): a daemon's memory the console read as the total
- fix(omnitron): a check that could not read the answer, counted as an answer
- fix(omnitron): an exec that asked the wrong process, the wrong way
- fix(omnitron): a master-to-node call the registry court did not name
- fix(omnitron): a comment that called the history column NOT NULL on the day main made it nullable
- fix(omnitron): tor and infra registered without the arguments their fixes take
- fix(omnitron): a tor title the box border cut off
- fix(omnitron): infra status and logs saw only this machine and did not say so
- fix(omnitron): discover printed fields nothing had measured
- fix(omnitron): tor answered every question with the dev stack's onion
- fix(omnitron): a dry run that built a bundle in the live tree first
- fix(omnitron): remote denied a machine the node registry holds
- fix(omnitron): every fleet command waited five seconds at a port the mesh knew was shut
- fix(omnitron): the id node list prints, accepted by no command
- fix(omnitron): a removed node that kept answering as alive
- fix(omnitron): one refused call detached the health worker for good
- fix(omnitron): a check that called a node offline without asking the mesh it was connected by
- fix(omnitron): a daemon's memory that was the apps' memory
- fix(omnitron): an indicator that counted «starting» as online
- fix(omnitron): a secret printed by the command that masked
- fix(omnitron): an inspection that measured one process
- fix(omnitron): an app that took its last process's pid and its first's start
- fix(omnitron): two projects printed under one path
- fix(omnitron): a status that created the knowledge base it reported on
- fix(omnitron): a rollback that said it restarted, and advice that led to a refusal
- fix(omnitron): three commands that walked peers Netron never had
- fix(omnitron): a status the service computed and no call reached
- fix(omnitron): a stack no backup reached, and no command named
- fix(omnitron): a schedule that started over with every restart
- fix(omnitron): a failed backup that said nothing
- fix(omnitron): a restore that could not be called from what the list printed
- fix(omnitron): a backup directory that kept what no index named
- fix(omnitron): a protection only the browser held
- fix(omnitron): a release the CLI and the console read apart
- fix(omnitron): a reader that said «stopped» whatever it read
- fix(omnitron): an audit trail with no failure in it and every caller named system
- fix(omnitron): a flag the refusal named and the command line refused
- fix(omnitron): a release list that could not say which release a stack runs
- fix(omnitron): a detail page that took one process for the app
- fix(omnitron): a dashboard that showed one machine of a project
- fix(omnitron): a metric that counted its own questions
- fix(omnitron): a status bar that counted another stack's apps
- fix(titan): a request timed before it ran
- fix(omnitron): an app list that kept the first of each name
- fix(titan): a record the collector cut into lines
- fix(titan-pm): a health answer that kept the verdict and dropped the reason
- fix(omnitron): a health report that never asked an app
- fix(omnitron): one event-loop indicator in the daemon, not two that disagreed
- fix(titan-health): an event loop indicator that measured the one instant nothing could be wrong
- fix(titan): a refusal said twice, once as an error
- fix(omnitron): a control plane the scheduler put last
- fix(omnitron): a master that stood still while it migrated
- fix(omnitron): a kill that waited on ps, for as long as ps liked
- fix(omnitron): a host with six apps running, called «not provisioned»
- fix(titan-health): a heap that looked full because it was measured against itself
- fix(omnitron): apps configured with passwords the node never had
- fix(omnitron): the source a probe run left on its node, and nothing said so
- fix(omnitron): a node that could not be asked, taken to have no migrations
- fix(omnitron): a firewall it could not read, reported as switched off
- fix(omnitron): an onion that opened when its client keys did not arrive
- fix(omnitron): a release that vendored the developer's omnitron, and rebuilt the daemon in passing
- fix(omnitron): a deployment that reported success and left the portal answering 504
- fix(omnitron): a court the rollout left behind, and a refusal in the wrong words
- fix(omnitron): a cluster that could elect nobody
- fix(omnitron): a machine's heartbeat written into the control plane's table
- fix(omnitron): probes that found no code on the node
- fix(omnitron): a gateway config that never reached the gateway
- fix(omnitron): the master beat a row called «self»
- fix(omnitron): a system worker's warnings reached no log
- fix(omnitron): a node's build-stamped version outgrew its column, and every node's history stopped with it
- fix(omnitron): the master's dedup ledger was written on every entry and pruned by nothing
- fix(omnitron/console): the whole console read through, and what it said that was not so
- fix(prism): wrapped rows that kept their margin, and leaves nothing could hold
- fix(omnitron): a batch was received one entry, one transaction, one WAL flush at a time
- fix(omnitron): a pull started again before the last one had finished
- fix(omnitron): a node's buffer bound failed at the size it was for
- fix(omnitron): prune could delete the release being built
- fix(omnitron): the release list walked the build it was listing
- fix(omnitron): the plan stopped the daemon it was asked from
- fix(omnitron): a pull that failed, or was never wired, said nothing at all
- fix(omnitron): the release a deployment carried was recorded as «[object]»
- fix(omnitron): my own registry court could not see a third of its subject
- fix(omnitron/console): the telemetry panel vanished instead of saying why
- fix(omnitron): I replaced a literal zero with a figure that could never be true
- fix(titan/netron): the client refused a zero the server could never send
- fix(titan, titan-scheduler): the third and fourth zero read as absence
- fix(titan-pm): a zero window meant five seconds, in both readers
- fix(omnitron): a master's restart shipped its working tree to the test server
- fix(omnitron): two names for one server made a deployment refuse itself
- fix(omnitron): a refusal that named the package, not the place
- fix(omnitron): a node that refused its own master, on three reads at once
- fix(titan*): a writer with no reader, a cast that accepted anything
- fix(titan/netron): a zero that asked for any port was read as 8080
- fix(omnitron): three sync figures, two of them typed rather than counted
- fix(titan-pm): four threads for sixteen cores, on every child
- fix(omnitron): the doctor reported a busy machine as a container that could not be reached
- fix(titan-pm): the budget was agreed, and then badly divided
- fix(omnitron): a deployment that reached no node at all was recorded as one that deployed six apps
- fix(titan-pm): a question asked too early, about the wrong thing
- fix(omnitron): a deadline the pool had and the child did not
- fix(omnitron): a server that never stated its deadline
- fix(omnitron): a healthy remote stack was declared entirely down, so every start deployed it again
- fix(titan-pm): a deadline neither side agreed on
- fix(omnitron): leaving an application alone was logged; restarting it was not
- fix(omnitron): a race at startup reported as a failure
- fix(omnitron): a guard keyed on a field the node never sets, which is a guard that always fires
- fix(omnitron): the decision that took a node down said nothing when it took it down
- fix(omnitron): every deployment stopped the node's daemon, and the six applications under it
- fix(omnitron): the mesh link dropped every 360 seconds because a pool called a busy tunnel idle
- fix(omnitron): a cycle that delivered nothing and called it success
- fix(omnitron): a build wrote down inputs its own run then changed
- fix(titan-pm): a shutdown nobody reached
- fix(omnitron): a refusal repeated 76 659 times without its reason
- fix(titan-pm): a kill recorded as a clean exit
- fix(omnitron): a diagnostic inside the catch replaced the failure it was added to explain
- fix(titan): a log file nothing could read back — colour codes, and no date
- fix(omnitron): `stack runtime` counted a remote stack on the machine it does not run on
- fix(omnitron): a name that resolved to a closed door
- fix(omnitron): an allocation nothing allocated
- fix(omnitron): the deployment restarted the six applications it had just decided to leave alone
- fix(titan-database): a latency that measured the process, not the database
- fix(omnitron): a deployment that says nothing cannot be told from one that stopped
- fix(omnitron): the tree that ships is not only the project's own
- fix(titan): a peer that left mid-call was logged as a failed call, 27 times for every real fault
- fix(omnitron): a remote deployment ships a commit, or refuses
- fix(titan): a refusal nobody wrote down, and a fast path that logged nothing at all
- fix(omnitron): a build deadline that reached only the first process in the tree
- fix(omnitron): new code started on a schema its migrations failed to produce
- fix(omnitron): the skip that could never fire, because the name changed every time
- fix(omnitron): a directory a failed unpack left behind looked like a delivered bundle
- fix(omnitron): an upload that returned before the bytes arrived
- fix(omnitron): a deployment that shipped five of six and called it started
- fix(omnitron): a frontend's sources are not all under its own src
- fix(prism): one door for both label dictionaries
- fix(prism): the lightbox named its buttons in English, and the rule now has one court
- fix(prism): an aria-label sweep finds only what has an aria-label
- fix(titan-cache): one cache was cleared and every cache in the process went
- fix(build): a package stopped existing while it was being built
- fix(titan,netron-browser): a merge writes the keys its SOURCE chose
- fix(msgpack): a sender could replace the prototype of the object it sent
- fix(netron): two copies of one decoder, each carrying half the guard
- fix(omnitron): the last clock in a bundle was the name it gave itself
- fix(omnitron): a bundle was new on every build, whatever the sources did
- fix(omnitron): an artifact was identified by the minute it was packed
- fix(titan-cache): a tag flush dropped the local copy and left the shared one
- fix(omnitron): a topology service that was not there yet was never there again
- fix(omnitron): a fake node manager without the method the recorder reads
- fix(omnitron): a node rebuilt and watched the artifacts a deployment had just written
- fix(omnitron): a stack whose every app was running read "stopped"
- fix(omnitron): a node's infrastructure state is a cache, and the containers are the fact
- fix(omnitron): a remote stack's containers are on its nodes, not on this master
- fix(omnitron): six apps running on a node were reported as six stopped
- fix(omnitron): a guard against duplicates also blocked the repair
- fix(omnitron): the daemon exposed the secrets service and the CLI could not find it
- fix(omnitron): a master could deploy to a node and not ask how it was doing
- fix(omnitron): a qualified app name was answered with a different deployment
- fix(omnitron): four tests that described code that had moved
- fix(omnitron): a node answering `appsOnline: 6` was listed offline
- fix(omnitron): a server was configured for the laptop that deployed it
- fix(omnitron): six running apps were reported as six failed deployments
- fix(titan-database): a migration failed on objects an unshipped record had created
- fix(omnitron): one machine was upgraded twice, at the same time
- fix(omnitron): an artifact carried compiled files whose sources were gone
- fix(omnitron): every /api/* answered 503 while the upstream was healthy on the same host
- fix(omnitron): the migrator never read the credentials it was sent
- fix(omnitron): a platform with no schema at all reported five of six apps healthy
- fix(omnitron): the node threw away the credentials it had been handed, one line later
- fix(omnitron): an empty map is not a map of nothing declared
- fix(omnitron): a node swept its master's host, and no rule about names could stop it
- fix(omnitron): an address is not an instruction to build what it points at
- fix(omnitron): a master could command a node and not question it, and a viewer could read its passwords
- fix(omnitron): the node's config named the apps and not what they connect to
- fix(omnitron): a daemon upgrade removed the stack the daemon was running
- fix(omnitron): three ways a deployment lied about what was wrong
- fix(omnitron): a literal NUL byte in a source file
- fix(omnitron): the test portal was ten days and 1 152 files behind the tree it was testing
- fix(omnitron): the first phase of a deployment wrote nothing for six apps in a row
- fix(omnitron): a build that failed said nothing, and an unknown project said less
- fix(omnitron): one field, two types, and the narrower one was the declared contract
- fix(omnitron): a supervised app and its daemon each had their own Titan
- fix(omnitron): a package shipped a dist months older than its sources
- fix(titan-database): three drivers declared optional, all three required to import the package
- fix(omnitron): the gateway reached the container beside it through the host
- fix(omnitron): every artifact carried twenty-three symlinks into a home directory
- fix(omnitron): the registry knew one config filename and the loader has always read three
- fix(omnitron): the node read six app definitions and started none of them
- fix(omnitron): the daemon could not find pnpm, so six artifacts failed to build and the deployment said it succeeded
- fix(omnitron): the node could not be told what to run until it ran, and could not run until it was told
- fix(omnitron): every artifact this fleet ever shipped was missing its dependencies
- fix(omnitron): six apps reported deployed to a node that was running none of them
- fix(omnitron): the master provisioned a node over a connection to the process that had just exited
- fix(titan/netron): a call that arrived with too few arguments answered 500
- fix(titan/netron): every 5xx logged the mask and threw away the fault
- fix(omnitron): the first log-retention pass raced the migrations that create its table
- fix(titan/nexus): inject[] wins over the decorators, and only its LENGTH was ever checked
- fix(omnitron): the control-plane database ran on one stack's volume while its own sat dangling
- fix(omnitron): a node's gateway was built by the resolver that does not configure gateways
- fix(omnitron): deposing the cluster leader required no credential, and the check that would have caught it read one directory
- fix(omnitron): the gateway was published where it listens, not where the stack asked
- fix(omnitron): the stack's answer never reached the bare-metal plan
- fix(omnitron): the control plane's own database was adopted without being looked at
- fix(omnitron): the one container that faces outward was the one that skipped the loopback default
- fix(titan-notifications): a broadcast was one array, one insert and one signal, each the size of the platform
- fix(netron-browser): connect() resolved one exchange before the server could receive anything
- fix(scripts): the orphan-test scan measured its own repository from wherever it was run, and refused to run anywhere else
- fix(omnitron): infra psql said the database was missing while it was serving
- fix(netron-browser): the bearer token was dropped again, one line above the fix that stored it
- fix(scripts): seven scanners read source with holes in it and reported what they could not see as absent
- fix(omnitron): the janitor stopped working exactly when it was needed, 990 times
- fix(omnitron): a secret store resolved once at boot turned credential generation off for good
- fix(omnitron): a preset asserted the contents of a config it does not own
- fix(omnitron): a config declared which port a server listens on, and it cannot
- fix(omnitron): the health probe knocked on port 80 whatever port the service used
- fix(omnitron): the reconciler could not see the changes it was asked to make
- fix(omnitron): a container serving traffic correctly reported unhealthy for its whole life
- fix(omnitron): the safety mechanism worked and reported to nobody
- fix(titan-pm): a signal sent is not a process stopped
- fix(omnitron): every provisioned node got a Postgres nobody queries, on default credentials
- fix(omnitron): "port is already allocated" named the port and withheld the holder
- fix(omnitron): recreating three services at once left all three unstartable
- fix(omnitron): a generated password would have locked an application out of its own database
- fix(omnitron): a stack could turn a service off and get it anyway
- fix(omnitron): the MinIO image was gone from the registry, and a warm cache hid it
- fix(omnitron): containers came up and what goes inside them never did
- fix(omnitron): a node asked for three services reported that none were declared
- fix(omnitron): a managed database was open to the internet through a firewall that said it was not
- fix(omnitron): the method that exists for a master to call refused the master
- fix(omnitron): a stack could name a registered node and not know how to reach it
- fix(omnitron): a master that pulls was refused for having nowhere to be dialled
- fix(omnitron): a deploy failed its SSH handshake against a node with load average 0.02
- fix(omnitron): a broken tunnel was reported as a node refusing the master's credential
- fix(omnitron): `down` reported the daemon stopped, and a supervisor put it back
- fix(titan/errors): a masked fault still shipped its system code and its details
- fix(omnitron): an alert that said where it came from stopped saying what was wrong
- fix(titan-scheduler): a @Cron on a class built by a factory was never scheduled
- fix(titan): a @Service registered through useFactory never reached the wire
- fix(titan/errors): a fault's message went to the caller, naming paths and hosts
- fix(titan-database): the driver's sentence travelled to the caller, three messages deep
- fix(titan-database): the circuit breaker was read before the connection it protects
- fix(titan-database): the health check loop stopped watching a connection when it went down
- fix(titan-database): a reconnect succeeded and its own caller could not see it
- fix(titan-database): the commonest database failure produced an empty sentence
- fix(titan/netron): declaring a method's schemas published it, unauthenticated
- fix(omnitron): one machine could be registered twice, and everything did it twice
- fix(omnitron): a reinstalled node could never rejoin, and a duplicate registry row could evict a live one
- fix(omnitron): every reconnect leaked the SSH session the last attempt was using
- fix(titan/netron): a contract turned every no-argument call into a 500
- fix(omnitron): one malformed entry would have stopped a node replicating, permanently
- fix(omnitron): "Infrastructure ready:" was a heading, not a finding
- fix(omnitron-console): the log viewer's node filter listed a registry with one row
- fix(omnitron-console): two machines were drawn as two lines with one name
- fix(omnitron): a fleet heartbeat that could not succeed, in a catch that could not report it
- fix(omnitron): a log filter that was a syntax error on every slave in the fleet
- fix(omnitron): the buffer bound measured itself with a function SQLite has not got
- fix(omnitron): a date fix that converted the shape its caller never sends
- fix(omnitron): the CLI could not report its own hang
- fix(omnitron): the fleet commands reported an empty fleet about two machines
- fix(omnitron): the upgrade refused the one node that needed it, over a channel it does not use
- fix(titan/netron): the CORS preflight granted a permission the responses would not honour
- fix(titan-auth): a Redis error logged every user out, past the fallback written for exactly that
- fix(titan/netron): two documented connection limits enforce nothing, and now say so
- fix(titan-pm): a startup timeout named the child when the supervisor was the one not running
- fix(omnitron): the unit file said things systemd read differently, and the slave bound loopback
- fix(omnitron): two ways to start the daemon, and neither kept a word of what went wrong
- fix(omnitron): a slave's retention passes could not bind the value they compared
- fix(titan-database): a misconfigured connection was retried for 31 seconds
- fix(omnitron): the published package carried code from sources that no longer exist
- fix(omnitron): a slave was supervised by something that stops when you log out
- fix(omnitron): the supervised daemon's ExecStart named a loader the package does not ship
- fix(titan-pm): a discovery test asked about one project and asserted another
- fix(packages): nine runtime imports declared only as devDependencies
- fix(omnitron): a backup interrupted half-way took its final name anyway
- fix(omnitron): a provisioned slave would have booted as a master, on loopback, with no master
- fix(omnitron): a slave published two surfaces it does not serve, and installed system packages nobody authorised
- fix(omnitron): a console-registered machine could not be deployed to, and a provisioned slave pointed at itself
- fix(omnitron): a rotated log carried its .gz name before it was a .gz
- fix(omnitron-console): the fleet page reported 0% uptime for software that was never installed
- fix(omnitron): the CLI told the operator to start a daemon that was already running
- fix(omnitron-console): the loading states were hand-rolled, and thinner than what prism ships
- fix(omnitron): the sync buffer's bound ran only on a cycle that had drained it
- fix(omnitron): a check that opened no SSH session reported an SSH refusal
- fix(omnitron): the vault's key depended on whether a shell command answered in time
- fix(omnitron): the janitor's two halves disagreed again, in the other direction
- fix(omnitron): the janitor reaped the daemon's own health monitor, 108 times
- fix(omnitron): editing a test restarted the app that never loads it, and "watching" meant an object existed
- fix(omnitron): the slave→master replication pipeline had no producer
- fix(omnitron): the refusal pointed at a path that has never run, and said what it does
- fix(omnitron): stop advertising four deploy strategies that were never implemented
- fix(omnitron): `deploy` restarted, `rollback` restarted the same thing
- fix(titan-pm): @CircuitBreaker's threshold counted failures for the life of the instance
- fix(omnitron): an app's startup budget never reached its child processes
- fix(omnitron): a corrupt server registry read as an empty fleet
- fix(omnitron): the CLI could not report the one condition it was being used to investigate
- fix(omnitron): the janitor blocked the daemon it was sweeping, and could not see an orphan
- fix(omnitron): a crashed health worker took the whole fleet view with it
- fix(netron-browser): the reconnect backoff never backed off
- fix(common): a scale of NaN scaled every amount to nonsense and said nothing
- fix(common): the platform's server-side money library was wrong in five places
- fix(prism): a balance was rounded up, so the platform showed more coin than it held
- fix(titan-pm): a pool's requestTimeout bounded the queue and not the call
- fix(netron-browser): every business error reached the browser as a 500
- fix(titan-cache): the decorator's cache key turned different arguments into the same key
- fix(titan-cache): `invalidatePattern` documented a glob and built an unanchored regex
- fix(titan-pm): `@Idempotent` keyed a keyless call on a constant and served one caller another's result
- fix(titan): `@Logger()` returned a null logger and no DI path ever replaced it
- fix(netron): a socket that was already closing was reported as an unexpected state
- fix(netron): `stop()` had no guard against a concurrent second call, so a clean shutdown logged an error
- fix(netron): the handler that existed to prevent unhandled rejections raised one
- fix(titan-redis): Redis connections were opened and never closed, in any app, ever
- fix(titan): the instance teardown disposed the container it was walking
- fix(omnitron): a topology call got a wire deadline, and a stale handle got no way back
- fix(omnitron): `start` read the daemon's own config, so it could not start what `ls` listed
- fix(titan): @PreDestroy only ever ran when the application failed to start
- fix(titan-notifications): one poisoned message would have stopped the stream being trimmed at all
- fix(titan-pm, omnitron): an app configured at `error` still had every child logging at `info`
- fix(titan-ratelimit): the token bucket answered "when is the bucket full", not "when may I retry"
- fix(titan-ratelimit): a sliding window told every denied caller to wait the maximum
- fix(titan-pm): @OnShutdown marked a method the runtime never called
- fix(prism): the contrast fix landed in one place and three call paths kept the old answer
- fix(netron-browser): the client and the server disagreed about which version is "latest"
- fix(omnitron): a service registration outlived the app that exposed it
- fix(netron/http): the built-in request log kept the caller's identity and the token in their URL
- fix(netron): a contract was an HTTP-only promise, and packet transports could not carry one at all
- fix(netron/http): a validator that throws was read as a validator that passed
- fix(netron): the credential mask was a denylist over an open index signature
- fix(titan): forRoot and forRootAsync wired different things in two modules
- fix(titan-ratelimit): the key prefix was applied twice, so nothing could find a limit
- fix(omnitron): every rotated log was plain JSON wearing a .gz name
- fix(titan-notifications): the event stream and its consumer list were both append-only
- fix(titan-database): configuring a plugin silently turned the built-in ones off
- fix(titan-database): key plugin initialization on the plugin, not on (plugin, database)
- fix(titan-database): a registered RLS plugin would have thrown on its first query
- fix(omnitron): the backup directory held the .onion identity at 0644
- fix(titan/netron): a rejected request wrote the caller's password to the log
- fix(omnitron): `omnitron stop` force-killed on liveness, and 58 destructive sites now say what bounds them
- fix(omnitron): a MinIO secret was a fragment of a shell command
- fix(omnitron): the daemon tore down its own infrastructure on every boot
- fix(omnitron): `daemon kill` SIGKILLed whatever held the pid, not the daemon
- fix(omnitron): the seeded admin password was a network credential by default
- fix(omnitron): the janitor reaped another daemon's children
- fix(titan): three guards that could not see what they were guarding
- fix(titan): one refused subscribe left the event silently dead for every later subscriber
- fix(netron-browser): a subscription that reported success and delivered nothing
- fix(titan-notifications): a failed rotif startup left every publish waiting forever
- fix(titan-events): a request whose send failed waited forever for the answer
- fix(titan,netron-browser): four cache and batcher operations whose failure had nowhere to go
- fix(titan,netron-browser): one throwing listener wedged the HTTP request batcher for good
- fix(titan-scheduler,titan-cache,titan-pm): three timers that could end the process instead of logging
- fix(titan,titan-events): an async validator passed everything, and a module could be used before it was configured
- fix(titan): a transaction middleware that began twice, and a blocking audit that did not block
- fix(titan-cache): the cache's own size estimator overflowed the stack on a cyclic value
- fix(titan-pm): the pid-reuse check answered "couldn't confirm" to every pid ever passed to it
- fix(console): the app detail page stripped the namespace off a name every backend keys on
- fix(console): the Logs app filter offered a name the daemon stores nothing under
- fix(prism): useIntersectionObserver latched its options at mount and never let go
- fix(prism): three types a public prop is declared with, that nobody could import
- fix(prism,website): three imports the docs tell you to write that do not resolve
- fix(omnitron): `inspect` sent operators to a log file nothing writes
- fix(omnitron): the "tor-keys" backup was 99.97% Tor's public directory cache
- fix(omnitron): the daemon's anonymous surface answered 500 to a malformed request
- fix(prism): a URL security check read as "a space or a dash"
- fix(kb): configuring an embedding provider crashed the service in its constructor
- fix(omnitron): a restarted app left the daemon routing to a pool that was gone
- fix(titan): the DI core injected `undefined` for a dependency kind it did not know
- fix(titan): a module wrapper erased async-ness, and an alias resolved past it
- fix(omnitron/console): 36 card headers passed a prop MUI no longer reads
- fix(titan-database): a repository handed an unsettled connection kept the Promise
- fix(titan): an application that could not bind its transport reported success
- fix(titan-pm): the fork claim covers the startup, not the process
- fix(titan-pm,omnitron): the orphan janitor killed children that were still starting
- fix(omnitron): `omnitron init` scaffolded somebody else's five backends
- fix(titan-pm,omnitron): killing a process that was still starting killed nothing
- fix(omnitron): a pool worker's output went nowhere
- fix(titan-pm): the stale-socket sweep deleted sockets that were about to serve
- fix(titan): a module ring whose every edge is a forwardRef never stopped walking
- fix(console): the web console has not compiled since the restart counter learned to say "unknown"
- fix(omnitron): a topology proxy that lost its socket stayed broken until restart
- fix(titan/netron): a client hanging up produced two stack traces
- fix(omnitron): a failed start filled the log with errors that were not errors
- fix(titan-redis): the startup connect could hang forever, and its deadline came from the wrong knob
- fix(titan-pm): socket cleanup deleted other people's live sockets and none of the dead ones
- fix(omnitron): a failed start left nothing in the app's own log file
- fix(titan,titan-pm): every process's management socket was world-connectable
- fix(titan): a service registered under two tokens was exposed twice and warned about it
- fix(omnitron): topology.expose registered a service that could not be called
- fix(omnitron): a pool service with no methods was registered as nothing, silently
- fix(titan-pm,omnitron): an application's boot never reached its log file
- fix(titan-pm): everything a child printed while starting up was thrown away
- fix(titan): "Failed to create module instance from provided input" named nothing
- fix(titan): a forwardRef module import registered a class and none of its providers
- fix(titan-scheduler): a job that could not be resolved was dropped in silence
- fix(titan): module imports were never told to the container, so imports granted nothing
- fix(omnitron): `restart acme/dev/payments` started omnitron's own payments instead
- fix(titan-ratelimit): the enforcing decorator recorded nothing about the limit
- fix(titan-ratelimit): the rate-limit key was the first argument, not the caller
- fix(titan/netron): every field of every service was readable and writable over the wire
- fix(titan-auth): a session-bearing token could claim the service tier
- fix(titan/errors): a driver error is not automatically a server fault
- fix(titan/netron): /netron/batch executed handlers with no middleware at all
- fix(titan/netron): the HTTP transport put every private method on the wire
- fix(titan-ratelimit): an exhausted rate limit answered 500, and named its key
- fix(titan/errors): a database error handed the caller the schema
- fix(titan/config): a missing optional config file was indistinguishable from an empty one
- fix(omnitron): a cold Postgres could not come up inside the deadline, and the test for it checked a copy
- fix(omnitron): `logs` reported no logs for exactly the app whose logs you needed
- fix(titan/errors): every schema rejection was reported as an internal server error
- fix(omnitron): "SIGHUP config reload failed" read as "nothing changed", and often meant the opposite
- fix(omnitron): `stack start` believed its own record and told the operator a dead stack had started
- fix(omnitron): a crashed app answered no command for ten minutes, and the CLI just timed out
- fix(netron-react): a shadowed type parameter made one cast ambiguous, and the hook warnings are not defects
- fix(omnitron): the restart policy had never restarted anything
- fix(omnitron): three rethrows dropped the error that explained them
- fix(titan-pm): a startup timeout glued its own suffix onto the last line the child printed
- fix(omnitron): `start` accepted a project name it could not register, and said it worked
- fix(omnitron): `start` rejected the only app name an operator can see
- fix(titan-pm): a worker killed during startup reported "code null" and dropped the signal that explains it
- fix(omnitron): a killed app reported "code null", discarding the one fact that explains it
- fix(titan-redis): every client was configured to stop reconnecting for good after about 43 seconds
- fix(titan-pm): IProcessInfo.restartCount was assigned zero at registration and incremented nowhere
- fix(omnitron): every child row in `omnitron list` reported the app's uptime and a literal zero restarts
- fix(titan-pm): a sandbox setting chose the spawn strategy, and "no sandbox" removed the service proxy
- fix(omnitron): doctor advised a command that runs straight back into the cause
- fix(titan/test): the memory-leak test never ran a garbage collection
- fix(omnitron-console): the dashboard builder said "No applications configured" when the daemon did not answer
- fix(omnitron-console): a database outage spent 28 seconds on a blank spinner, then a sign-in page that said nothing
- fix(titan/test): millisecond bounds measured the machine, and one of them proved a property that is false
- fix(titan/test): the port partitioning read a worker id vitest never sets
- fix(omnitron-console): the status bar's alert chip vanished when the alerts query failed, and ignored the event it exists for
- fix(titan-discovery/test): concurrent spec files shared one Redis database and deleted each other's nodes
- fix(omnitron): a broken config in the daemon's cwd started a daemon that supervised nothing
- fix(omnitron): a broken ecosystem config read as no config at all
- fix(titan/test): getFreePort handed out ports another worker was about to bind
- fix(titan/config): `optional` forgave a corrupt config file as readily as a missing one
- fix(omnitron): a database outage told every operator their session was revoked
- fix(omnitron-console): a stack that refused to start said nothing on its own page
- fix(titan-scheduler): a job that failed to register was indistinguishable from one turned off
- fix(testing/docker): a killed test run left its containers running forever
- fix(titan/netron/auth): the queued rate-limit case was told apart by an English sentence
- fix(prism): isNetworkError missed Safari and blamed the user's router for the server's answer
- fix(omnitron-console): six real daemon failures were discarded as "just an RPC timeout"
- fix(netron-react): a server subscribe that failed left a subscription reporting healthy
- fix(titan/netron/auth): audit redaction keyed on words that name secrets, not on secrets
- fix(omnitron-console): a failed node removal and a failed node save looked like nothing happened
- fix(prism): auth forms let a second click through while the first was open
- fix(prism): auth error filter matched the words for a secret, not a secret
- fix(console): the dashboard cleared its error after a half-failed refresh
- fix(titan-notifications): one group acknowledging a message deleted it for every other group
- fix(omnitron): doctor called an absent database "reachable but not queryable"
- fix(testing): removing a test container left its volume behind, and the disk filled
- fix(titan-database): a driver was handed another dialect's connection options
- fix(console): a stop that failed looked exactly like one that worked
- fix(console): the alert form suggested an expression that can never fire
- fix(titan-lock): a failed lock release replaced the caller's result and the caller's error
- fix(omnitron): a node could step down and leave the registry calling it leader
- fix(omnitron): the alerting loop was the one thing that could not report its own failure
- fix(omnitron): doctor checked five of the fifteen tables it needs
- fix(prism): the carousel's autoplay advanced once per render, not once per tick
- fix(prism): useLightbox exported four zoom controls that controlled nothing
- fix(omnitron): the log viewer's node filter narrowed nothing
- fix(omnitron): backup retention ran only where the producer still ran
- fix(titan/application): a scan path that could not be read was skipped in silence
- fix(omnitron): an unreachable host read as a host with no Node installed
- fix(console): a failed call reported an empty fleet and a quiet app
- fix(testing): retry a container start when the host port was taken between check and run
- fix(prism): the exports map promised 50 subpaths and shipped three
- fix(titan-notifications): recordSent cost six round trips and could leave counter keys without a TTL
- fix(titan-metrics): a DDL that genuinely failed still marked the storage ready
- fix(titan-database): a concurrent init() built a second set of pools and dropped the first
- fix(omnitron): two concurrent calls opened two daemon connections
- fix(titan/nexus): a concurrent dispose() ran every hook and every user disposer twice
- fix(prism): infinite scroll rebuilt its observer on every render
- fix(titan/netron): stop() could resolve while start() went on binding sockets
- fix(prism): the third countdown had the same impure updater, and two others keep theirs on purpose
- fix(prism): a countdown that finished four times, and one that never stopped rendering
- fix(titan-pm): SIGTERM during supervisor startup left every child running
- fix(titan-notifications): channels were never shut down, and the flag guarding it was set too late
- fix(console): four text tones were unreadable on the console's dark panes
- fix(titan/utils): a timer that missed its slot waited a whole wheel revolution
- fix(console): topology text was invisible in light mode
- fix(titan/netron): disconnect() during connect() resolved without disconnecting anything
- fix(console): a crash left no trace, and two `ErrorBoundary`s shared a name
- fix(titan/config): a failed config source reported its type, which identifies nothing
- fix(console): session restore ran twice on every load
- fix(titan-notifications): the DLQ consumer choked on the payloads the DLQ exists to hold
- fix(console): nine pages never finished loading in development
- fix(console): a browser that blocks site data got a blank page
- fix(console): a double release could disconnect the shared socket
- fix(titan-pm): scripting the fixture now determines the whole scenario, not its prefix
- fix(console): the dev server asked for the daemon's WebSocket port
- fix(prism): three icon buttons had no name, and one message described a rule the code does not enforce
- fix(prism): the DurationPicker's Custom button did nothing
- fix(prism): the error boundary misread every anonymous stack frame
- fix(prism): an empty permission list granted access
- fix(titan/netron): make the weighted load-balancing strategy weight
- fix(omnitron): the spinner flooded every non-terminal output
- fix(titan-pm): validate the health and metrics a process sends back
- fix(titan-lock): withLock's skip path returns undefined — say so in the type
- fix(omnitron-console): resolve two tests that disagreed about the same input
- fix(titan-pm): an unreadable checkHealth() answer reported the worker as healthy
- fix(omnitron-console): a health response we could not read was reported as down
- fix(titan/application): report an exhausted shutdown budget instead of racing for it
- fix(omnitron-console): an unreachable daemon drew an empty topology, not an error
- fix(omnitron-console): an absent role was displayed as admin
- fix(testing,common): point the runtime entries at the adapters, not at stubs beside them
- fix(testing): scope Deno lifecycle hooks, and register matchers where they take effect
- fix(prism): the arctic preset put white text on colours where black scores 4x
- fix(prism): an operator-chosen primary colour produced unreadable labels
- fix(testing,titan,common): make the cross-runtime test runners actually run
- fix(prism): a version bump silently reset every user preference
- fix(titan-notifications): apply BroadcastOptions.filters — they were declared and ignored
- fix(omnitron-console): open redirect in the sign-in return path, and first tests
- fix(titan-health): stop the database indicator from naming Kysely as the pattern it does not support
- fix(titan/nexus): drop the register() overload the container cannot honour
- fix(testing): give every runtime adapter the same exports
- fix(omnitron): 33 of 54 MCP tools called methods that do not exist
- fix(titan-database): let getConnection carry the caller's schema
- fix(titan/nexus): declare the provider shape the container has always accepted
- fix(omnitron): an unreadable fleet registry is not a one-node cluster
- fix(titan-redis): declare set() overloads for expiry combined with NX/XX
- fix(titan/netron): honour invocationWrapper and requestTimeout on socket transports
- fix(omnitron): name the transports invocationWrapper actually covers
- fix(omnitron): a config reload never reached the file watcher
- fix(omnitron): leader election called a port that does not speak HTTP
- fix(titan-scheduler): a cancelled job reached the audit trail as silence
- fix(omnitron): a health check's probe deadline was the interval's default
- fix(omnitron): `daemon.host: '0.0.0.0'` was the one value that meant loopback
- fix(titan): the circuit breaker's failure count now honours its window
- fix(build): give turbo the dependency edges the workspace actually has
- fix(titan): make getContextManager reachable, and mark a dead breaker option
- fix(omnitron-console): pnpm build was broken outright under TypeScript 7
- fix(omnitron): every prescribed command now exists, and a test keeps it that way
- fix(titan): any peer could read the host's service topology over `subscribe`
- fix(omnitron): a shared name was enough to restart somebody else's app
- fix(omnitron): doctor treated a transition as a fault
- fix(titan-notifications,titan-discovery): 65 tests gated on a file nobody writes
- fix(omnitron): every app was watching the daemon's source tree, not its own
- fix(omnitron): a failed `ps` made a running app read as idle
- fix(kb): an unreadable spec directory reported as holding no specs
- fix(omnitron): the console published the whole RPC surface to the network
- fix(titan,titan-pm): connection lifecycle is debug, and errors keep their cause
- fix(omnitron): stop storing every child log line twice
- fix(titan): `port: 0` asked for any free port and got 3000
- fix(titan): a logged error kept its cause only if you named the field `err`
- fix(titan-pm): let a consumer with its own log pipeline turn off forwarding
- fix(omnitron): `omnitron list` rendered as a grid of ellipses
- fix(titan): delete a queued special event, and drop the right one at the cap
- fix(omnitron/console): the RAM bar disagreed with the Available line beside it
- fix(omnitron/console): the metrics page drew invented data when it had none
- fix(titan): drop a WebSocket listening branch whose condition never held
- fix(omnitron/console): a memory figure that was never a percentage, and a rate that was a constant
- fix(omnitron): the containers page showed no ports, because nothing ever set them
- fix(omnitron/console): repetition is not corroboration — stop declaring a running daemon offline
- fix(titan): one metadata registry, derived rather than duplicated
- fix(omnitron): the exported config schema had fallen two keys behind the type
- fix(omnitron): bound the WebSocket frame, and stop the rate-limit comment overstating itself
- fix(titan-ratelimit): a declared limit applies without a magic-named field
- fix(prism): a table with rows said nothing about the rows it did not get
- fix(titan-notifications): deliver two options that were declared and dropped
- fix(prism): jest-dom 6.9.1 broke every rejection assertion in the package
- fix(omnitron): three silences that covered a second, different event
- fix(omnitron): a failed dump could still leave a file that looks like a backup
- fix(testing,titan-redis): the cluster tests could not pass as written
- fix(omnitron): three things quoting did not cover on the remote deploy path
- fix(titan): apply the RLS attribute mapping that was declared and never read
- fix(omnitron): let the infrastructure tuning block reach the container
- fix(omnitron): repair `node list`, and stop the fleet view freezing its own status
- fix(titan-redis): a connection string decides the connection, as documented
- fix(omnitron): implement four of the five guarantees sync.service promised
- fix(titan-redis): let a cluster client keep the retry strategy it was given
- fix(omnitron): make `backup schedule` mean what its name says
- fix(titan-events): export the services EventsService cannot be built without
- fix(omnitron): restore the reason on a failed exec, and type the xec payloads
- fix(omnitron): make DaemonStateStore.dispose() actually dispose
- fix(titan-database): a manager could not be reopened after closeAll
- fix(omnitron): read a timeout from the error's code, and only fall back to its text
- fix(titan): titan() could not start an application, and three empty tests said it could
- fix(titan): give the container a logger — lifecycle failures were silent
- fix(omnitron): a pipeline step that printed too much was reported as failed
- fix(omnitron): a failed database dump was recorded as a successful backup
- fix(netron-browser): a falsy token clears the session instead of faking one
- fix(omnitron): three controls in the console were reachable by mouse only
- fix(omnitron): the SSH check button announced itself as "button"
- fix(omnitron): form errors in the console were not announced to screen readers
- fix(omnitron): three destructive actions in the console asked nothing before doing it
- fix(omnitron): the console's tables can now say they could not load
- fix(titan-events): wire the logger through DI — 44 log calls were dead
- fix(titan): reject the inject tuple form at registration instead of at resolve
- fix(omnitron): one docker inspect for every container, not one per container
- fix(omnitron): the console kept polling from a hidden tab, and three pages polled twice
- fix(titan-pm,titan-events): a configured zero is an instruction, not a missing value
- fix(titan-telemetry-relay): an unreadable WAL directory is not an empty WAL
- fix(titan-pm): say whether the health probe timed out or the process was unreachable
- fix(omnitron): the traces page never worked, and the console said the daemon was down
- fix(titan-pm): a metrics sample that was never taken is not a sample of zero
- fix(titan): stop the one spec that used the stale copy of DockerTestManager
- fix(omnitron): the console listed no containers, and nothing said why
- fix(titan-pm): @HealthCheck wrote its metadata where nothing reads it
- fix(titan-lock): make redisClientName select the client, as it says it does
- fix(titan-metrics): use the configured flush and cleanup intervals
- fix(titan): the declared request-size option is the one that works now
- fix(titan-scheduler): use the persistence and metrics providers a caller supplies
- fix(omnitron): a failed metrics sample is not a reading of zero
- fix(netron-browser): honour autoAttach and retryStatusCodes; mark the rest as unimplemented
- fix(titan-pm): "I could not check" must not be reported as healthy
- fix(omnitron): stop the CLI reporting failure for work that is succeeding
- fix(titan-pm): a metrics failure is not a health failure, and recycling measures the real footprint
- fix(titan-pm): the pool auto-scaler compared bytes and CPU-seconds against percentages
- fix(omnitron): stop the janitor reaping pool workers, and the pools growing without bound
- fix(testing): waiting on a container without a healthcheck could never succeed
- fix(kb): keep chunk ranges inside the file, and give the package its first tests
- fix(titan-pm): do not publish a worker thread under the daemon's pid
- fix(titan-pm): stop promising an isolation boundary that does not exist
- fix(omnitron): carry app metrics through the project DTO to the console
- fix(titan-pm): make the src→dist worker redirect actually fire, and test a real spawn
- fix(titan-redis): bound the health probe, so one wedged client cannot freeze the rest
- fix(titan-database): survive a reconnect instead of dying with it
- fix(titan-notifications): three rotif defects that made the manager unusable at scale
- fix(netron-browser): run the shared middleware callers pass in, not a no-op
- fix(prism): the filter bar showed a search term it was no longer applying
- fix(prism): Breadcrumbs rendered any string as a link, scheme included
- fix(prism): AmountCell rounded financial amounts through a float
- fix(netron-browser): the auth error middleware never ran on the HTTP transport
- fix(console)!: session refresh never worked — the panel died an hour after sign-in
- fix(build): netron-browser and netron-react could not build on TypeScript 7
- fix(console): an expired session rendered a dashboard that lied
- fix(testing): scope Docker cleanup to the manager that created the resources
- fix(titan-pm): latency metrics were computed and thrown away
- fix(titan-scheduler): enforce maxConcurrent, and stop retries resurrecting a cancelled job
- fix(prism): a server-sent status of "constructor" crashed the page
- fix(prism): a double-click on a delete confirmation deleted twice
- fix(prism): money formatting rounded through a float, against its own promise
- fix(prism/field): a decimal could not be typed into Field.Number
- fix: satisfy TypeScript 7, and two real Node-isms it exposed in browser code
- fix(omnitron/console)!: the web panel called eight methods that never existed
- fix(titan): make reconnection actually reconnect, and observable when it can't
- fix(titan-auth): depend on reflect-metadata directly
- fix(titan): WebSocketTransport ignored a ws:// address in createServer
- fix(testing): scope the network-pool prune to test-owned networks
- fix(titan-auth): close a role-guard bypass and a tenant-isolation hole
- fix(titan-pm): use cross-platform `ps -eo etime` so discovery works on macOS
- fix(omnitron/infra)!: janitor force-disconnected nine RUNNING containers
- fix(omnitron/database)!: schema migrations never ran — one registry, one runner
- fix(titan-discovery): connect tests to the real test Redis and current service API
- fix(titan-database)!: P0 batch — advisory lock, lifecycle, schema isolation, savepoints, RLS decorators
- fix(omnitron/service): stop duplicating the daemon log into an unrotated file
- fix(omnitron): daemon died from log-collector buffer overflow — harden both
- fix(omnitron/registry): persist enabledStacks — boot-time stack resume never worked
- fix(omnitron/infra): detect + recreate network-detached containers
- fix(omnitron/backup): back up the running stack's real databases
- fix(omnitron/infra): recreate infra on config drift + pass through gateway env
- fix(omnitron/cli): reach daemon-own services via client.service(), not exec(__daemon__)
- fix: resolve the remaining dead/ignored config options across 3 packages
- fix(titan/logger): wire up the dead transport/processor/prettyPrint options
- fix(omnitron): trust OS-gated local unix socket for daemon CLI auth
- fix(netron): unexposeService releases child interfaces safely (NET-2)
- fix(errors): bound TitanError byCode statistics against arbitrary codes (XC-7)
- fix(scheduler): persistence failures surface via optional logger, not silent catch (SC-6)
- fix(scheduler): deleteJob — capture job id before registry removal so persistence delete fires (SC-11)
- fix(scheduler): guard persisted-job load against lost handlers (SC-2)
- fix(scheduler): single failure-counting path in metrics (SC-7)
- fix(scheduler): clear old interval/timeout handle on reschedule (SC-8)
- fix(scheduler): stop old cron task on reschedule + drop double-start (SC-5)
- fix(scheduler): atomic executor-owned preventOverlap gate (SC-4)
- fix(scheduler): derive real cron nextExecution via cron-parser (SC-3)
- fix(ratelimit): FixedWindow.reset() targets the window-suffixed key (RL-1)
- fix(netron): harden adapter disconnect→close reason coercion (WIRE-7)
- fix(netron/ws): config-keyed KeepAliveManager + unified cleanup (WIRE-12)
- fix(netron): await unexpose cascade in unexposeAllServices (NET-11)
- fix(titan): getAvailablePort() no-arg must return a unique OS-assigned port (XC-12 regression)
- fix(netron): jitter BaseConnection reconnect backoff to avoid thundering herd (WIRE-4)
- fix(nexus): isConstructor returns a strict boolean (NX-13)
- fix(netron-react): structural sharing on useQuery resync (NR-4)
- fix(netron-react): stabilize useQuery fetchData across status changes (NR-5)
- fix(netron-react): useQueries refetch returns fresh result, not stale snapshot (NR-6)
- fix(nexus): clearCache() also clears in-flight pending promises (NX-16)
- fix(nexus): emit ContainerDisposing so onDispose hooks fire (NX-6)
- fix(netron-browser): per-request AbortController in HttpConnection (NB-11)
- fix(netron): await peer.disconnect() in Netron.disconnect (NET-9)
- fix(netron): secure-by-default trustProxy in HTTP rate limiter (RL-5)
- fix(notifications): enforce all rate-limit tiers in in-memory fallback (NT-6)
- fix(notifications): revive dead event emitter (NT-1) + in-app channel redis (NT-2)
- fix(netron-react): bundle cleanups NR-10/12/14
- fix(netron-react): namespace infinite-query cache entries (NR-3b)
- fix(notifications): route Redis through titan-redis DI (NT-4) + type Nexus optional-inject
- fix(titan): XC-3 valid httpStatus for custom codes + XC-12 getAvailablePort honors startPort
- fix(titan-ratelimit): RL-3c — atomic token-bucket refill+consume (+RL-2)
- fix(titan-ratelimit): RL-3b — atomic sliding-window check+consume
- fix(netron-browser+titan): NB-5 — gate retries to idempotent RPCs
- fix(netron-browser): NB-4 auto-reconnect + NB-6 401 refresh/retry
- fix(netron-browser): NB-7 — read bearer token from canonical accessToken field
- fix(titan-ratelimit): RL-atomicity — atomic checkAndConsume for fixed-window
- fix(netron-react): NR-13 — { stale } filter respects per-query staleTime
- fix(netron-react): NR-3 — cache RAW data, project select() per-observer
- fix(netron-react): NR-2 — lazy self-stopping QueryCache GC (release blocker)
- fix(titan/netron): SEC-5 — per-peer refcounting for unref_service (eviction-DoS)
- fix(titan/netron): WIRE-11 final-chunk-error hang + unexposeService await cascade
- fix(titan/netron): NET-14 — restrict wire CALLs to the @Public method surface
- fix(titan/netron): SEC-2 opt-in default-deny authorization
- fix(titan-events): real node-cron for scheduled events (EV-1)
- fix(netron): uniform NOT_FOUND on query_interface denials (SEC-6)
- fix(netron-react): AuthProvider.login delegates to onLogin (NR-9)
- fix(netron-browser): BackendClient forwards transport lifecycle events (NB-8)
- fix(netron-browser): core-task constants must be bare server names (NB-2)
- fix(netron): correct releaseInterface child recursion (NET-2)
- fix(netron): single guarded teardown for WritableStream (WIRE-11)
- fix(netron): gate stream cap BEFORE allocation in handlePacket (WIRE-10)
- fix(netron): eager synchronous StreamReference registration (WIRE-13)
- fix(netron): decodePacket robustness — wrap all reads + reject trailing bytes (WIRE-6)
- fix(titan-ratelimit): token-bucket peek off-by-one + first algorithm test suite (RL)
- fix(titan-events): inject the logger into event services (EV-2)
- fix(titan-cache): single-flight stampede protection in @Cacheable (CA-1)
- fix(titan-lock): auto-renew watchdog in withLock to preserve mutual exclusion (LK-1)
- fix(netron-browser): secure-by-default token storage — MemoryTokenStorage (NB-3)
- fix(titan-scheduler): fail fast on unimplemented distributed mode (SC-1 hazard)
- fix(titan-telemetry-relay): truncate WAL on successful forward (TR-1)
- fix(titan-discovery,titan-health): namespace DI tokens to prevent global-registry collisions (DI-1)
- fix(titan-notifications): constant-time webhook signature comparison (NT-3)
- fix(netron-browser): suppress error stack traces on the wire by default (NB-1)
- fix(titan/netron): cap declared packet length at the TCP/Unix framing layer (WIRE-1 DoS)
- fix(titan/netron): query_interface returns a real Definition instance (NET-1)
- fix(titan/netron,netron-browser): preserve TitanError subclass fields over the wire (XC-1)
- fix(titan/netron): enforce @Public auth on all wire transports (SEC-1)
- fix(prism): content renderer — router-aware links + table tbody + SSR-safe selectors
- fix(prism/DocSidebar): wrap-2-lines + tooltip-on-overflow for long labels
- fix(prism/header): hysteresis on scroll-offset hook to stop header blink
- fix(titan-database): defensive diagnostic on executor shape (T#84)
- fix(titan-pm): exponential backoff on auto-scale failures (T#80)
- fix(omnitron/logs): probe project-mode + standalone-dir layouts in file-fallback (T#76)
- fix(netron-http): unconditional 5xx logging — close the silent-500 blackhole (T#70)
- fix(prism/nav-section): tighten gap between section title and previous item
- fix(titan/rls-bridge): propagate isServiceRole from AuthContext.metadata to RLSAuthContext.isSystem
- fix(titan-pm): parent-death watchdog in fork-workers + post-SIGKILL liveness verify (T#65)
- fix(omnitron): cold-start orphan reap on every boot path (T#63)
- fix(titan-pm): suppress crash-driven restarts during sibling escalation (T#62)
- fix(omnitron): crashed cool-down + realtime apps page + WS refcount
- fix(omnitron,titan-pm): P0 security + lifecycle hardening pass
- fix(titan-auth,titan/netron): propagate JWT claims through AuthContext
- fix(omnitron-orchestrator): auto-promote bare entry.name to project/stack/name
- fix(netron-browser/csrf): unwrap quote-wrapped cookie values (T#375)
- fix(titan-auth-sec): refuse non-Secure cookies in production (T#365)
- fix(netron+auth-sec): clear-then-set csrf cookie on issue() (T#176-sec)
- fix(prism/content-renderer): render JSON-stringified TipTap docs instead of printing the raw JSON
- fix(prism/sidenav): symmetric divider spacing in collapsed sidebar
- fix(prism/emoji-picker): scroll-spy, unbroken search outline, full i18n
- fix(prism/toggle-button): use currentColor on selected border, drop hard-coded primary
- fix(workspace): dedupe react / react-router across packages to defuse Router-context split
- fix(prism,omnitron/webapp): externalize react-router + bump webapp to MUI 9
- fix(prism/editor): floating Material labels in Insert-Link / Insert-Image dialogs

### 📝 Other Changes

- test(titan/netron): a refusal measured by a word in its sentence
- test(omnitron): a gateway recreated for every build, and the swap that ends it
- wip(omnitron): serve the portal through a per-stack link, not a new mount
- ci(omni): what the first run that reached a check had to say
- ci(omni): a gate that never opened, and the red waiting behind it
- test(titan-redis,titan-notifications): nine budgets that capped the wait for the infrastructure they start
- test(titan-database): eight per-case budgets that shrank what the config already allowed
- test(omnitron): the migration court's node answers with the release's omni
- docs(omnitron): a docblock that named the owner's pronoun
- test(testing): three docker specs that measured the machine
- test(omnitron): a suite that waited four minutes for a daemon nobody started
- test(omnitron): a court that expired on a date
- test(prism): a court tsc could not read
- test(omnitron): a failed start judged against the reader deployments() now uses
- test(omnitron): a stop court that rendered a page the router never shows
- test(omnitron): a court that stopped counting at the first parenthesis
- refactor(omnitron): a factory that passed its arguments by position
- perf(omnitron): a node read its whole buffer twice a minute to know its size
- style(prism): nine lint errors the first measurement never saw, and one red typecheck
- style(omnitron): twenty-seven lint errors, each read, one of them a latent defect
- style(netron-protocol, netron-browser, kb): four lint errors, each read, none a defect
- test(omnitron): pin what makes the startup race cheap
- test(omnitron): an absent database is not a defect, and a silent skip is worse
- test(omnitron): a source assertion that got stricter when the code was explained
- refactor(omnitron): one bundle of omnitron itself, for both ways to upgrade
- ci(omni): this repository had no workflows at all
- test(omnitron): four red tests, three pinning behaviour their own commits replaced
- Revert "fix(titan/netron): a call that arrived with too few arguments answered 500"
- test(netron-browser): the integration suite could not be run, by three separate mechanisms
- test(titan-pm): exercise the kill escalation instead of naming it
- chore(titan/netron): export CorsOptions, the type `TransportOptions.cors` now names
- test(titan-database): one branch of the permanence classifier was never exercised
- test(titan-redis): a spec defaulted to 6379 and walked past its own setup
- chore(packages): drop eight dependencies nothing imports, and teach the scan why
- test(titan-health): an uptime assertion sat on the boundary between two clocks
- perf(titan-metrics): the buffer cap cost 132µs a record, exactly when it engaged
- test(omnitron): the rotated log's privacy is checked on the file, and in the window
- docs(omnitron): name the startup budget an app gets when it declares none
- docs(titan-pm): record the baseline the timeout fix will be verified against
- docs(omnitron): measure the topology-timeout fix after the fact, not only before
- test(netron-browser): pin the wire against titan, not just the shape of the copy
- refactor(titan-pm): drop nine decorators that record a promise and enforce nothing
- test(titan-lock): the suite produced no result at all, because it waited on a Redis that was not there
- test: the suites' Redis discovery pointed at nothing, and the obvious fix pointed it at the live stand
- test(titan-redis): the test helper resolved a Redis through a global setup the package never registered
- build(scripts): scan for metadata nothing reads, and answer what it found
- refactor(netron/auth): one case-insensitive header reader, not three
- build(scripts): port the stub-that-reports-success scan to omni, and fix what it got wrong here
- build(scripts): bring two downstream scanners over to omni, with triage for this tree
- refactor(titan-database): delete the table-plugin registry — it was a second, losing delivery path
- docs(lint): record the async-audit baseline after the omni sweep
- refactor(console): two pages pulled the stack context and scoped nothing by it
- build(kb): six files, 887 lines, were in no tsconfig project — so neither lint nor typecheck ever read them
- build(lint): `npm run lint` crashed on its own repo, which is why 153 problems accumulated
- chore(scripts): the reachability check guessed source paths; make it read the exports map
- refactor(netron-http-core): eight debug lines said the same thing eight ways
- refactor(omnitron): a `var` hoisted out of try/catch says less than a `let` above it
- refactor(omnitron/console): Alert comes from the design system, with every close button kept
- build(lint): the console was never linted — the glob said `web`, the directory is `webapp`
- style(omnitron/console): the sidebar drew two weights of the same icon
- refactor(omnitron/console): every Skeleton now comes from the design system
- refactor(omnitron/console): the console kept its own copy of prism's command palette
- test(titan): a provider cycle inside a module cycle must fail, not wait
- docs(netron/auth): say how roles, permissions and scopes combine
- docs(omnitron): the migrations registry cited a test by the wrong name
- test(titan/netron): record what the property hole actually reached on a live stand
- build(lint): give typescript-eslint its own TypeScript 6, so lint runs again
- build: drop the flat typescript override, which is what actually blocked lint
- test(titan/netron): pin the status code across the wire AND the normalisation that follows it
- test(prism): the sanitiser's fixtures have to look like secrets, so a scanner flagged them
- test(prism): the snackbar severity tests asserted a class MUI no longer emits
- docs(gitignore): the Playwright rules were untrue about a path each, from the commit that wrote them
- refactor(titan): two import cycles held open by a convenience and an erasable import
- build: untrack the Playwright report, which .gitignore has claimed to exclude since it was written
- docs(eslint): record that lint has not run since the TypeScript 7 upgrade
- build(titan): stop tracking a Playwright report the repo already says it ignores
- build: stop tracking a Playwright artifact that claimed the e2e suite passed
- docs(omnitron/test): correct the mechanism claimed for the `ps` slowdown
- build(prism): the coverage thresholds were never run, and were untrue
- refactor(omnitron): move the daemon's boot-config fallback where it can be tested
- test(omnitron): a skip reason may not hedge about what the run did
- docs(prism): 279 of 314 @module tags named an import path that does not exist
- docs(netron-react,titan-telemetry-relay): say where the swallowed error actually surfaces
- test(titan-pm): two tests asserted things concurrency and a clock do not provide
- test(titan-database): a container hook shorter than the wait it performs, and a teardown that assumed it worked
- test(titan/netron/auth): two security tests measured a clock; both now measure the property
- test(titan/netron): stop eight specs guessing a listen port
- test(omnitron): three assertions compared a constant with itself
- test(titan/netron/auth): assert that the ACL check short-circuits, instead of timing it
- test(omnitron): the lockout-escalation test could not see escalation
- perf(titan-events): persist transform output between runs
- test(netron-browser): mock WebSocket timers outlived the environment they were created in
- test(titan-redis): the custom-key lock test raced its own assertion
- perf(kb): the default embedding provider sent one HTTP request per symbol, and symbols were written twice
- perf(titan-pm): discovery forked `ps` once per process on the host, not once per match
- docs(titan/netron): the OpenAPI summary chain reads two fields that never exist
- docs(titan-health,titan-metrics): write down what these services answer without credentials
- build(console): resolve vite's paths from the config, not from the caller
- docs(titan/netron): the HTTP protocol has no `version` and no `timestamp`
- docs(titan): `@Public({ transports })` tags a method, it does not restrict it
- build(packages): typecheck the tests too, and fix what that found
- build(packages): give seven packages the typecheck script turbo was looking for
- test(titan/netron): give the httpClient mock the surface it replaces
- build(turbo): declare `test` as producing no outputs
- docs(titan/netron,netron-browser): write down two contracts that consumers were guessing at
- test(omnitron): a bound asserted against its own constant is not a bound
- docs(titan-pm): say the six enterprise options are absent where they are configured
- docs(kb,eventemitter,testing,netron-react): finish the dead-option sweep
- docs(eventemitter,netron-react,netron-browser): mark three surfaces that describe features nobody built
- test(titan/nexus): make the PerformanceTimer tests measure the timer, not the machine
- test(titan/netron/auth): assert the behaviour these tests are named for, not a stopwatch
- test(titan-health): stop the indicator mocks spending the latency budget nobody asked for
- test(titan,titan-cache): delete a placeholder and give an export test something to assert
- docs(titan-auth): say why a missing `role` claim is defaulted rather than rejected
- docs(netron-browser): enableHealthChecks buys observability, not failover
- docs(titan/validation): say what the duplicate ValidationError actually costs
- Revert "build(common): declare the testing package it imports"
- test(prism): pin which navigation entry lights up
- build(common): declare the testing package it imports
- docs(titan-database,titan-events): mark two shadow types that shadow the working ones
- chore(titan,common): refresh the Deno lockfiles
- test(titan-events): test @EmitEvent instead of emitting the event for it
- test(titan/logger): wait for the log line instead of for 10 ms
- docs(packages): mark four config options that nothing reads
- test(cuid): give the scaling benchmark a budget matching its own work
- test(omnitron): a missing export would have left three tests green and empty
- test(titan-discovery): cover the module's wiring instead of skipping it
- test(titan-events): a skip that blamed the runner, and a test that pinned prose
- test(omnitron): pin the console's RPC surface to what the daemon exposes
- test: three more suites that reported green without running
- docs(titan-database): name the config that is read and the config that is not
- perf(titan): look an ACL up instead of scanning every one
- test(omnitron): pin the join between a declared role and the thing that checks it
- docs(titan-pm): say that this RateLimit records and the other one enforces
- test(titan): best-of-three for the synchronous HTTP benchmarks too
- test(titan-notifications): pin the group-name composition
- build: give turbo a typecheck task, so the twenty that declare one can run
- perf(titan): an ACL check no longer scans the permission list per permission
- chore(omnitron): remove the gateway generator — unreachable, and wrong if reached
- test(titan): take the best of three where the budget already does
- docs(titan-pm): name the option that works next to the one that does nothing
- test(omnitron): stop the file-watcher seam test from measuring the machine
- test(titan): the last two assertion-free tests in the zone
- test(titan): three more tests that measured the clock, or nothing at all
- build: make `turbo test` build a package before testing against it
- test(omnitron): catch an import the repository does not have
- test(omnitron): cover the console's backend-status and status-colour rules
- test(omnitron): pin doctor remedies to commands the CLI actually has
- test(titan): give the two type-only error tests something that runs
- test(omnitron): pin the five event names that cross into titan-pm
- test(titan): two more tests that named a property and checked none of it
- test(omnitron): remove tests for code that no longer exists, restore one that does
- test: replace six more "should not throw" tests with real observations
- test(titan-discovery): test address detection instead of announcing a skip
- test(titan): test that policies evaluate in parallel, not that they race
- test: give four assertion-free tests something to check
- test(titan-pm): make worker:spawned observable instead of awaited
- test(titan-notifications): assert what happens to an unparseable message
- test(omnitron): pin the account-lockout schedule, and verify it against the running daemon
- test(omnitron): check that every factory provider gets the tokens it takes
- test(titan-pm): delete tests for source that never existed, salvage the rest
- test(titan): stop assertions escaping the promise in timing tests
- test(titan-redis): replace an unrunnable spec with real-Redis coverage
- test(titan-discovery): make the own-event filter observable
- refactor(omnitron): every polling loop in the console now shares one implementation
- test(titan): replace four tests that could not fail with what they were measuring
- refactor(omnitron): finish removing the pattern that hid the traces failure
- test(titan-pm): carry a call over each transport, with a process on the far end
- test(omnitron): first tests for the console, and stop it reading zero as "unknown"
- test(titan): give the leak regression a positive path, and derive the scaling bound
- docs: mark the last of the declared-but-unread options across five packages
- test(titan-notifications): wait for the event, not for a guess at how long it takes
- docs(titan-database,titan-notifications): mark the option groups nothing reads
- docs(titan-cache): mark the options that are declared, documented and never read
- test(titan-pm): stop three suites from claiming coverage they do not have
- test(titan): assert what the test container guarantees about memory, not what V8 does
- test(titan-pm): adopt the http-cluster spec and correct what it claims to cover
- test(titan,titan-discovery): retire specs for removed APIs, cover the real path instead
- test(titan-redis): stop configuring a keyPrefix the module does not have
- test(titan-notifications): restore the comprehensive suite and stop asserting on sleeps
- test(prism): cover the alert and search primitives
- test(prism): cover AdminDataTable, and refuse a positional selection silently
- refactor(omnitron/dto): every RPC contract is now typed — none left as `any`
- test: fix three assertions that vitest 5 exposed as never having run
- chore(deps)!: vitest 5 across the workspace
- test(titan-notifications): give each vitest worker its own Redis database
- test: remove two more assertions that depended on luck rather than behaviour
- test(titan-pm): give the remaining assertion-free tests something to assert
- test: replace wall-clock assertions with properties that survive a busy machine
- chore(titan): drop @babel/core and @babel/preset-env — nothing uses them
- chore(deps)!: better-sqlite3 13, @testing-library/jest-dom 7
- test(titan-lock): exercise the distributed lock against a real Redis
- test(titan-notifications): fix the migrated rotif suite — none of it was the engine
- chore(omnitron): drop two dependencies nothing imports
- chore(deps)!: majors confined to this zone — commander 15, apexcharts 7, maplibre 6
- chore(deps)!: TypeScript 7 — one compiler for the whole workspace
- chore(deps): minor/patch wave — ~110 packages, React 19.2.8, MUI 9.4
- refactor(omnitron/dto): typed contracts for pipelines, traces and system info
- test(titan-notifications): migrate the rotif suite from titan (as-is)
- test(titan): stop guessing HTTP ports in the server specs
- chore(titan): delete the hand-written @kysera mocks
- chore(titan): delete test trees for modules that were extracted to packages
- test(titan): repair and re-enable the wheel-timer suite
- test(titan): run the Netron auth tests against the real @kysera/rls
- test(titan): restore the Netron transport suite (1256 tests, was 0)
- test: stop disabling integration suites in CI
- refactor(omnitron/dto): DTO barrier leaked the server into the webapp build
- test(omnitron/watcher): the "must not restart" cases were passing vacuously
- docs(titan-database): record positional-DI fragility evidence in plan §4
- refactor(titan-database): delegate connection retry to @kysera/infra withRetry
- chore(titan-database): remove dead module-logger provider, stale src/README, sqlite test litter
- refactor(titan-database)!: timestamp injection is per-repo opt-in via @Timestamps
- chore(deps): bump @kysera/* to ^0.9.0, kysely to ^0.29.4 across the workspace
- docs(titan-database): §1 implementer notes — verified DI wiring facts for TAR plugin chain
- docs(titan-database): fold main-app audit into stack normalization plan
- docs(titan-database): audit addendum — live-reproduced criticals
- docs(titan-database): database stack normalization plan (2026-08-01 audit)
- docs(audit): backlog-staleness verification — ~11 open-marked items confirmed already-done; only NET-2 was real (fixed); accurate remaining = strategic/infra/high-risk
- docs(netron): NET-2 done (unexposeService snapshot+await+shared-set)
- docs(netron): NET-3 reconnect-backoff done (3rd site); PeerConnector extraction gated→deferred (high-risk hot path)
- refactor(netron): connect() reconnect delay uses shared computeBackoff (RESILIENCE-UNIFY)
- docs(resilience): HeartbeatMonitor/PeriodicProbe done (netron); RESILIENCE-UNIFY substantively complete
- docs(netron): NET-5 investigated → backed out (4 marshaling pipelines are context-divergent, not unifiable; shared stream part already centralized)
- docs(resilience): cross-package backoff investigated — titan-database migrated, rest are regression-traps (left)
- refactor(database): connection-retry backoff uses shared computeBackoff (RESILIENCE-UNIFY)
- docs(http-core): incr 3 done (query-builder/proxy/request-types); SHARED-HTTP-CORE live scope complete; request-batcher dead-in-both
- docs(http-core): SHARED-HTTP-CORE incr 2 (retry-manager) done; query-builder/proxy need shared-types step
- docs(http-core): SHARED-HTTP-CORE incr 1 (cache-manager) done; package created
- docs(resilience): auth CircuitBreaker unified onto canonical; only public errors CB remains (strategic)
- refactor(resilience): unify auth CircuitBreaker onto canonical (RESILIENCE-UNIFY)
- docs(nexus): NX-9 largely done — ContainerStore injected into all 4 resolution services
- refactor(nexus): AsyncResolutionService reads from ContainerStore (NX-9 incr 5)
- refactor(nexus): ResolutionService reads from ContainerStore (NX-9 incr 4)
- refactor(nexus): FactoryService reads resolve from ContainerStore (NX-9 incr 3)
- refactor(nexus): move createInstance hook onto ContainerStore (NX-9 incr 2)
- docs(nexus): NX-9 increment 1 done (ContainerStore → ScopingService)
- refactor(nexus): inject ContainerStore into ScopingService (NX-9 incr 1)
- docs(bundle): NR-9 done; NB-12 is feature-incomplete (conditional revalidation), deferred
- docs(bundle): XC-3/XC-7/NR-13 done (error httpStatus + byCode bound + stale-filter)
- docs(netron): NET-3 increment 2 done (transport config → registry)
- refactor(netron): consolidate transport config into TransportRegistry (NET-3 incr 2)
- docs(scheduler): SC-6 + SC-11 done (8 concrete fixes); SC-9/10 wontfix; SC-1-full carved out as feature
- docs(scheduler): SC-2/3/4/5/7/8 done; SC-1 partial (fail-fast); SC-1-full/SC-6/SC-9/10 remain
- test(netron-protocol): comprehensive coverage for the shared TitanError + Packet
- test(netron-browser): cross-impl wire round-trip for shared TitanError (SHARED-PROTO incr 8)
- docs(resilience): netron backoff/reconnect slice done (delegates to computeBackoff); cross-pkg backoff + CBs + heartbeat remain
- refactor(titan): netron reconnect backoff delegates to computeBackoff (RESILIENCE-UNIFY)
- docs(shared-proto): incr 9 Packet class shared (codec core done); serializer/StreamReference remain (env-specific)
- refactor(netron-protocol): share the Packet wire-frame class (SHARED-PROTO incr 9)
- test(netron-browser): cross-impl wire round-trip for shared Definition/Reference (SHARED-PROTO)
- docs(shared-proto): incr 8 TitanError class merged (XC-2 core done); factories/subclasses divergent (per-package)
- refactor(netron-protocol): merge the TitanError class hierarchy (SHARED-PROTO incr 8, XC-2)
- docs(shared-proto): incr 7 — full error-code module shared (XC-2 wire contract done); TitanError class = divergent sub-EPIC
- refactor(netron-protocol): share the full error-code module (SHARED-PROTO incr 7, XC-2)
- docs(shared-proto): incr 6 (error taxonomy) done; Packet/serializer codec confirmed divergent sub-EPIC
- refactor(netron-protocol): share the wire error taxonomy (SHARED-PROTO incr 6, XC-2 partial)
- docs(shared-proto): incr 4-5 done (Definition/types/Reference); StreamReference divergent (skip); error-system + codec scoped as sub-EPICs
- refactor(netron-protocol): share Reference (SHARED-PROTO incr 5)
- refactor(netron-protocol): share Definition + service-metadata shape types (SHARED-PROTO incr 4)
- docs(audit): SHARED-PROTO incr 3 (uuid) done; Definition unit de-risked + next-steps documented
- refactor(netron-protocol): share the UUIDv7 generator (SHARED-PROTO incr 3)
- refactor(netron-protocol): share packet wire types (SHARED-PROTO incr 2)
- refactor(netron-browser): consume Uid + MAX_UID_VALUE from netron-protocol (SHARED-PROTO incr 1c)
- refactor(titan): consume Uid + MAX_UID_VALUE from netron-protocol (SHARED-PROTO incr 1b)
- test(netron-react): cover SubscriptionManager (NR-8)
- test(ratelimit): lock MemoryRateLimitStorage TTL/expiry semantics (RL-1)
- refactor(titan): collapse dual shutdown engines to one; resolve APP-1/2/3
- refactor(netron): extract SpecialEventBuffer from Netron god object (NET-3, incr 1)
- docs(audit): WIRE-1 verified already-fixed (stale entry); WIRE-2 downgraded (dead reorder, moot on ordered transports)
- refactor(netron-react): delete dead unexported state/ module (NR-7)
- refactor(nexus): extract live dependency-graph, delete dead DevTools debugger (NX-5 done)
- refactor(nexus): delete dead experimental tracing module (NX-5, cont.)
- refactor(nexus): delete dead experimental mesh module (NX-5, partial)
- refactor(nexus): de-duplicate the Middleware interface (NX-12)
- refactor(errors): consolidate per-code metadata into one ERROR_METADATA table (ERROR-TABLE)
- docs(audit): WIRE-5 investigated — practically unreachable, deliberate T#48 trade-off (epic-level framing fix)
- docs(audit): record investigations — NB-10 (not a bug), SC-3/SC-4 (scheduler EPIC scope)
- refactor(netron): rename RemotePeer.refService to registerRemoteDefinition (NET-4)
- docs(audit): record 2026-06-13 session (NT-4, RD-1, NR-3b, NR-10/12/14, NT-1/2/6, RL-5)
- refactor(titan-redis): remove deprecated up/down health indicator (RD-1)
- docs(audit): U-P3 portal-seed env-creds done (downstream 54e2d31); @Service-naming deferred (wire-contract)
- docs(audit): 2026-06-12 session log — closed SEC-2/5, NET-14, WIRE-11, NR-2/3/13, RL-atomicity, NB-4/5/6/7
- docs(audit): APP-3 — record why naive EventBus.clear() teardown is wrong
- test(nexus): pin provider scope default = Singleton (NX-1)
- docs(audit): U-P2 complete — health assessed (substrate unified, adapters legitimately vary); unification arc landed
- docs(audit): U-P2 optional-deps confirmed used (keep); health factory is the last piece
- docs(audit): U-P2 metrics assessed — already unified, factory rejected as over-abstraction
- docs(audit): U-P2 storage auth-shim removal done; metrics + health remain
- docs(audit): U-P2 investigation — health is thin titan-health adapter (contract-sensitive); plan recorded
- docs(audit): U-P0 + U-P1 complete; cookie-mode __Host- hardening — session progress
- docs(audit): wireNetronAuth scoping (two-hook, security-critical) + remaining unification plan
- docs(audit): U-P1 complete — all 6 backends unified on @acme/titan-kit + config-bug fix
- docs(audit): U-P1 divergence map + config-path-bug finding across backends
- docs(audit): U-P1 part 1 done — @acme/titan-kit + main migrated & verified
- docs(audit): U-P1 titan-kit design + verified framework→backends propagation
- docs(audit): record unified-architecture north star + Phase 3 plan
- test(titan/netron): register declared policies in full-auth-flow (SEC-1 follow-up)
- chore(scripts): one-command rebuild + redeploy of downstream backends (T#82)
- refactor(omnitron): @Injectable migration for config-bearing services (T-2 part 2)
- refactor(omnitron): @Injectable + @Inject migration for simple-deps services
- refactor(omnitron): centralise ~ expansion via expandPath() helper
- perf(netron-browser): full jitter backoff per AWS Brooker 2015
- perf(omnitron): parallelize stack-start apps + infra reconcile
- docs+test(auth-sec): T#176 quickstart, changelog, CSRF/Origin telemetry, cookie attr + kid-rotation integration tests
- chore(prism/emoji-picker): drop unused skin variants from dataset
- refactor: enum → const-object across omni packages (TS team guidance)
- refactor: close out residual deprecated patterns from monorepo audit
- refactor(prism): clear remaining MUI v9 type drift + jsdoc modernisation
- refactor(prism): MUI v9 + React 19 modernisation pass
- chore: normalise project-agnostic phrasing in code comments

### ✨ Features

- feat(netron+auth): T#176 pluggable token transport — Bearer (default, unchanged) /
  Cookie (HttpOnly + CSRF double-submit) / Composite (cookie preferred, bearer fallback
  for S2S). Service code is transport-agnostic — `issueTokens()` / `clearTokens()` are
  thin facades over an AsyncLocalStorage frame; the configured `ITokenTransport`
  decides whether the JWT rides in `Authorization` or in a `Set-Cookie`. Apps swap
  modes via the `AUTH_TRANSPORT` env var; downstream consumers (omnitron-webapp, etc.)
  continue to work unmodified in Bearer mode.
- feat(netron/auth): `createCsrfMiddleware` — server-side double-submit verifier for
  cookie-mode deployments. Bypasses bearer-only traffic and a configurable exempt list
  (signin / refresh / verifyMfa) where no CSRF cookie exists yet.
- feat(netron/auth): `createOriginMiddleware` — defense-in-depth HTTP Origin check
  paired with the WS-upgrade Origin handler. Together they pin cookie-authenticated
  RPC traffic to the deployment's allowed-origins whitelist.
- feat(netron-browser): `CookieClientTokenTransport`, `HybridClientTokenTransport`, and
  `createCsrfMiddleware` for the client side. The `AuthenticationClient` gains a
  `tokenless` mode that uses the server's `whoami` probe instead of reading a JWT from
  local storage.

### 🛡️ Security

- fix(titan-auth-sec): refuse non-Secure cookies in production (`createOmniCookieTransport`
  throws at boot rather than silently emit cookies an on-path attacker could steal).
- fix(netron+auth-sec): clear-then-set CSRF cookie on every issue() — defends against
  session-fixation-style pre-signin cookie planting.
- fix(prism+netron-auth): XSS hardening pass on TipTap renderer (sanitizeHref for
  link/image, sanitizeEmbedSrc for youtube iframes, removed user-controllable
  `attrs.html` CodeBlock injection) and markdown renderer (added `rehype-sanitize`
  with a tight schema that preserves spoilers + hljs while stripping every other
  raw-HTML node `rehype-raw` would otherwise pass through).

### 🔧 Fixes

- fix(netron-browser/csrf): unwrap quote-wrapped cookie values per RFC 6265 §5.2 so
  the X-CSRF-Token header carries the byte sequence the server signed.


## [0.2.0] - 2026-05-16

### ✨ Features

- feat(prism/theme): add missing component overrides (AlertTitle, List, ListItemText, CircularProgress)
- feat(prism/tabs): action slot mirroring breadcrumbs
- feat(titan-cache,titan-pm): getOrSet + bounded maps + pool listener safety + PID liveness sweep
- feat(titan): shared computeBackoff + isProcessAlive helpers; suppress pool health-check spam
- feat(titan): FailureTracker primitive + wire into titan-lock to kill log spam
- feat(prism): CountrySelect + FlagIcon — asset-free country picker
- feat(prism): canonical BTC/XMR amount formatter
- feat(prism/FilterToolbar): i18n-able reset + results count
- feat(prism): platform toast-dedup wrapper + date-picker i18n hooks
- feat(prism/nav-card): NavCardGrid — canonical nav-tile container
- feat(prism/nav-card): orientation prop for narrow grids
- feat(prism): NavCard horizontal nav tile for admin dashboards
- feat(prism): FormAlert primitive for in-dialog form errors
- feat(titan-auth): cnf.fp confirmation claim in shared-session preset
- feat(titan-auth): kid-based JWT key rotation in JWTService
- feat(titan-auth): preset/shared-session — JWT+session-registry factory
- feat(prism): TagCloud — generic discovery visualisation
- feat(prism): controlled selection on AdminDataTable
- feat(titan): expose ./netron/service-descriptor as a leaf-level subpath
- feat(titan,titan-database,titan-events): observability + medium hardening
- feat(titan-pm,omnitron): supervisor + container self-healing
- feat(titan/netron): in-flight RPC resilience + auto-heal pool
- feat(titan,omnitron): unify operational-error policy across the stack
- feat(omnitron,titan): module health, offline UX, pipeline conditions
- feat(titan,omnitron): C11 — DI dependency graph CLI (omnitron inspect <app> --graph)
- feat(omnitron): C12 — production bundle portability (strip dev-machine paths)
- feat(omnitron): C10 — Prometheus /metrics endpoint with operational signals
- feat(titan-database): B7 — hardened migration runner with advisory lock + checksums
- feat(omnitron): B8 — esbuild watch self-heals on stale metafile
- feat(titan,omnitron): B6 — ServiceDescriptor + janitor grace period
- feat(titan): B5 — ResilientHandle<T> for cached external resources
- feat(omnitron): A4 — strict infra healthchecks (PONG-required, SELECT-1)
- feat(omnitron): A3 — unify stack vs. non-stack app naming model
- feat(omnitron): A2 — orphan-process janitor reaps leaked fork-workers
- feat(titan,titan-pm): A1 — LifecycleController with hard exit guarantee
- feat(prism): TipTapRenderer — admonitions, tabs, kbd/internalLink marks, code-block enhancements
- feat(prism): CommandPalette — keyboard-driven action launcher
- feat(prism): VirtualList primitive for windowed lists
- feat(prism): CountdownRing for time-limited UI artifacts + hasKeys fix
- feat(netron-browser): opt-in WebSocket service discovery via query_interface
- feat(titan/nexus): wire up decorator-driven DI features end to end
- feat(omnitron): tor preset for hidden-service-only operation
- feat(omnitron,titan): industrial-grade reliability and DX improvements
- feat(titan-database): deep audit — security, performance, and full kysera integration

### 🐛 Bug Fixes

- fix(prism/content): make ordered-list markers actually render
- fix(prism/toggle-button-group): selected state propagates to left edge
- fix(prism/toggle-button-group): match sibling-border colour to divider
- fix(prism/textfield): pin multiline inner padding via ownerState
- fix(prism/tabs): drop bottom divider from action-slot wrapper
- fix(titan-cache,titan-scheduler): close L2-adapter leak, drop `as any` casts, surface swallowed onError handler failures
- fix(titan-pm): wire WorkerHandle exit events into the supervisor crash chain
- fix(prism/textfield): multiline outlined input opens flush with top border
- fix(netron-browser): preserve upstream HTTP status as error code
- fix(prism/nav-card): elevated bg + text-derived border on dark themes
- fix(prism/nav-card): elevated bg so cards pop against dark page
- fix(prism/nav-card): suppress theme box-shadow on outlined cards
- fix(omnitron): align JWT secret across AuthService + TitanAuthModule
- fix(omnitron,titan-pm): report pool-managed topology as online in list/getInfo
- fix(prism/empty-content): vertically center against the main content area
- fix(omnitron/orchestrator): self-heal on missing bundle at restart
- fix(netron-react): two TS errors in middleware + registry
- fix(prism/navigation-progress): complete bar on search-param changes
- fix(omnitron/dev): break self-perpetuating restart loop
- fix(titan-metrics): unified recordTyped — registry/storage dedup (T#74)
- fix(omnitron/infrastructure): dedupe app container declarations (T#76)
- fix(omnitron/infrastructure): periodic phantom-endpoint janitor (T#75)
- fix(titan-telemetry-relay): async WAL writes + streaming replay (T#69)
- fix(titan-metrics): bounded retry buffer on flush failure (T#68)
- fix(titan/logger): wrap multistream destinations in async forwarders (T#67)
- fix(titan/logger): async stdout destination + flush hook (T#66)
- fix(omnitron/observability): metrics endpoint auth + secure bind (T#65)
- fix(titan-metrics): honour multi-value name/app filters in PG/SQLite (T#64)
- fix(titan-metrics): normalise daemon-scope samples (T#63)
- fix(titan-metrics): lock histogram bucket normalisation + cumulative semantics (T#62)
- fix(titan-pm): per-child shutdown deadline on supervisor (T#61)
- fix(omnitron/infrastructure): don't race Docker's restart cycle (T#58)
- fix(omnitron/orchestrator): per-name lock on startApp (T#57)
- fix(omnitron/daemon): detect PID reuse via argv signature (T#56)
- fix(omnitron/daemon): atomic write for state-store (T#55)
- fix(titan-pm): guard WorkerHandle.send on IPC channel state (T#54)
- fix(titan-pm): honour configured backoff between restart attempts (T#53)
- fix(titan-pm): register supervisor crash handler before child startup (T#52)
- fix(titan/netron): gate nested-service exposure in ServiceStub (T#49)
- fix(titan/netron): tighten base-transport text/binary disambiguation (T#48)
- fix(titan/netron): forced backend must respect route allowlist (T#47)
- fix(titan/netron): keep slowloris guard when requestTimeout=0 (T#46)
- fix(titan/netron): detach old-socket listeners on WS reconnect (T#45)
- fix(titan/netron): clean up responseHandlers on send-failure (T#44)
- fix(titan/netron): honour socket backpressure for stream chunks (T#43)
- fix(titan/netron): per-peer subscription cap + dedup idempotency (T#42)
- fix(titan/netron): semver-correct @latest resolution (T#41)
- fix(titan/netron): absolute size cap on decodePacket (T#40)
- fix(titan/netron): per-peer inbound rate limit on WS/TCP/Unix (T#39)
- fix(titan/netron): omit error stack traces on the wire by default (T#38)
- fix(titan/netron): add token-cache invalidation API for revocation (T#37)
- fix(titan/netron): lock down expose/unexpose core tasks (T#36)
- fix(titan/netron): close HTTP fast-path authz bypass (T#35)
- fix(titan/netron): enforce method-level authz on the wire path (T#34)
- fix(titan/nexus,application): expose iterateRegistrations API; drop private-field cast (T#32 partial)
- fix(titan/application,lifecycle,nexus): six T2 hardening fixes (T#26..T#31)
- fix(titan/application): reset shutdown latch on completion (T#25)
- fix(titan/nexus): scope __resolvingModule via AsyncLocalStorage (T#24)
- fix(titan/nexus): two fundamental DI defects — global state contamination + pending-promise double-storage
- fix(omnitron): managed-network architecture — banish bridge phantom-endpoint failures
- fix(omnitron): kill the dev-mode rebuild storm — 4 stacked guards
- fix(titan-metrics,omnitron): banish ghost apps from snapshots
- fix(titan): keep daemon alive on operational errors
- fix(omnitron): stamp app cwd from config file location, escalate watch errors
- fix(omnitron): D14 — defer daemon-level infrastructure provisioning when project mode is active
- fix(omnitron,titan-pm): kill zombie-fork-worker leak + esbuild self-heal
- fix(omnitron): use /json_rpc path for jsonrpc healthcheck

### 📝 Other Changes

- refactor(prism/theme): modularize index.ts — extract 5 component groups
- refactor(prism/theme): adopt paletteVar across component overrides (57 sites)
- refactor(prism/theme): remove !important hacks, add paletteVar helper
- refactor(prism/textfield): MUI v6 variants API + split style/variants
- chore(prism): TypeScript 6.0 + x-data-grid spec correction
- chore(prism): upgrade to MUI v9 + Vite 8 + Vitest 4.1.6
- ux(prism/breadcrumbs): distinguish linked vs current item by colour + weight
- security(titan/netron/http): T#100 — enforce @Public auth wired via configureAuth
- build(omni): bump turbo 2.9.9 → 2.9.12 + matching schema reference
- T#60 — titan-pm polish bundle: 12 medium-severity defects
- T#50 — Netron polish bundle: 8 security & cleanup fixes
- T#71 — observability T3 bundle: 12 medium-severity defect fixes
- T#59 — supervisor T2 bundle: 9 high-severity defect fixes
- T#70 — observability T2 bundle: 8 high-severity defect fixes
- T#77 — aggressive deprecation cycle: delete 22 dead exports + 588-line dead infrastructure file
- T#72 — collapse 3 event systems onto canonical IEventBus contract
- T#33 — decompose Application god class into 9 focused collaborators
- T#73 — distributed tracing foundation (W3C traceparent + ALS)
- refactor(titan/netron): split IPeer into IRpcPeer / IStatefulPeer (T#51)
- test(omnitron): seed adversarial test suite + fault-injection kit (T#78)
- refactor(titan): D13 — Application.executeShutdown delegates to LifecycleController
- build(prism): ship components/{index,editor} as separate entry points
- chore(deps): update workspace dependencies to latest
- test: eliminate all skipped tests and fix latent bugs in decorators/validation
- refactor(netron): strip dead version/timestamp from HTTP envelope
- docs(omnitron): use generic project names in infra examples
- test(omnitron,titan-pm): cover reliability fixes + extend JSON mode
- Add Projects page and updateProject backend support

### 🚨 Reliability — diagnose-the-real-cause-first

- **omnitron**: detect Container class identity mismatch between the daemon's
  `@omnitron-dev/titan` install and the app's titan install (e.g. monorepo
  daemon + npm-published app). The previous symptom was a cryptic
  `Dependency 'Container' not found` from every consumer; the new guard fires
  before `Application.create()` and surfaces a single error with both
  physical paths and a pnpm-overrides recipe.
- **titan-pm**: replace the 20-line stderr ring buffer in worker startup
  with a 64 KiB byte-bounded capture, and attach the full stderr/stdout
  text to the rejection error's `details`. Worker timeouts and child exits
  now expose the actual cause (missing package, JWT_SECRET, schema error,
  …) instead of a generic timeout message.
- **omnitron**: fail-fast on critical infrastructure provisioning failure.
  Stack start now throws a structured `INFRA_PROVISIONING_FAILED` with an
  actionable message instead of letting apps cascade-fail with misleading
  Redis/DI errors. Edge case: `settings.allowDegradedInfra: true` opts in
  for stacks that intentionally talk to external infrastructure.
- **omnitron**: postgres readiness probe + 5-attempt exponential-backoff
  retry on `runStackMigrations`. Eliminates the `ECONNREFUSED → app errored`
  race after fresh container provisioning. Only transient errors retry —
  schema/SQL errors propagate immediately.
- **omnitron**: rendezvous on daemon Netron readiness via an internal
  promise — apps that declare topology no longer fail with
  `daemon Netron not available` on startup-order interleaving; they wait
  with a generous timeout and then proceed.
- **omnitron**: monero JSON-RPC healthcheck now POSTs to `/json_rpc`
  (configurable via `IServiceHealthCheck.jsonrpc.path`) instead of `/`.
  Previously every Monero container stayed perpetually `unhealthy`.
- **omnitron**: health-monitor worker path resolution stops trusting
  `tsx` in `execArgv` as a proxy for "running from .ts" — it now checks
  what physically exists alongside the running daemon binary.

### ✨ Features

- **omnitron**: global `--json` flag (and `OMNITRON_OUTPUT=json` env var)
  for machine-readable output. Implemented for `stack start/stop`, `list`,
  `status`, `env`, `logs`, `health`, `metrics`, `inspect`. `monit`
  explicitly refuses with a structured pointer toward `--json status` on a
  poll loop. Errors land on stderr as `{"ok": false, "error": ...}`.
- **titan-database**: BIGINT (PostgreSQL OID 20) parser registered once
  per process — coerces to JS `number` when the value fits in
  `MAX_SAFE_INTEGER`, falls back to `BigInt` otherwise. Eliminates the
  persistent footgun where `Number.isFinite("5") === false`. Opt-out via
  `coerceBigint: false` on the connection config.

### 🛡 Robustness

- **titan-scheduler / titan-events**: `Container` is now `@Optional()` in
  the discovery services, with safe no-op fallbacks. Modules unrelated to
  scheduling/events no longer chain-fail on a missing `Container` token in
  test harnesses or unusual spawn configurations.
- **omnitron**: `getLogs` and `getHandle` accept either a fully namespaced
  handle key (`<project>/<stack>/<app>`) or the bare app name. `omnitron
  logs main`, `omnitron env main`, etc. now work in stack mode.
- **omnitron build-service**: esbuild externalize plugin transparently
  bundles workspace packages whose entry resolves to untranspiled
  `.ts/.tsx/.mts` files. Removes the runtime `ERR_UNKNOWN_FILE_EXTENSION`
  failure mode for source-only workspace deps.

### 🧪 Tests

- 14 new unit tests covering Container identity guard, stderr capture,
  postgres readiness probe, name resolution, and the externalize plugin.
- Existing test suites unaffected: titan-scheduler 236✓, titan-events 153✓,
  titan-pm 845✓, titan-database 313✓.


## [0.1.3] - 2026-04-03

### 📝 Other Changes

- Fix release script overwriting @kysera/* versions


## [0.1.2] - 2026-04-03

### 🐛 Bug Fixes

- fix: relax flaky memory usage assertion in devtools test

### 📝 Other Changes

- Fix TS4111 build error: use bracket notation for process.env access
- Read CLI_VERSION from package.json instead of hardcoding
- Fix titan-redis tests: unit/integration tests all passing
- Fix titan-database tests: 240 pass, 3 remaining migration flakes
- Fix titan-redis service spec and titan-database module
- Fix titan-pm, titan-redis, titan-database tests
- Fix pre-existing test failures across monorepo
- Add docker-compose.test.yml, make test ports configurable, remove jest legacy


## [0.1.1] - 2026-04-03

### 🐛 Bug Fixes

- fix(release): add --tag latest to npm publish for version downgrade support

### 📝 Other Changes

- Add semver dependency, fix release script types, add kb to publishable packages
- Rename @omnitron/prism to @omnitron-dev/prism, fix build errors, restore KB extraction pipeline
- Add .gitignore and unified README.md across the entire monorepo
- Initial commit

