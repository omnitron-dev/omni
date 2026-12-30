# Cluster capacity and maintenance

Use a stack's optional `capacity` policy to size one group of interchangeable
application replicas and check whether a rolling deployment can continue.
Omnitron checks placement and observed readiness. **There is no automatic
cluster failover.** The operator supplies hosts, routes traffic and arranges
replication, promotion and recovery for shared data.

## Size the application pool

Measure simultaneous connections and requests per second **together** on one
representative host at the required latency and error rate. Use peak concurrent
demand for the pool. Registered account counts alone cannot size it.

The following `omnitron.stacks.json` example assumes two enabled applications
and five enrolled hosts. For an existing stack, run
`omnitron --json topology show catalog prod`. Copy the exact `id`, `host` and
`port` from each `data.availableNodes` entry into `nodeId`, `host` and `port`.
If the ecosystem configuration already defines `prod`, edit that definition.
It takes precedence over the file.

```json
{
  "prod": {
    "type": "cluster",
    "apps": ["api", "stream"],
    "capacity": {
      "apps": ["api", "stream"],
      "peakConnections": 14400,
      "peakRequestsPerSecond": 1500,
      "connectionsPerNode": 6000,
      "requestsPerSecondPerNode": 650,
      "headroomPercent": 30,
      "reserveNodes": 1,
      "monthlyCostPerHost": { "currency": "EUR", "amount": 49.99 }
    },
    "nodes": [
      { "nodeId": "n1", "host": "app1.example", "port": 9700, "role": "app", "apps": ["api", "stream"] },
      { "nodeId": "n2", "host": "app2.example", "port": 9700, "role": "app", "apps": ["api", "stream"] },
      { "nodeId": "n3", "host": "app3.example", "port": 9700, "role": "app", "apps": ["api", "stream"] },
      { "nodeId": "n4", "host": "app4.example", "port": 9700, "role": "app", "apps": ["api", "stream"] },
      { "nodeId": "n5", "host": "app5.example", "port": 9700, "role": "app", "apps": ["api", "stream"] }
    ]
  }
}
```

For each dimension, multiply peak demand by `1 + headroomPercent / 100`,
divide by the per-host limit and round up. The report shows the results as
`byConnections` and `byRequests`. For the example they are four and three.
`serving` is the larger result, with a minimum of one. `required` adds
`reserveNodes`. The reserve consists
of deployed replicas. These examples use the same hypothetical per-host
limits and 30 percent headroom throughout.

| Peak connections | Peak requests/s | Serving | Reserve | Required application hosts | Minimum EUR/month |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 14,400 | 1,500 | 4 | 1 | 5 | 249.95 |
| 28,800 | 3,000 | 7 | 1 | 8 | 399.92 |
| 37,800 | 4,000 | 9 | 1 | 10 | 499.90 |

The optional `monthlyCostPerHost` takes a three-letter uppercase currency
and a nonnegative amount with up to two decimal places. The report's
`monthlyCost.minimum` covers only the required application hosts, including
the reserve, at that uniform price. Budget separately for additional hosts,
data services, storage and network use.

Use integers. Peaks can be zero, per-node limits must be positive, headroom
ranges from 0 to 1,000 percent and reserve from 1 to 63 nodes. The topology
editor supports 64 nodes total. Count database and other dedicated hosts
separately. Check physical failure domains yourself. Two ports on one hostname
cannot supply two replicas, and aliases can hide a shared machine.

Every node running any member of the group must host the whole group.
Keep each application's `dependsOn` dependencies local. Set `nodes[].apps`
explicitly. Omitting it assigns every enabled app except on `database` and
`cache` cluster nodes, which default to none.

## Review growth before deploying

```sh
omnitron topology show catalog prod
omnitron --json topology capacity catalog prod
omnitron stack status catalog prod
```

Read the capacity report under `data`, or open **Replica capacity** in the
Console topology editor.

| Field | Meaning |
| --- | --- |
| `configured` | Hosts assigned the group in the executable stack definition. |
| `ready` | Configured hosts with current evidence for the complete group. |
| `planned` | Eligible hosts in the saved draft, otherwise the desired target. |
| `remaining` | Additional hosts needed in that target to reach `required`. |
| `suggested` | Optional topology proposal that fills the shortfall. |

A zero `remaining` can coexist with insufficient `ready` hosts. If the report
is absent, inspect the policy and the warnings from `topology show`.

To plan growth from five to eight replicas, set the registered demand to
the second row's peaks. This immediately raises the deployment requirement.
Add three enrolled spare hosts with `role: "app"` and `apps: []` to the target.
Use the normal export without `--json` and save the edited document as a draft.
The exported topology contains placements only.
Keep `capacity` in the executable stack definition.

```sh
omnitron topology export catalog prod > target.json
# Edit target.json to include the selected empty slots.
omnitron topology draft catalog prod target.json
omnitron topology capacity catalog prod
```

When a suggestion is available, `--draft` saves it without changing workloads.
It fills only eligible empty application slots already selected in the target.
Console's **Add replicas to draft** edits the form. Save and reload to recalculate.
For a manually completed draft, go straight to `plan`.

```sh
omnitron topology capacity catalog prod --draft
omnitron topology plan catalog prod
# After reviewing all changes and resolving errors, use the returned plan ID.
omnitron topology apply catalog prod "$plan_id"
```

Plans expire after ten minutes. Rebase stale drafts and review again.
**Apply records desired placement only.** Update the executable configuration
through your normal change review and deploy separately. Removing a node from
the target leaves its processes and data intact.

## What pauses a rollout

Deployment with a capacity policy requires reachable selected nodes and
distinct, pinned recipients. Before updating a serving replica, Omnitron
requires at least `required - 1` other ready hosts. With five required hosts,
four must remain ready. A fresh observation showing every group process on
the target absent or stopped permits filling that slot during initial deployment
or repair. A missing observation cannot establish an empty slot.

The migration owner retains first priority. Omnitron then prioritizes
confirmed empty or stopped replica slots ahead of live replicas. Growing
from five to eight hosts means filling three slots before updating a live
replica so that seven others can remain ready. If a new endpoint has no
observations yet, establish its registration and visibility first.

Readiness requires placement and health observations at most 30 seconds old,
observed ready infrastructure and a healthy sample matching each online
application's generation. A heartbeat alone is insufficient. Before the next
step, previously updated replicas must also be ready. The final check covers
the pool and confirms the selected release when present.

After a pause, inspect `omnitron stack progress catalog prod` and
`omnitron stack status catalog prod`. Reconcile the active versions and gateway
on each host before retrying. An earlier step may have completed. A pause
does not roll the cluster back.

## Hold placement and drain traffic separately

Run `omnitron fleet list` and set `member_id` to the exact Fleet membership ID.
This ID is independent of the execution registration used for `nodes[].nodeId`.
A hold matches the address and port, with case-insensitive host comparison.
Check address aliases and ports before maintenance.

```sh
omnitron fleet list
omnitron fleet drain "$member_id"
omnitron fleet drain "$member_id" --apply
omnitron --json fleet list
```

The default command previews the decision. Operators can apply a hold, which
blocks new placement at that endpoint. A plan or deployment still targeting it
can be refused. Repeated drains keep the same `drainRevision`. Heartbeats
preserve the hold. Existing processes, admitted operations and traffic may
continue. Coordinate the load balancer and clients before stopping anything.

Titan and browser Netron multi-backend clients expose an independent,
per-client API. Call `client.setBackendDraining('core', true)` and check for
a `true` result. Wait for `client.getBackendStatus('core')?.inFlight` to reach
zero before removing the backend. Use `false` to resume. Browser calls pinned
to that backend receive `SERVICE_UNAVAILABLE` while paused. Titan can select
eligible alternatives under its routing and failover policy. Ensure retried
writes are idempotent. Fleet never broadcasts these client calls.

To resume, copy the current `drainRevision` from the review or
`data.nodes` in the JSON list. An operator needs a heartbeat within 30 seconds.

```sh
omnitron fleet resume "$member_id"
omnitron fleet resume "$member_id" --revision "$revision" --apply
```

For decommissioning with a missing or expired heartbeat, an administrator
can preview `omnitron fleet release-offline "$member_id"` and apply it with
`--revision "$revision" --apply`. This clears the hold and marks the member
offline. Remove unwanted placements first because the endpoint becomes
eligible for placement again.

## Keep data bindings stable

Before upgrading an existing split deployment, compare the Redis endpoint
and logical database used by each running application, module and gateway
with the intended assignments. Record indices without credentials. Earlier
per-node allocation could assign different numbers to the same application.
Remote delivery now resolves the entire enabled stack before selecting each
node's applications. Node-local service bindings and explicit environment
overrides still matter.

For applications using `omnitronConfig`, pin existing indices in the stack.
The following fragment illustrates absolute assignments.

```json
{
  "settings": { "redisDbOffset": 2 },
  "infrastructure": {
    "redis": {
      "databases": {
        "api": 2,
        "stream": 3,
        "api:discovery": 4,
        "stream:notifications": 5,
        "gateway": 15
      }
    }
  }
}
```

Unpinned entries allocate from the offset, skipping assigned numbers and
the gateway database (default 15). Keep that index exclusive. For a managed
gateway template, a conflicting inherited gateway assignment blocks remote
deployment. Declare the matching index on the stack. Legacy-only
`requires.redis.db` preferences remain relative to the offset. Check mixed
declarations and explicit URLs individually.

Changing an index redirects reads and writes. It never moves keys. If a
single assignment cannot preserve every live binding, stop the rollout,
back up the affected stores and rehearse a coordinated migration and rollback.

## Verify storage and recovery independently

- Agree on a shared database, cache and object store for replicas that share
  state. Replicating application placement can provision separate node-local
  services. Verify the actual endpoints, connection limits and gateway binding.
  Configure and test data replication and failover separately.
- For a capacity-managed cluster, place each migration owner exactly once,
  including owners of legacy scripts. Put all owners on the same node, which
  deploys first. Keep them outside the replicated group. There is no global
  migration barrier across owners. The [preserved PostgreSQL migration](PRESERVED-MIGRATIONS.md)
  fence rejects replication slots, active replication and publications.
  Use a separately qualified migration procedure for replicated databases.
- Run the backup checks on each responsible daemon. Compare the results to
  the expected inventory, including remote and externally managed databases.

```sh
omnitron --json backup schedules
omnitron --json backup list
```

Inspect `data.databaseFreshness` for schedules or `data.status.databaseFreshness`
for the list. `source: "postgres-index"` and `checkedAt` identify the evidence
and observation time. Each discovered local stack database contributes to one
count. `withinSchedule` and `overdue` compare its latest positive-size indexed
dump with every applicable schedule. The earliest due time wins. A successful
sibling in an `all` or `full` pass cannot cover a missed database. Prefer
`project/stack/database` schedule targets to avoid ambiguous database names.

Investigate `missing`, `unscheduled` and `unconfirmed`. Review `excluded` against
the intended manual coverage. Treat `inventoryIncomplete`, `unreachableStacks`
or a missing summary as gaps. A successful command alone cannot confirm coverage.
The index check does not open archive files. Rehearse a restore in isolation
and verify Redis, [object storage history](README.md#object-storage-recovery),
keys and application consistency separately.
