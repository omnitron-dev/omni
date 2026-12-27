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

## Assign reviewers

Open **Submit for review**. If the host offers templates, choose a route
before selecting people. Changing the template clears previous selections.
Check each stage's vote requirement and deadline. Use the arrow keys and
Enter in each search field to assign a different eligible reviewer.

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

## Connect the editor

Follow the [Netron setup](../../../README.md#collaborative-tiptap-editing-over-netron).
Use the same role policy and migrations 001–012 on every writer. The host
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
