# Omnitron Console

The management UI for Omnitron. This private workspace application uses React, Vite and Prism, and communicates with Omnitron services through Netron.

## Operator map

Choose **Omnitron** in the header for the controller, or choose a project and optionally a stack. The sidebar and command palette (Ctrl or ⌘ K) use the same destinations.

| Task | Where to start | What to check |
| --- | --- | --- |
| Find a running application | **Overview** in either workspace, or **Applications** in a project | Confirm the stack and full process handle. Inspect readiness, logs and metrics. Manage remote applications through their stack. |
| Change a stack | **Projects** → choose a project → **Stacks** | Inspect prerequisites and the selected release. Review the stop and infrastructure choice before confirmation. |
| Build and deploy | **Releases** → **Deployments** in the target project | Match the project and SDK commits to the release. Select the stack to inspect progress, recovery and the running revision. |
| Investigate automation | **Pipelines** → **Runs** | Project history requires `listWorkspace`. Switch to **Omnitron** for global history if authorized. Check the existing run before requesting more work. |
| Inspect a host | **Omnitron** → **Nodes**, **System**, **Files** or **SSH workspace** | Verify the node ID and the account that owns a transfer or terminal. |
| Check permissions and changes | **Omnitron** → **Access** or **Audit** | Access shows effective methods. Audit needs both availability and list permissions. |

Viewer, operator and administrator describe the usual progression from observation through application operations to account and host administration. Console uses the signed-in account's allowed methods from `OmnitronAccess.describe`. Netron checks each invocation. A detail link can work without list access. A refresh that cannot verify access withdraws the grants. An operation already submitted may still complete.

### Find a project

Choose **Find a project** in the workspace menu or open **Projects** and press **/**.
Search the registry by display name, registry name, path, enabled stack,
or imported configuration and stack names. Combine terms such as
`billing archive` to narrow the results. The search stays in the current tab.
It uses the project catalogue without querying every node.

**Active** and **None active** use the registered active stack count.
A stack enabled for a future start can still be inactive. **Imported**
shows projects that include stacks from another configuration.
Open **Details** to compare paths and source-to-project stack names.

Press ↓ to focus the first available project on the page, or Enter to open
a single match. Escape clears the search, then clears the selected filter.
Browser Back returns to the same match and restores the filters when the project
is still available. A failed refresh keeps the last list visible for reference.
Refresh successfully before opening or changing a registration.

Use **Settings** to review the registered path. The actions menu includes
**Import stacks** and **Remove registration** when permitted. Removing a
registration clears the catalogue entry and its enabled stack selection.
Files, releases, volumes and backups remain. Review routes and infrastructure
before removing a registration. The dialog explains any blocking condition.
A catalogue change invalidates an open path edit or removal review. Close the dialog,
refresh and review the registration again. On older controllers that cannot
check the reviewed revision, path settings are read-only and removal is unavailable.

### Find a deployment

In the system **Overview**, **By project** groups applications by their registered
workspace. Processes without a verified owner appear under **Unassigned processes**.
Each heading counts matching applications across pages. Open or close a group
with Enter or Space. A collapsed group takes one place in the list, so a large
project can be folded away to reveal its neighbours. Search opens matching
groups. Switch to **List** to compare CPU, memory or restarts across projects.
Returning from an application restores the view and the collapsed groups.

In **Applications**, search by application, stack, runtime handle or PID.
Combine terms to distinguish deployments with the same name. For example,
`research 4521` finds a process in the research stack. Choose a process
status and **Needs attention** together to find running applications with
failing checks. The count follows the current search and process status.
If your search leaves one accessible result, Enter opens it directly.
Escape clears the search text and keeps the other filters. In the table,
use the arrow keys, Home or End to select a row. Enter opens the application
or its remote stack when you have access.

**Overview** and **Applications** offer **Open logs** for local applications
that need attention if you can read the application and its logs. On a phone,
look for the link under the name. In **Applications**, the status column
also shows the instance count, PID and commands. Check the runtime handle before
restarting. An imported application's public address can differ from that
handle. If the controller reports a different handle while you open the
application, return to the list and select it again.

**Applications**, its detail view and **Topology** share a single pending
command for each local handle in this browser tab. If a reply is lost, the
Console pauses commands for that handle. A new reading must show the process
online after Start, stopped without a PID after Stop, or online with a
different generation after Restart. A PID change alone cannot confirm Restart.
If a generation is missing or the process failed, check the controller and
application logs before taking further action. Other tabs and page reloads
do not share this in-memory guard.

Use **Back to Applications** or **Back to Overview** from any application tab
to pick up where you left off. The list restores the most recent search and
filters, then focuses the matching deployment even if it moved onto another
page. If the row left a populated inventory, focus returns to search.
The search stays in memory for this browser tab. Reloading, signing out
or losing inventory access clears the saved visit.

Use **Retry** if a refresh fails. The last readings stay visible with
commands disabled until a successful read. Loss of read access clears them.

### Diagnose a local application

Read process status, readiness and source updates separately. A failed build
can leave the previous generation online. Check the observation time before
acting on a readiness result. A new inventory response can carry an older
measurement. **Watch off** means the application has no automatic source
updates. **Watch unconfirmed** means the controller could not verify the
registration for this generation.

For a pending or failed update, compare the latest attempt with the accepted
attempt. The detail view shows the generation and definition revision. If
the open view observes a failure and later a stable update, expand **Last
failed update seen here** for that observation. Leaving the view clears
this local history.

Open an application and check **Overview**. An online application can have
a failed child or a pool with fewer or more workers than declared. Under
**Processes**, choose **Needs attention** to isolate these rows. The two
numbers beside a process are its reported and declared instance counts.
An unavailable reading appears as a dash. A stopped process can still
have a restart count and a last PID.

A pool row shows one representative PID and its uptime. With inspection
access, expand **Worker pools** to check each worker's process ID, PID and
uptime. The memory reading there covers the whole pool. The two lists
come from separate observations, so use **Refresh application** if their
counts differ. After an unexpected exit, **View logs** opens the log tab
for the same runtime handle when your account can read it.

### Compare CPU and memory

In **Metrics**, the summary uses the latest inventory of online applications.
The two history charts share a selection of up to six sources. A source is
one runtime handle and its metric labels, including the reporting node ID.
Two nodes can share a display name. Use the ID to tell their readings apart.

Press `/` to search across all pages by handle, node or label. Combine words
to narrow the results. **Order by** ranks sources by name or the highest
CPU or memory bucket in the selected interval. Select a source with Enter
to isolate it on both charts. Select it again to compare sources. Escape in
the search field clears both the search and the selection. These controls
work on the readings already received, even with **Live** switched off.

**Data** shows the latest, mean and peak bucket values, the sample count
and the last reading time. Each metric has its own samples. A dash means
the value is missing and zero is a measurement. The inventory totals stay
independent of chart filters. Child processes already contribute to those
totals. When the selected source disappears, use **Clear filters** or try
another time window.

Reading history requires `OmnitronMetrics.querySeries`. Project history
also needs the stack inventory. Unmatched remote processes stay outside
the project charts. With only snapshot access, the system page shows how
many handles reported recently.

### Arrange a dashboard

In **Dashboard Builder**, press `/` and combine words from a panel title,
metric, application filter or width. Escape in the search field clears
the filter. The saved layout and the readings stay unchanged.

Choose **Edit layout** to see the complete panel order, including panels
hidden by the search. Live refresh pauses while this editor is open.
Use the arrows on a row or press Alt + ↑ or Alt + ↓ to move it. To jump
directly to another position, select the panel, enter **Position** and
choose **Apply to draft**. **Undo** reverses the most recent edit,
including removal. **Save layout** writes the draft to this browser.
Cancel and confirm **Discard** to leave the saved layout unchanged.

If another tab changes the layout, copy **Draft layout JSON** before
closing the editor. Once the latest layouts appear, open **Dashboard
options → Import layout** to keep the draft as a separate dashboard.
The Console checks the stored version before saving. Browsers with Web
Locks also prevent simultaneous writes from two Console tabs.
If browser storage is unavailable, export the layout before leaving.

CPU and memory panels total online applications only. A dash means there
is no measured total. A panel marked **Read access required** can be
arranged and saved without granting access to its data. Project history
uses confirmed stack mappings and the node registry for remote sources.

### Follow a failing request

Expand an entry in **Logs**. **View trace logs** keeps the current log scope.
**Open trace** follows the exact ID into the controller's timeline. The
`/traces?trace=<id>` link reads only that ID through `OmnitronTraces.getTrace`.
It also works for an older request outside the recent results.

In **Omnitron → Traces**, press `/` to focus **Service**. Use the exact
service or operation name and optionally a minimum duration in milliseconds.
Press Enter or **Apply** to run the query. It returns up to 50 recent traces
where a single span matches all criteria. **With errors** narrows those
results to traces with at least one failed span. The table shows each trace's
entry operation and longest single span.

Choose a service in the table to inspect the complete timeline. **Matches filters**
marks the matching calls, including calls inside a different entry service.
**Errors only** keeps the same time scale. Expand a span for its ID, parent,
tags and events. Escape returns to the list.

**Service map** reads controller-wide calls when opened. Its counts are
independent of the trace filters. Select a target to replace the current
filters with that service. Map access requires `OmnitronTraces.getServiceMap`.

### Inspect a container

Open **Containers** on the controller or in a project. A selected remote stack
shows the observations from its node. For local containers, press `/` and type
one or more words, such as `gateway 8080`. Search uses names, IDs, images,
stack labels, ports, status and error messages. **Not ready** includes detached
networks and failed service setup, even for a running container with a healthy
native check. Escape clears the text. **Clear filters** also restores the full list.

Open **Runtime details** for the full container ID, image, ports and available
health or exit evidence. **Logs** loads up to 200 lines when the account can
read container output. Search the snapshot locally or select **Refresh logs**.
Escape first clears a log search, then closes the dialog.

Console sends the reviewed container ID with each action and log request.
If the name now identifies another container, the controller refuses the
request. Older controllers without ID checks support inventory browsing only.
After an inventory error, refresh before acting. A lost reply can mean the
operation succeeded. Check the new reading before issuing another command.

### Inspect stacks

Open **Stacks** with a project selected. Search by stack name, application,
node label or host. **Needs attention** counts problems within the current
search. A running process may still fail its application checks. Open the
card for the complete findings. A partial inventory shows how many nodes
reported, with findings from the nodes that responded. Imported stacks
keep their public names when you open them.

If an inventory refresh fails, use **Retry** before starting a change.
The Console checks the latest known stack identity and stopped state again
when you confirm deletion. Clear any selected local release first.
If your rights change, a rejected read removes the retained result.

### Edit a node's SSH destination

In **Nodes**, set the host, SSH port, account and sign-in method before choosing a key or entering a password. Changing any of these fields clears credentials entered in the form. A newly discovered key is never selected automatically. When you edit an existing destination, **Save** requires an explicit credential for the new destination.

Renaming a node keeps its current credentials. To replace a protected key, enter the new passphrase or explicitly confirm that the new key needs none. Losing access to key discovery clears the selection and its passphrase while preserving the rest of the draft.

### Return to an account or backup tab

Use browser Back and Forward to revisit tabs. You can bookmark
`/settings?tab=sessions`, `/settings?tab=security` and
`/settings?tab=notifications`. Backup links include `/backups?tab=archives`
and `/backups?tab=operations`. The account opening a link needs access to
that tab. The page selects an available section when access changes.

### Check backups before maintenance

In the system workspace open **Infrastructure → Backups**. Each tab makes its own read when opened. Use **Refresh** for a new observation. An unavailable reading hides the previous rows.

- **Coverage** shows admission, last pass, next run and database names reported by this host. Retained stacks can appear. A configured name alone cannot establish reachability. An empty or excluded pass gives no evidence of a completed backup. Check skipped stacks and policy exclusions even after a successful pass. The last indexed match can include a legacy archive without recorded ownership.
- **Archives** filters the host index by project, stack, database, bucket or archive ID. Confirm the origin and date. A database name can occur in several stacks. An index entry alone cannot establish restore readiness.
- **Operations** lists pending and reviewed backups and restores. Keep the operation ID for reconciliation. A reviewed attempt with an unknown outcome remains unknown.

The three tabs require `OmnitronBackups.getBackupStatus`, `OmnitronBackups.listBackups` and `OmnitronBackups.listOperations` respectively. Only tabs available to the current account appear.

### Where the CLI is required

**Releases** can build with the project's SDK source. A source override needs administrator access and controller support. To switch the SDK installed in a working tree, prepare a recovery snapshot or reconcile an uncertain launch, use [Omnitron SDK commands](../README.md#preparing-rollback-before-a-registry-sdk-update). Keep the previous checkout and receipt. A lost start reply requires inspection before further action.

Console has no dedicated controls for creating or restoring database backups, managing secret values, running discovery scans or administering Kubernetes. Use the corresponding operator tools. Keep controller installation changes and execution owner handoffs in the [reviewed update workflow](../HOST-UPGRADES.md).

## Workspace selection

Open **Commands** with Ctrl+K or ⌘K. Open the account menu to see your identity and role, choose Light, Dark or Use system theme, view keyboard shortcuts or sign out. The theme choice persists across reloads.

Use the Overview search and issue filter together to narrow a fleet. In a stack, start with Runtime and open the other tabs for details. The selected project and stack stay in the address when clearing log filters. Loading older entries keeps the same time window. Refresh after a change to the log history.

The address identifies the workspace. Open `/` for the controller overview or `/projects/<project>` for a project. Choose a project in the header, then select **All stacks** or a stack. A filtered list has an address such as `/projects/sample/apps?stack=research`. Only an explicit workspace switch uses the last page visited in that workspace. Bookmarks, new tabs, reload, Back and Forward use the address of the selected history entry.

Console remembers workspace routes separately for each signed-in account. When it first verifies an account after an upgrade, it discards bookmarks saved without an account ID. Changing accounts or losing stack inventory access clears pending stack actions and notices. An action already submitted to the daemon may still finish. The new reader sees its outcome through their own authorized inventory.

**Projects** lists the workspaces registered with the connected controller. Each card counts stacks in the primary configuration and its imports, including stopped stacks. The active count includes stacks that are starting. In **Stacks**, expand **Imported stacks** to see stopped imports. A selected stack opens directly, including when its project was imported.

Open **Deployments** in a project and select its stack. **Reviewed deployment** shows the last checkpoint saved by the controller, the execution node and the target and return releases. A recovery qualification ID opens the corresponding run in **Pipelines** when your account can read it. **Runtime** opens the stack's current application and container observations. You can bookmark a stack’s deployment view at `/projects/<project>/deployments?stack=<stack>`.

For a remote stack with one enrolled receiver, administrators can follow **Node file activity** on the same page. It shows retained incoming Files jobs from all accounts, with their IDs, states and byte counts. Other projects can use the same receiver. The account that requested a copy controls it in **Files**.

In **Nodes**, press `/` to search by name, registry ID, host, tag, runtime or version. Combine words to narrow the directory. **Needs attention** highlights missing or expired checks, failed checks, older timestamped builds and mesh warnings. The count follows the search. Press Escape in the field to clear the text and keep the filter. Filtering leaves fleet comparisons and managed rollout targets unchanged.

Open **Diagnostics** to distinguish a stopped daemon from an unanswered probe. A remote check expires after five minutes. A skipped SSH check is normal when the controller probes over Netron. The dialog shows the recorded check plus the live readings and history your account can read. **Check now** refreshes the selected host. If it leaves the filtered view, closing the dialog returns focus to search.

Open **Applications** on a node to see its processes at `/nodes?node=<registry-id>`.
Press `/` to search across all pages. Combine words from a handle, status,
PID, port or check name. **Needs attention** narrows the results to process
errors, failed or warning checks, degraded or unhealthy applications and
running processes with unverified health. Escape in the search field clears
the text and keeps this filter. **Clear filters** resets both.

Select the count of passed checks with Enter or Space to see failures first.
The same view is available in node diagnostics. A report expires after 30
seconds. A different launch, node or missing report leaves health unverified.
On older nodes without launch IDs, a new PID retires the previous reading.
Use **Refresh node applications** to request fresh readings.

Inventory requires `OmnitronNodes.getNodeDaemonStatus`. Without health read
access, **Needs attention** uses process errors alone. **Logs** requires log
read access and opens the exact process handle on the selected node. Back
returns to that node’s inventory.

**Pipelines** reads system automation definitions and run history independently.
In Pipelines and Alerts, zero means a successful empty reading. A dash means
the count is unavailable. A temporary read failure leaves previous rows visible
with a warning. Loss of access clears the affected list.

In **Pipelines → Runs**, search the latest 100 runs in the selected workspace.
Combine words from the automation name, run or automation ID, actor, recorded
stack and node. For example, `catalog/test nightly` narrows the results to
runs with both terms. Search stays in the browser tab. If the controller
has no recorded name, the row shows the full automation ID.

**Needs attention** groups failed, interrupted and awaiting-review runs.
**In progress** groups pending, running and cancelling runs. Choose a single
status for a narrower list. Escape clears search and keeps the status filter.
When a search leaves one result and your account can read
`OmnitronPipelines.getRunStatus`, Enter opens its details. Escape closes
the panel and restores focus. Use **Copy run ID** to share the exact request.
If an update fails, **Refresh run details** before continuing or cancelling a run.

**Cancel run** requests cancellation from the controller. After a lost reply,
refresh the same run ID. Even when the run shows **Cancelled**, a remote step
may still be running and any writes can remain in place. Before retrying or
cleaning up, verify that the process has finished and check the result on the
remote node. For a copy, inspect the destination contents as well.

**Notifications** in the header combines up to 100 firing alerts across workspaces with the latest 64 flow messages for the selected project and stack. Changing workspace switches the flow list. The unread count covers both sources even with desktop alerts and sound off.

Open **Notifications** with Enter or Space, select **Unread**, then filter by source. Open a title to review the firing list or the corresponding flow when your account has access. Choose **Mark read** on one row or **Mark visible as read** for the filtered list. Later arrivals stay unread. Reading an alert never acknowledges the incident. Escape closes the center and returns focus to the header.

With **Live updates**, a read on one device updates the others signed in to the same account on that controller. Netron signals changes and the Console reloads the authorized list after reconnecting. With **Manual updates**, open the center or choose **Refresh notifications**. Sources without account sync keep read status in this tab. For those sources the first alert list establishes a baseline and flow messages start when you enter the workspace.

The first snapshot opens quietly. On reconnect, desktop alerts, sounds and flow toasts skip notices already read on another device. A flow toast closes when the corresponding read receipt arrives.

If a read could not be confirmed, refresh before marking it again. The other source remains available. Loss of access clears the affected list. The controller retains up to 4,096 read receipts per account and 65,536 in total. After older receipts expire, a long-running alert can appear unread again.

**Alerts** covers all workspaces. The status bar links to `/alerts#firing` for accounts that can read the alert summary and firing list. The `/alerts#history` and `/alerts#rules` sections each require their own read permission. A history reader can inspect the firing, acknowledgement and resolution times independently of the current rules.

Press `/` to search loaded firing alerts by rule, node, message or event ID. Combine **Critical** and **Unacknowledged** to find incidents awaiting a response. Escape clears the search text. **Clear filters** also resets both switches. **Show more matches** reveals the next ten results. A plus sign after the firing count marks a limited reading. **Load older firing alerts** expands the search in batches of 100, up to the latest 500 events.

**Acknowledge** records which operator is responding. The alert keeps firing until its condition clears. If another operator has already taken the incident, or the receipt is lost, Console reads the current state again. It disables acknowledgements while the list is stale. Use **Retry firing alerts** to refresh that list without submitting another acknowledgement.

To stop evaluating a rule and keep its history, turn the rule off. Deleting a rule also deletes its firing and resolved events and their acknowledgements. Console submits the reviewed revision when you edit, switch or delete a rule. The daemon checks that revision during the write. If another operator changed the rule, review the current condition before trying again. On older daemons without revision support, existing rules are read-only in Console.

A local application's address is `/projects/<project>/apps/<stack>/<app>`. System Overview, Applications and the stack's runtime inventory link to the same card. The URL, header, sidebar and breadcrumbs use the public owner, including when an imported configuration retains a different runtime namespace. The card shows its exact controller handle. Read access to the card uses the daemon's `getApp` permission. Inventory, diagnostics, health and lifecycle controls use their respective permissions. A remote deployment links to its stack when the account can read it. A controller process without a known project opens at `/processes/<encoded-handle>`. A bare handle supports inspection of its exact process and has no lifecycle controls.

On the local application card, **Overview** separates the process status from readiness. Readiness shows failed checks and warnings first. A health report for a different launch is unverified. When a report expires or a refresh fails, the card identifies the last available checks. The Runtime section identifies the controller handle, process ID and launch generation when reported.

**View logs** moves focus to **Logs**. Bookmark the application with `?tab=logs` or `?tab=metrics` to reopen that panel. Search text stays out of the address. The live tail starts with up to 200 entries and keeps up to 2,000 while open. A warning indicates a possible gap when an incremental read hits its limit. Use **Pause** for a stable view and **Refresh logs** for a single update. Opening a different panel stops the previous panel’s background reads. A denied read clears the affected panel’s retained data.

**Metrics** shows the exact local handle’s aggregate and, with permission, its CPU and memory history. Choose a window and open **Data** to inspect the latest, mean and peak readings without relying on the plot. A dash means no current sample. A measured zero is shown as zero.

**Stacks** and **Applications** belong to projects. **Projects**, **Nodes**, **SSH workspace**, **Files**, **Backups**, **Traces**, **Alerts**, **Access**, **Audit**, **System** and **Settings** belong to the controller. Overview, Agent Studio, Dashboard Builder, Flows, Logs, Metrics, Pipelines, Releases, Deployments, Topology and Containers support both workspaces. The sidebar follows the current workspace and account permissions. Project release catalogs stay available across stack selections. The selected stack narrows deployment observations and the proposed deployment target.

**Pipelines** shows automations with a release or deployment step targeting the selected project or stack. A graph with several targets appears in each relevant workspace. **Runs** uses the targets and name saved when each request was prepared, including runs of a definition that has since moved. The **Omnitron** workspace also includes shell-only automations and older runs with no recorded targets. Older receipts with just a project name appear under **All stacks** for that project.

Open a failed or interrupted run to see which steps block continuation. **Inspect remote receipts** reads fresh deployment evidence where available. **Continue remaining steps** uses the reviewed checkpoint and any original parameters.

In the automation editor, each arrow points from a prerequisite to the step that waits for it.
Drag between ports to connect steps, or choose a step from **Add prerequisite** and press **Connect** using a keyboard or touch.
Double-click an arrow or use its removal button to disconnect it. Steps without prerequisites are eligible
to start together, subject to the runner’s concurrency limit. Renaming a step updates its references.
Removing a step removes its incident dependencies. **Advanced JSON** edits the same `dependsOn` arrays,
including forward references. Saving checks the revision you opened. To run the automation, open **Run** and review its targets.

A stack detail page uses `/projects/<project>/stacks/<stack>`. Selecting another stack opens its details. **All stacks** opens the inventory. Selecting a different stack from an application card opens the Applications list for the selection. A release detail uses `/projects/<project>/releases/<id>`. A link that only knows the release ID can use `/releases/<id>`. The controller's release record supplies the canonical project.

### Investigate logs

**Logs** lists the selected stack's local and remote applications, including those awaiting their first log. For an older worker that reports `project/deployed/app`, select its registry node and application. Console includes those records when the observed placement identifies one stack on that node. The Topology log drawer and its **View logs** link use the same application handle and registry node. An ambiguous placement is shown as unconfirmed.

- Press **/** to search messages. Escape clears the search. Choose a level count to isolate that exact level and choose it again to show all levels. **Filters** combines several levels, custom times and labels such as `queue=mail, region=east`. Escape closes the panel and returns focus to **Filters**.
- **Pause** suspends the live poll. **Refresh logs** reads once while paused. The live tail reads up to 100 entries initially and 50 more every two seconds. It retains up to 2,000. When it reports a possible gap, choose **Last hour** to read stored events. History keeps its original time bounds when you load older entries.
- Focus an event and use the up and down arrows, Home or End. Enter opens the event and Escape closes it. **View trace logs** shows related events in the same project, stack, application and node selection. It uses the current history window or 15 minutes on each side of a live event. **Back to logs** restores your search, level and label filters and previous polling mode. Trace IDs, message searches and labels stay out of the URL.

In **Deploy a release**, an administrator can update missing application declarations for the selected release and target. Console then asks the controller for a fresh admission decision. A running target that needs to stop stays available through **Inspect stack** for a separate reviewed operation.

## Quick start

Install and build the workspace dependencies as described in the [root README](../../../README.md), then run from this directory:

```sh
pnpm dev
```

The development server listens on `http://localhost:9810`. Its configured proxies target the local Omnitron HTTP service on port 9801 and WebSocket service on port 9802. A working backend and an authorized session are required for management operations.

```sh
pnpm build
pnpm typecheck
pnpm test
pnpm test:browser
```

From the repository root, `pnpm --filter @omnitron/console build` runs the Xec pipeline that typechecks, bundles and stamps a staged Console before replacing `dist`. The pipeline allows 25 minutes in total, including up to 10 minutes for typechecking and 20 minutes for bundling. Cancellation or a failed step leaves the published Console in place.

Use `pnpm exec xec build-console --out-dir <new-directory>` to inspect a separate build without publishing it. The destination must be new.

Browser tests use a private loopback fixture. Install Playwright's Chromium first if it is unavailable, or set `PLAYWRIGHT_CHANNEL=chrome` to use an installed Chrome.

## Agent Studio

Open **Agent Studio** in the desired project and stack, or use the controller workspace for planning. A team address such as `/projects/sample/studio?stack=dev&team=<id>` opens that team's journal for the owning Console account. A room with a stack opens in its recorded stack. **Earlier messages** and browser Back restore the selected history page.

In an individual conversation, the draft and any unconfirmed message belong to that conversation. If you use Back or Forward while waiting for a reply, return to the original conversation to check its status before choosing **Retry same request** or **Withdraw request**. Opening a different conversation never transfers the pending request to its recipient.

Studio and Flows links need a single value for each target identifier. If a link repeats an identifier, reopen the conversation, flow or proposal from the list in the intended workspace.

To start a team, enter its name and choose the lead's name, responsibility, connected adapter and model. A lead needs a connector with Studio team tools. **Team limits** sets the allowed adapters, member and delegation limits, and cost tier. Creating the team leaves the journal empty. **Members** shows each person's role, adapter and selected model. Operators with the corresponding access can invite or retire participants and change limits.

Choose the recipient in **Chat**. **Tasks** addresses work to a specific member and keeps its queued, running or final receipt. The journal shows who initiated each turn and who received it. Other members can receive messages while a task is active. Messages, attached text and shared memory may enter the assigned providers' context. A lost acknowledgement can be retried with the original request ID or withdrawn.

The **Tasks** tab loads the team's task bodies when opened, and `tab=tasks` in the room address returns to that view. The journal follows work in progress across all team members. **Memory** stores named, revisioned notes. **Flows** lists the team's proposals. **Open in flow editor** carries the team, proposal and current workspace to the editor for review. Existing individual conversations remain accessible. With a compatible lead connector, **Enable team** adds team collaboration to an individual conversation.

**Submit for administrator review** shares the original graph into the room’s workspace as a paused draft. The operator can copy the review link from the receipt. An administrator can inspect its submission origin, edit the draft and review activation in **Flows**. Team messages and memory stay private. Submitting the same proposal again retrieves its original receipt.

## Runtime operations

**Nodes → Install Omnitron** starts the platform on a registered, clean Debian or Ubuntu x86-64 node. The controller verifies the destination, selects the Linux package for its exact build, prepares prerequisites and starts the owner, guardian and backend. This operation installs no applications.

**Installation status** follows the original request. The live transfer steps cover the package, extraction, integrity checks and preparation of the service files. The elapsed clock starts at dispatch and continues when you reopen the dialog. Closing the dialog leaves the operation running. After a lost reply, open the status in the same tab. Console reads the controller's record again before showing a result.

**Installation verified** records the three running processes, the empty application inventory and enabled startup on reboot at the time of verification. **Diagnostics** shows current health and connectivity. The management connection can take another retry interval to appear after startup.

**Nodes → Update Omnitron** lets an administrator select one registered remote node and review a prepared platform release. Check the host, target version, stacks and rollback build before confirming. The controller and Xec update the owner, guardian and backend together. Services may be briefly unavailable. A node with no application stacks is a valid target. No release prepared means the controller has no plan for that node.

Open the same review to follow progress. The tab remembers the submitted request ID across reloads. If a response is lost, **Check status** reads the result without submitting another update. Only a verified result or a confirmed rollback clears the pending marker. Closing the dialog stops polling and leaves the controller operation running.

**Nodes → Managed backend updates** prepares a backend-only rollout from selected catalog builds or an exact commit. The owner and guardian stay on their current versions. Review the node checks, owner and rollback artifacts before applying the plan. **Stage from controller catalog** explicitly transfers missing runtimes. Leaving it unchecked inspects already staged artifacts.

A receipt link with `?rollout=…` opens the same operation after reload. If acknowledgement is lost, use **Reconcile node status** to inspect its outcome. Browser permissions do not replace the backend's authorization or lifecycle checks.

## Contributing

Define RPC requests and receipts in `src/shared/dto` of the Omnitron package. Console and the daemon compile against those contracts. Service implementations own host inspection, credential delivery and lifecycle decisions.

Use Prism and the shared theme for controls, visible focus and responsive layout. Preserve existing permission gates and confirmation flows. The shared `RowActions` component owns overflow-menu ordering; `usePolledResource.refresh` joins a fresh read after mutations. Reuse those mechanisms instead of adding page-specific polling or retry loops.

## Documentation

[Omnitron](../README.md) · [Scripts](package.json) · [Vite configuration](vite.config.ts) · [Source](src)

## License

[MIT](../../../LICENSE).

## Flows

**Flows** opens the controller inventory at `/flows` or a project inventory at `/projects/<project>/flows`. A project's **All stacks** inventory includes its stack flows. The inventory shows 25 summaries per page. **Older flows** and **Latest flows** preserve the selected workspace in the URL. Opening a flow reads and refreshes its own graph and its recent events. Each saved link opens its owning stack with `?flow=<id>&stack=<stack>`. **Pipelines** links to Flows in the same workspace.

In a project, **Share with a controller** on a saved manual-notification graph opens the reviewed outbound transfer. **Receive a flow** on the destination inventory issues or revokes a ten-minute invitation. The source administrator pastes that invitation to send the graph or check its original receipt. The destination receives an inactive draft for local review. [Controller transfer and recovery](../FLOWS.md#review-a-draft-on-another-controller)

Start with **New flow** or the **Disk space template**. Select a component from the controller's node library, add it, and configure its fields in the inspector. Drag a named output onto an input, or choose **Output port** and **Target node** and press **Connect nodes**. The editor lays out the saved graph by its connections when opened. Dragging a node moves it for the current view. Selecting **Inspect node** also works from the keyboard. The inspector lists each connection and can disconnect it or rename a node and its connected edges.

For a remote disk, select **Disk space on enrolled node** from the library, or change **Disk location** to **Enrolled node** in the disk space template. Choose the registered peer and its exact **Mounted filesystem**. The selector reads the chosen peer through the same inventory as **System → Storage**. An unavailable peer, a stale disk reading or an ambiguous mount is identified in the inspector. Changing peers clears the mount. Remote sampling intervals start at five seconds. The controller records the resulting events and delivers the reviewed outputs.

**Preview event** evaluates sample fields through the controller's installed components. Highlighted branches show exactly where the sample went. Each expected output shows its configuration and event data. **Use previous preview state** tests stateful behavior such as a disk warning followed by recovery.

**Save draft** writes a revision to the selected workspace. **Review activation** identifies the sources and outputs it will enable. An active revision keeps running when a newer draft is saved. A separate confirmation can send a previewed manual or incoming event to the active revision. **Recent events** contains the actual path, state, delivery statuses and native result IDs. An eligible delivery can be retried by its original account after review. **Review pause** stops the current activation. With live updates, new flow notifications appear on any open page in the current workspace and link back to the flow when you have access.

Resending the same event ID and data returns its existing receipt. A disk source samples the current reading at its recorded deadline. Transient threshold crossings or stack broadcasts can go unobserved during downtime. A delivery dispatched before a pause can still receive its acknowledgement. Inspect the native command ID for an unconfirmed result.

Studio's **Open in flow editor** opens the proposed graph with `?team=<id>&proposal=<id>` and the team's recorded stack. The team's readers can inspect the proposed graph and its fields. With catalog and preview access they can edit and simulate a local draft. Saving, activation and event delivery each require their corresponding permission.
