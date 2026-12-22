# Native runtime fixtures

Run `OMNITRON_DISPOSABLE_HOST_CONFIG_TEST=1 pnpm --dir apps/omnitron exec vitest run test/unit/private-host-service-groups.test.ts` to verify the Linux account checks. The test uses real NSS lookups and verifies directory access after dropping privileges. It runs two read-only, networkless containers with synthetic account databases, including a second group with the same numeric GID. The runtime fixture only needs the compiled probe and those account files.

Private host configuration fixtures require the Linux distribution's `attr` package. On a disposable Linux runner with `acl` installed, `OMNITRON_LINUX_ACL_TEST=1 pnpm --dir apps/omnitron exec vitest run test/unit/private-host-acl.test.ts` also creates real access and default ACLs and checks that each blocks publication.

`kernel-distribution-sshd.sh <compiled-dist> <test/runtime>` exercises passive
kernel delivery over pinned Xec SSH and SFTP. Run it inside a disposable Linux
root with private mount, PID and loopback-only network namespaces, a fresh
`/root`, `/opt` and `/home/receiver`, and a synthetic nonroot `receiver`
account with a matching primary group. Provide root-owned OpenSSH, Node,
OpenSSL, shadow and util-linux tools, and the regular root-owned mode-0600
marker `/run/omnitron-kernel-qa/disposable`. The helper creates a fresh
loopback password and host pin. The test supplies the guardian inventory,
uses a real SQLite runtime registry, and loses replies after SFTP promotion
and native installation. Its receipt counts transfers, checks the selection
and both file owners, and measures the largest SSH exec request.

`private_host_config_test.py` exercises the Linux installer CLI and the public infrastructure inspection and provisioning handlers with four separate UIDs, actual file permissions and ACLs, and a simulated systemd. Run it in a new networkless disposable Linux Docker container with Python 3, Node, shadow utilities and `OMNITRON_DISPOSABLE_HOST_CONFIG_TEST=1`. The installer uses `getent` for the Name Service Switch databases, `id` for supplementary groups, and `setpriv` with `test -x` to check directory access under each account. Pass the native `dist/cli/omnitron.js` and `dist/services/infrastructure.rpc-service.js` entries from a runnable installation. The fixture requires empty profile paths, creates its own service accounts, and emits a JSON qualification receipt.

`host_config_install_test.py DIST host-config-install-client.mjs` exercises passive installation, process interruption and scoped retry on a fresh receiver with the same isolation. Run `host-config-install-sshd.sh` in a second disposable OpenSSH container sharing only the first container's loopback network namespace and the two fresh volumes `/run/omnitron-host-config` and `/fixture-public`. Both containers require `OMNITRON_DISPOSABLE_HOST_CONFIG_TEST=1`. The peer creates a synthetic host key and listeners on ports 27433 and 27434. The client creates three temporary keys and shares their public authorizations. The receipt records both effective daemon policies and tests each key's forwarding restrictions. For a single disposable Linux VM, place both processes in a private mount, PID and loopback-only network namespace with a fresh tmpfs root, an isolated overlay over /usr, synthetic /etc and /var, and the root-owned marker /run/omnitron-disposable-host-config-namespace. The peer and client communicate through the same real OpenSSH channel. Neither listener accepts SSH command sessions. The source binding and mesh policy have separate public RPC tests.

`managed-backend.mjs` exercises the ordinary managed backend and guardian transition,
recovery and rollback paths with disposable sealed runtimes. Its private application
must retain its PID and continue serving HTTP; owner RPC, migration history and the
complete log stream are checked independently. Unit ownership guards restrict cleanup
to the fixture's exact native service files and identities.

The ordinary invocation prepares and runs the scenario in one process. For a costly
runtime installation, the same fixture can prepare first and execute later:

```sh
node managed-backend.mjs "$OWNER_DIST" "$CANDIDATE_DIST" \
  --initial-backend "$BACKEND_DIST" --initial-guardian "$GUARDIAN_DIST" \
  --prepare-only

node managed-backend.mjs "$OWNER_DIST" "$CANDIDATE_DIST" \
  --initial-backend "$BACKEND_DIST" --initial-guardian "$GUARDIAN_DIST" \
  --prepared "$RECEIPT"
```

Run these through the repository's Xec orchestration with `TMPDIR` on the development
volume. Each input is `packages/0/dist` inside a physical disposable
`omnitron-handoff-*` runtime. Preparation prints the exact `preparation.json` path;
it installs every distinct role, including the candidate, before creating ports or
services. The receipt records root identity, runtime hashes/builds, Node/platform,
fixture/helper hashes and installation timings. It is preparation evidence, not a
successful transition or authorization to activate a live service.

Execution requires the same inputs, host and fixture bytes. It claims the receipt
once with `O_EXCL`, rejects existing service/process/socket or execution state, then
fully verifies the installed runtime digests and executable preflights. It runs the
same transition and availability assertions using those private copies. A failed or
interrupted execution remains consumed; do not remove its marker, reset its registry,
or use its directory as a fresh fixture. Failed directories are retained for diagnosis;
successful runs remove only their identity-checked root unless artifact retention is
explicitly enabled.

Split preparation is restricted to the ordinary scenario. The master, application-SDK,
owner-roundtrip and backend-only scenarios continue to use their one-shot invocation.
The HTTP/RPC, readiness and child preflight deadlines are unchanged. Preparation is
safe to run without native lifecycle authority; execution deliberately performs private
service transitions and crash recovery and requires that authority separately.

### Replace a user owner and guardian while keeping the selected backend

Use a disposable Linux VM and a separate non-root account with a working
`systemctl --user` session and a private `$HOME/.config/systemd/user` directory.
Run with the Node version sealed in both artifacts. Use absolute paths to two
distinct clean `omnitron-handoff-*` runtime roots. Leave `OMNITRON_HOME`,
`OMNITRON_SOCKET` and `OMNITRON_DATABASE_URL` unset. Choose a short physical
temporary parent so the private Unix sockets fit.

```sh
TMPDIR="$PRIVATE_TMP" node apps/omnitron/test/runtime/managed-backend.mjs \
  "$A/packages/0/dist" "$B/packages/0/dist" \
  --systemd-user --owner-roundtrip --initial-backend "$B/packages/0/dist"
```

The fixture selects A then B in a fresh registry. It runs owner, guardian
and backend as A/A/B, B/B/B and A/A/B under unique user units. Each cold
transition stops the private counter through a reviewed stack stop and
checks its stopped intent before starting a new generation. The
`systemd-user-owner-roundtrip` result records actual roles and the unchanged
selection. Keep `.xec/host-update/cold-owner-update.js` at the repository's
relative path. After the real B application is serving, a simulated failed
verification triggers the shared coordinator's automatic rollback. It loses
the restore reply after writing the private receipt and checks the receipt
against live identities before starting the counter once on A. Success
requires `automaticRollback.status` equal to `rolled-back`, restored unit
and supervision bytes, an unchanged migration journal and exact log delivery.
The fixture uses an empty private Docker inventory and exercises no payments.

To qualify the retained-configuration runtime update, use the final candidate's
fixture source and independently sealed role artifacts:

```sh
TMPDIR="$PRIVATE_AGI_TMP" OMNITRON_KEEP_TEST_ARTIFACTS=1 \
  node --import tsx apps/omnitron/test/runtime/managed-backend.mjs \
  "$OWNER_DIST" "$CANDIDATE_DIST" \
  --initial-backend "$BACKEND_DIST" --initial-guardian "$GUARDIAN_DIST" \
  --local-sync-roundtrip
```

The candidate must implement `runtimeRestartProtocol@1` and reviewed cold stack
admission. The previous owner and guardian must differ from the candidate. Set
`OWNER_DIST` and `GUARDIAN_DIST` to the actual previous owner artifact, and
`BACKEND_DIST` to the independently selected previous backend. Each remains a
physical disposable `omnitron-handoff-*` runtime, not the live installation.
Keep the private temporary parent short enough for the Unix control socket limit.

The fixture first performs a checked warm backend upgrade. It verifies that the
old owner, guardian and application generation survive, then captures the real
private `runtimeRestart` configuration. `plan.before` records those actual warmed
roles. The private launchd/systemd jobs then replace the owner and automatically
start the enabled working-tree stack from that retained intent. The reviewing
client exits after startup and before acceptance. Recovery starts the old owner
under the candidate controller, restores the old guardian through the canonical
durable guardian transaction, and verifies the same retained launch definitions.
The fixture loses the completed guardian reply and repeats recovery, checking that
the transaction, owner and application generation are reused.

After the cold receipt is `rolled-back`, a separate checked warm backend rollback
returns to `BACKEND_DIST` without changing the restored owner or application
generation. This final operation is explicitly outside the cold receipt. The
`local-sync-roundtrip.json` evidence records both stages, owner lifetimes, native
artifact hashes, retained configuration digest, application generations and durable
claims; it contains no retained environment values.

`runtime-update.test.mjs` exercises the shared Omnitron state machine with real
private process generations, kernel exclusion and lost restoration replies.
`runtime-update-cli.test.mjs` exercises the public CLI, artifact verification,
typed status and exact candidate delegation without starting native services.
The managed roundtrip uses `runRuntimeUpdate`, real native jobs and the shared
`restoreRuntimeRoles` helper, with unique fixture service labels through its host
driver. The production host adapter addresses standard user services, so the
roundtrip does not cover that adapter through the public CLI on a shared account.
The release qualification workflow currently runs `--owner-roundtrip`; it does
not implicitly run this retained-configuration scenario. Its native execution is
separate evidence from the journal and CLI delegation tests.
