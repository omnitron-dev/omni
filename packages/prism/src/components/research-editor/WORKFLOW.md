# From a draft to a published article

With [editorial roles in Titan Lumen](../../../../titan-lumen/WORKFLOW.md)
enabled, the editor shows a status button such as **Draft** or **In review**.
It opens **Review & publication**. The panel shows the saved revision,
the last publication, and a dated history of decisions. **Review** in the
toolbar still means [suggest an edit to a passage](REVIEWS.md).

| Who | What to do | What others see |
| --- | --- | --- |
| Author | Wait for **Saved**, open **Draft** and select **Submit for review**. Confirm the revision number. | The saved text is locked. Reviewers can discuss it and propose changes. |
| Independent reviewer | Read the submitted version. Select **Request changes** with an explanation, or **Approve revision**. | A request reopens the draft. The stage advances once it has enough approvals. The final stage clears the revision for publication. |
| Author | Open **Changes requested**, read the note and revise. Submit the saved revision again. | Previous decisions remain in the history. |
| Author | Choose **Withdraw submission** while in review or approved. | Editing resumes. Publishing requires a new review. |
| Publisher | Check the revision and approval, choose **Publish revision** and confirm. | The reader APIs now serve this snapshot, subject to document access. |

**View published copy** opens the reader version. The first subsequent edit
starts a new draft. The previous publication stays visible during that draft,
including after a review request, withdrawal or failed publication. Publishing
here changes the Lumen corpus. A static site that consumes the corpus has
its own build and deployment process.

The server returns capabilities for the signed-in participant and current
revision. Assigning multiple roles never authorizes self-approval. If an
author's local edits arrive after a lock, Prism keeps the edits and pauses
delivery. Wait for withdrawal or requested changes, then check the local text
before continuing. With auto-save enabled the queue resumes when editing
becomes available. A loss of access to the document ends the session.

## Design a review route

Open **Review & publication** on a draft and choose **Design review route**.
This action is available to authors granted a designer role by the host.
Start with a named template on the server to define which reviewer roles
the designer can use. See [Save a reusable route](../../../../titan-lumen/WORKFLOW.md#save-a-reusable-route)
for the host policy.

1. Give the template a unique name. Name the first stage, choose eligible
   roles and set **Reviewers** and **Approvals**. For example, use three
   reviewers and two approvals to allow one reviewer to abstain.
2. Choose **Add stage** for the next group. Drag a stage, use the move
   buttons or focus it and press Alt+↑ or Alt+↓. The selected stage keeps
   its rules when moved. A route allows eight stages, eight reviewers per
   stage and sixteen reviewer slots in total.
3. For a timed stage, set a deadline. Optionally ask for a reminder before
   it expires and an escalation at the deadline or after a grace period.
4. Choose **Save template**. Check the new stage order in the preview and
   choose **Submit for review** to assign people. Saving alone sends no tasks.

The corpus holds up to sixteen templates including those defined on the
server. To revise a template, save a new one with a different name.
In-progress submissions keep their original rules. If someone saves
another route first, check the latest list before submitting again.
If confirmation is lost, **Retry save** resends the original request.

The editor handles saving and conflicts. For a custom screen, use the
controlled builder with the designer and template names from one snapshot
of the workflow. Mount it only after the user opens the designer.

```tsx
import { useState } from 'react';
import {
  ResearchRouteBuilder, createResearchRoute, researchRouteError,
  type ResearchRouteDesigner,
} from '@omnitron-dev/prism/components/research-editor';

function RoutePreview({ designer, names }: { designer: ResearchRouteDesigner; names: string[] }) {
  const [route, setRoute] = useState(() => createResearchRoute(designer));
  const problem = researchRouteError(route, designer, names);
  return (
    <>
      <ResearchRouteBuilder value={route} onChange={setRoute} designer={designer} existing={names} />
      <output>{problem ?? 'Ready to save'}</output>
    </>
  );
}
```

Pass the validated definition and its original catalogue version to
`api.createTemplate(designer.version, route)`. Keep both until the server
acknowledges the save or reports a conflict.

### Choose between two paths

Choose **+ Choose a path by document content** in the designer. For
example, set **Measure** to **Formulas** and **At least** to 1. Under
**If matched**, add a mathematical review. Switch to **Otherwise** and
add the editorial check for articles without formulas. Each tab shows
its own stage count and order. Save after both paths are valid.

For each condition choose formulas, tables or source
length in UTF-16 units. Each path allows up to eight stages and sixteen
seats. Use distinct stage IDs across paths. For a custom designer with
an existing primary route and an authorized copy editor role, supply
the following definition.

```ts
const conditional = {
  ...route,
  branch: {
    when: { metric: 'formulaCount', atLeast: 1 },
    otherwise: [{ id: crypto.randomUUID(), label: 'Editorial review', roles: ['copy'] }],
  },
} as const;
```

[Lumen evaluates the saved source](../../../../titan-lumen/WORKFLOW.md#choose-a-review-path-from-the-saved-revision).
The submission preview shows the measurement and selected path. Code
examples do not count towards formula or table totals. Changing the text
requires a new preview. After submission, the history retains the choice
for that revision. For older hosts pass `branching={false}` to the
standalone builder. The built-in dialog checks `reviewTools.branching`.

### Split a path again

Select **Otherwise** in the example above. Change its stage to **Data
review**. Choose **+ Split this path**, set **Tables** to **At least** 1
and name its **Otherwise** stage **Editorial review**. A short prose
article without tables or formulas now needs only an editorial review.

```mermaid
flowchart LR
  A{Any formulas?} -->|Yes| M[Mathematical review]
  A -->|No| B{Any tables?}
  B -->|Yes| D[Data review]
  B -->|No| E[Editorial review]
```

The parent stays visible above the condition you are editing. Select
**Edit condition** to change its threshold. Each split keeps the current
stages under **If matched** and adds an independent alternative. Select
**Open unfinished path** to complete a hidden stage before saving.
Removing a split asks for confirmation and keeps the original first path.

Each template supports up to three levels and eight final paths. The
preview and history display the actual measurement for each decision in
order. The host signals support with `reviewTools.nestedBranching`.
When building a custom screen, pass this flag to `nestedBranching` and
follow the [nested template example](../../../../titan-lumen/WORKFLOW.md#refine-either-choice).

## Assign reviewers

Open **Submit for review**. If the host offers templates, choose a route
before selecting people. Changing the template clears previous selections.
Check each stage's vote requirement and deadline. Use the arrow keys and
Enter in each search field to assign a different eligible reviewer.

Choose **Auto-assign reviewers** to fill the entire route using current
and reserved work across the corpus. If you already picked someone,
choose **Replace current selections** to approve replacing your choices.
You can still change the proposed team before confirming the submission.
Only confirmation reserves seats and sends the first assignments.

The server checks up to 50 candidates per stage. If no complete match
is available, existing choices remain and you can search manually.
Headless clients can call `await api.suggestReviewers(reviewed, template.id)`
and display the returned `reviewerIds` on success. Omit the second
argument for a fixed route. See [directory and capacity rules](../../../../titan-lumen/REVIEWERS.md)
to configure availability and assignment limits.

For example, a journal may use **Research article** for a full submission
and **Correction** for a single editorial check. In the article route,
three scientists review the same saved text in parallel and two approvals
open copy editing.

```mermaid
flowchart LR
    A[Submit] --> B[Peer review · 3 reviewers]
    B -->|2 approvals| C[Copy editor]
    C -->|1 approval| D[Ready to publish]
    B -->|Request changes| E[Draft]
    C -->|Request changes| E
    A -->|Correction| C
```

**Review stages** shows the number of votes towards quorum. Everyone in
the active group receives an assignment. Another reviewer's approval
can arrive while your decision is open. When quorum is reached, remaining
votes close automatically. A request for changes before quorum reopens
the draft immediately. Publication still requires the publisher's action.

**Reassign** replaces one person who has not voted. It preserves completed
votes and the deadline. Review the updated route if an assignment changes
while a decision is open. History retains a snapshot of every decision.

If [automatic reassignment](../../../../titan-lumen/REBALANCING.md) is enabled,
the same history shows the service account and reason for a transfer.
Only pending votes can move. A transfer preserves the deadline, earlier
votes and the document revision. Check the latest team before retrying
a decision after a transfer.

## Delegate a review

An assigned reviewer can select **Delegate my review** before voting on
the active stage, choose an eligible replacement and give a reason. The
host must enable [delegation](../../../../titan-lumen/WORKFLOW.md#delegate-your-own-review).
After confirmation the replacement receives the task and the outgoing
reviewer loses that vote. The deadline, quorum and existing votes stay
the same. A seat can be delegated only once per submission. Authors can
still reassign the seat. The history records who transferred it and why.

For a custom interface, load candidates with
`api.reviewers(stage.id, query, 20, reviewed.templateId, 'delegate')`.
Use the saved workflow snapshot and selected user ID for the decision.

```ts
const command = api.command(reviewed, 'delegate', reason, { stageId: stage.id, reviewerId });
const receipt = await api.write(command);
```

The server derives the current reviewer from the session. Retry the same
command if the acknowledgement is lost. Refresh the assignment on conflict.

## Deadlines, reminders and escalation

The editor shows a relative time before a stage starts and a local date
and time once it opens. For example, a seven-day review with a one-day
lead sends one personal inbox reminder after six days to each eligible
reviewer who still needs to vote. Another person's vote or a transfer in
a future stage preserves your current task and its read status.
A late stage stays open and displays
**Overdue**. A deadline never supplies a missing vote. The server delivers
reminders even when the editor is closed. After downtime, it can send a
late reminder if the assignment is still active.

With **Escalate overdue reviews** enabled, the server sends the people
responsible for the review an inbox alert showing how many votes are
missing. Reaching quorum closes the alert and leaves it in the history.
The host provides [current escalation recipients](../../../../titan-lumen/INBOX.md#escalate-an-overdue-stage)
through `resolveEscalations`. Titan Scheduler checks on startup and every
minute by default. The deadline or grace period determines when an alert
becomes eligible. Delivery can be later. Devices receive updates through
Netron even when no editor is open, as long as the inbox is subscribed.

At publication the service checks every approval against current
permissions. If a completed reviewer is no longer eligible, withdraw
and submit a fresh round. A request for changes also starts a new round
on resubmission. Earlier approvals remain in the history.

## Review analytics

Choose **Review analytics** inside **Review & publication**. Compare
time to decision with the wait from approval to publication. The stage
bars show where time went and how many votes count towards quorum.
Delegation and partial votes keep the original start time. The deadline
ratio counts only decided stages with a deadline and reliable timestamps.
The average excludes withdrawn, ongoing and clock-skewed rounds.

The panel opens on the latest rounds for this document. Netron
notifications refresh the open view without polling. **Older rounds**
loads earlier decisions. Each summary describes the displayed page.
The server [verifies access and history](../../../../titan-lumen/WORKFLOW.md#measure-review-time)
before returning the report.

```tsx
import {
  ResearchReviewInsights, researchReviewMetrics, type ResearchReviewAnalytics,
} from '@omnitron-dev/prism/components/research-editor';

// Load a page with await api.analytics() when the user opens the panel.
function ReviewSummary({ report }: { report: ResearchReviewAnalytics }) {
  const summary = researchReviewMetrics(report);
  return (
    <section aria-label="Review analytics">
      <p>Votes still needed on the active stage: {summary.pendingVotes}</p>
      <ResearchReviewInsights report={report} />
    </section>
  );
}
```

Pass translated `labels` to customize the panel. When `report.more` is true,
pass `report.rounds.at(-1)!.first` to `api.analytics` to load the next page.

### Compare all documents

Publishers can open **Review analytics → All documents**. The report
counts accessible submissions across the workspace. Check **In review**
and **Overdue** to find waiting work. **Awaiting publication** counts
approved rounds that a publisher can still process. **Work by stage**
groups equal stage names across routes, largest open queue first. The
orange part of each bar marks overdue reviews. Counts are also in text.

Open **Filter report**, choose **Approval route** and enter either or both submission dates,
then **Apply filters**. Both calendar days are included in the browser's
time zone. A submission on the last day still counts if the decision
arrives later. The denominator is the full number of accessible documents.
The numerator counts documents with a matching submission. **Clear filters**
returns to the entire visible history. The selector includes archived
routes recorded on accessible submissions. If more than 50 are available,
use **Other template ID** to enter an exact ID.

### Compare periods and inspect the review queue

1. Open **Filter report**. Choose **Last 7 days**, **Last 30 days** or
   **Last 90 days**, or enter both dates. Enable **Compare periods**.
   The editor suggests the preceding calendar period of the same length.
   With no complete selection it starts with the last seven days and the
   seven before them. You can edit both pairs of dates.
2. Apply the filter. A and B use the same approval route, access checks
   and database snapshot. The table shows A minus B. Approval rate is
   approved rounds (including published rounds) divided by all decided
   rounds. The difference is in percentage points. A dash means there
   were no qualifying observations. Overlapping windows count a shared
   submission on both sides. Counts are absolute even for unequal periods.
3. In **Review trends**, choose a measure. The bars use the same vertical
   scale. A bar groups submissions by their start time. For example,
   **Published** shows how many submissions in that interval have since
   reached publication. Switching the measure uses the existing snapshot.
   Closed periods use at most seven intervals. A single day is split into
   shorter intervals. With all dates selected, the chart covers the latest
   14 local days while the totals still include the full history.
4. Select a bar with a pointer, Enter or Space to see the distinct documents
   behind that value. **View documents** uses the whole period for the
   chosen measure. A document with several submissions has one row. Expand
   the round count to see the outcomes in the selected window. The link
   opens the last matching review through the editor's `onOpenDocument`
   callback. Without host navigation the list remains readable.

The panel requests five rows at a time only while details are open.
On a live change it returns to the first page so rows from different
snapshots cannot be combined. A stale continuation gets one fresh read
from the beginning. A permission failure clears the list and report.

### Live updates and exports

**Live updates** appears after the dedicated Netron subscription has been
acknowledged and a fresh report has arrived. The panel follows accessible
documents even when no tab has them open. A server notification invalidates
the snapshot on a change or when a deadline passes. The client combines
bursts during a read into one follow-up request. It never polls. Closing
the panel releases this subscription without closing the editing socket.
On disconnect the panel clears its data. A new handshake precedes the next
read. **Refresh analytics** lets you retry a failed request.

**Export CSV** and **Export JSON** recheck access and fetch a fresh snapshot
of the applied filters. The file contains the server observation time,
scope, aggregate counts for both periods, the displayed time series and
up to ten stages from the selected period. Changing
filters, leaving the view or losing access cancels a pending download.
CSV uses UTF-8, UTC timestamps and milliseconds for durations. Spreadsheet
formulas in labels are escaped. JSON preserves the original labels and
stores timestamps and durations as milliseconds. Neither file contains
the template directory, revision history, individual reviewer identities,
document paths, detail pages or continuation cursors. In CSV the indexed
groups `trend[0]` and `comparisonTrend[0]` identify the first intervals.

For a custom dashboard, use `api.overview(filter)` when `api.supportsOverview`
and `reviewed.reviewTools?.overview` are both true. Direct reads are one-shot.
Omit `templateId` for all routes or pass `null` for unnamed submissions.
The interval starts at `from` (inclusive) and ends at `until` (exclusive).
Clear displayed data on logout, connection changes and authorization errors.

```tsx
import {
  ResearchReviewDashboard, exportReviewOverview,
  type ResearchReviewOverview, type ResearchWorkflow,
} from '@omnitron-dev/prism/components/research-editor';

function WorkspaceReviews({ report }: { report: ResearchReviewOverview }) {
  return <ResearchReviewDashboard report={report} />;
}

async function januaryCsv(api: ResearchWorkflow) {
  const report = await api.overview({
    from: Date.UTC(2026, 0, 1), until: Date.UTC(2026, 1, 1),
    boundaries: [Date.UTC(2026, 0, 1), Date.UTC(2026, 0, 16), Date.UTC(2026, 1, 1)],
    compare: {
      from: Date.UTC(2025, 11, 1), until: Date.UTC(2026, 0, 1),
      boundaries: [Date.UTC(2025, 11, 1), Date.UTC(2025, 11, 16), Date.UTC(2026, 0, 1)],
    },
    templateId: 'journal',
  });
  return exportReviewOverview(report, 'csv'); // { name, mime, body }
}
```

To inspect the second comparison interval pass
`details: { period: 'comparison', bucket: 1, metric: 'published', limit: 5 }`
on the same request. Use `report.details?.next` as `details.after` for
the next page, keeping the other parameters unchanged.
See [document detail pages](../../../../titan-lumen/REVIEW-DETAILS.md),
[report scope and timing rules](../../../../titan-lumen/WORKFLOW.md#compare-reviews-across-the-corpus)
and [Netron subscriptions](../../../../titan-lumen/OVERVIEW-PUSH.md).

## Connect the editor

Follow the [Netron setup](../../../README.md#collaborative-tiptap-editing-over-netron).
Use the same role policy and migrations 001–014 on every writer. The host
controls the directory, document permissions and authenticated socket.
Without a configured workflow the panel stays hidden.

Use `liveEdit.workflow.stages` for one route or `liveEdit.workflow.templates`
for a list of named routes. Both use `resolveReviewers`. Leave these
settings out for an independent approval without assignments.
The [journal configuration](../../../../titan-lumen/WORKFLOW.md) includes
a complete two-template example. For `remindBeforeMs`, `escalateAfterMs`
or `routeDesigner.scheduling` register [Titan Scheduler](../../../../titan-lumen/INBOX.md#run-the-scheduler).
A deadline with only `dueInMs` needs no scheduler.

Headless clients with the journal configuration can search each stage
using `await api.reviewers(stage.id, query, 20, template.id)`. Submit
the chosen IDs in stage order, with all seats of each group together.

```ts
const template = reviewed.templates?.find(t => t.id === 'article');
if (!template || !reviewed.capabilities.submit) throw Error('Review unavailable');
const request = api.command(reviewed, 'submit', note, {
  templateId: template.id,
  reviewerIds: [firstScientist, secondScientist, thirdScientist, copyEditor],
});
const receipt = await api.write(request);
```

Omit the template ID for an unnamed route. The command carries the
selected route's policy fingerprint. If the policy changes, reload the
form and choose again. To transfer a group seat, supply
`api.command(reviewed, 'reassign', note, { stageId, previousReviewerId, reviewerId })`.
Omit `previousReviewerId` for a single reviewer.
An intermediate approval still has status `submitted`. Use the returned
capabilities to decide which actions to show.

A new decision includes the workflow version as well as the document
revision and hash. A withdrawal and resubmission of unchanged text will
invalidate the earlier review. After a connection failure, **Retry** reuses
the exact command. If delivery is uncertain, check the history before
starting a different action. An unsent review note stays in memory while
the dialog is closed, including during text conflict resolution. A change
to the reviewed text prevents submitting the old decision. Save or cancel
the note before leaving the tab.

For a headless surface, keep the object returned by `command` until the
server answers. Capture the workflow from the screen the user read.

```ts
import type { ResearchCollaboration, ResearchWorkflowState } from '@omnitron-dev/prism/components/research-editor';

function prepareApproval(session: ResearchCollaboration, reviewed: ResearchWorkflowState) {
  const api = session.workflow;
  if (!api || !reviewed.capabilities.approve) throw new Error('Approval unavailable');
  const decision = api.command(reviewed, 'approve');
  return () => api.write(decision);
}
```

Check `success`. A conflict calls for a fresh review of the current state.
When `publicationBlocked` is set, ask the corpus owner to check document
and theorem IDs, markup and corpus limits. A new approval does not correct
a duplicate ID.

## One inbox for many documents

The built-in **Notifications** button collects mentions, replies and
decisions for accessible documents in the current corpus. The current
reviewer receives their assignment automatically. Set
[`resolveRecipients`](../../../../titan-lumen/INBOX.md) for additional recipients.
The host can pass `onOpenDocument` to open a destination in another tab
and forward the link to the new editor's `notification` prop. Without a
router, other documents remain readable in the inbox but their jump
actions are unavailable.

To keep the inbox available even when no article is open, create one
`ResearchInbox` per authenticated corpus connection. Render it in the
application header and hide the editor's own button.

```tsx
import {
  CollaborativeResearchEditor, ResearchInbox, ResearchNotificationCenter,
  type ResearchCollaboration, type ResearchNotificationLink,
} from '@omnitron-dev/prism/components/research-editor';

type Props = {
  inbox: ResearchInbox;
  session?: ResearchCollaboration;
  destination?: ResearchNotificationLink;
  open: (link: ResearchNotificationLink) => void;
};

export function ReadingRoom({ inbox, session, destination, open }: Props) {
  return (
    <>
      <header><ResearchNotificationCenter inbox={inbox} onOpen={open} /></header>
      {session && <CollaborativeResearchEditor session={session}
        hideNotifications notification={destination} />}
    </>
  );
}
```

Create `new ResearchInbox(transport)` once using the same Netron transport
as the sessions. The host's `open` handler selects or opens a session by
`link.docId` and saves the link as `destination`. Preserve other tabs'
unsaved work. Links carry identifiers, never message bodies. Pass a new
link for each navigation. On sign-out unmount the center, revoke open
sessions and retire their transport before connecting another account.

A separate `lumen:live-inbox` subscription refreshes the list on every
connected device for the signed-in account. Opening an item on a phone
also updates the laptop's unread count. After reconnecting, a fresh
read follows the subscription acknowledgement. Clients ignore late
responses from the previous connection. An access denial closes the
subscription. Create a fresh inbox for a new authenticated session.

**Mark all as read** applies to accessible deliveries through the
server's snapshot boundary. New arrivals stay unread. The bell counts the
first unread page and shows a plus if more pages can be checked.

For a different notification source, import the controlled
`NotificationCenter` from `@omnitron-dev/prism/components/alert`.
It accepts the visible items, filters, paging and action handlers. The
host supplies read receipts and navigation. In Omnitron Console the
same component presents operational alerts and workspace flow messages.
Reading an alert never acknowledges the incident.
