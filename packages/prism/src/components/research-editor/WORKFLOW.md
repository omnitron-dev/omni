# From a draft to a published article

With [editorial roles in Titan Lumen](../../../../titan-lumen/WORKFLOW.md)
enabled, the editor shows a status button such as **Draft** or **In review**.
It opens **Review & publication**. The panel shows the saved revision,
the last publication, and a dated history of decisions. **Review** in the
toolbar still means [suggest an edit to a passage](REVIEWS.md).

| Who | What to do | What others see |
| --- | --- | --- |
| Author | Wait for **Saved**, open **Draft** and select **Submit for review**. Confirm the revision number. | The saved text is locked. Reviewers can discuss it and propose changes. |
| Independent reviewer | Read the submitted version. Select **Request changes** with an explanation, or **Approve revision**. | A request reopens the draft. Approval advances to the next reviewer or clears the revision for publication at the last stage. |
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

## Assign reviewers

If the host enables ordered review stages, **Submit for review** opens a
picker for each stage. For example, choose one person for scientific
review and a second for copy editing. Search uses the host's directory.
Only eligible people appear. Use the arrow keys and Enter to select a
result. Confirm after every stage has a different reviewer.

The first reviewer receives a **Your review** notification. After their
approval, the next person can decide on the same revision. Check
**Review stages** to see who has approved and who is next. **Reassign**
changes one outstanding assignment and preserves completed decisions.
If this happens while a decision is open, close it and review the
updated route. The history retains the assignments at each decision.

At publication the service checks every approval against current
permissions. If a completed reviewer is no longer eligible, withdraw
and submit a fresh round. A request for changes also starts a new round
on resubmission. Earlier approvals remain in the history.

## Connect the editor

Follow the [Netron setup](../../../README.md#collaborative-tiptap-editing-over-netron).
Use the same role policy and migrations 001–009 on every writer. The host
controls the directory, document permissions and authenticated socket.
Without a configured workflow the panel stays hidden.

Configure `liveEdit.workflow.stages` and `resolveReviewers` together on
the server. Leave both out for a single independent approval without
assignments. A headless client can search with
`await api.reviewers(stage.id, query)`. Pass the selected IDs in
`reviewed.stages` order to
`api.command(reviewed, 'submit', note, { reviewerIds })`. The command
includes the server's `reviewPolicy` fingerprint. If a stage changes
while the picker is open, confirm the new order and choose again. To change a
pending reviewer, use
`api.command(reviewed, 'reassign', note, { stageId, reviewerId })`.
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
