# Comments on a passage

Select the relevant words in **Visual** or **Edit source** and open
**Comments**. Review the quoted text, enter a comment and choose
**Post comment**. Ctrl+Alt+M opens the panel. Ctrl+Enter or Command+Enter
posts from the text field. The panel becomes available when the document
has a confirmed revision. Save pending document edits before commenting.

**Show passage** selects that occurrence, including in another window of a
large article. If the selection spans separate windows or cannot be mapped
to an editable visual range, the editor opens the exact Markdown range.
You can also click a highlighted passage to open its discussion. Overlapping
discussions remain individually accessible from the panel.

Open **Read discussion** or the reply count to read the thread and post a
reply. Use **Resolve thread** to move the conversation out of the open list.
Find it under **Resolved** and choose **Reopen thread** to continue. Replies
and status changes leave the document's history and undo stack untouched.

## What happens after an edit

| Edit | Result |
| --- | --- |
| Text inserted before the passage or at its left edge | The passage moves forward by the inserted length. |
| Text inserted at the right edge | The new text stays outside the quote. |
| Text changed inside the passage, or the whole passage removed | The conversation keeps its quote, with no live selection. |
| An editor replaces the document without an exact operation chain | The link is detached even if the same words occur in the new version. |

For a detached discussion, review the original quote, select a new passage,
then choose **Reattach to selection**. This explicitly changes the link for
all participants. Identical words elsewhere never cause automatic relinking.

When the document changes while you compose a new comment, select the passage
again and confirm **Use selected passage**. A concurrent reply or resolution can
invalidate the thread version. Review the refreshed thread and post again.
If delivery is uncertain, **Retry** reuses the same operation ID. **Stop retrying**
abandons that attempt. Check the thread before making a new submission.

## Mention a coauthor

Type **@** and a name or use **Mention coauthor**. Choose an entry with
the arrow keys and Enter, or click the name. Escape closes the list.
Check the selected recipients below the input before posting. Pasted handles
and email addresses are ordinary text. Editing through a selected handle
removes the link. Select it again to address the person.

The server sends one private notification per recipient and message. Replies
reach the original author and previous respondents. An explicit mention takes
precedence when the same person also participates in the thread. The sender
does not receive a copy.

## Read replies

**Notifications** shows messages from the documents you can access in this
corpus. [Connect document navigation](WORKFLOW.md#one-inbox-for-many-documents)
to open other documents directly. Older document-only transports show only
the current document. The badge counts the first unread page. A trailing
plus means there are more pages to check. Choose
**Open discussion** to mark the notification as read and jump to its message,
or **Mark as read** to stay in the inbox. **All** includes read items.
The server saves read state across tabs and reconnects.

Configure [the document directory](../../../../titan-lumen/NOTIFICATIONS.md)
with `liveEdit.resolveMentionTargets`. Without it, the picker has no matches
and replies still notify participants. A custom transport must implement
`ResearchNotificationTransport` alongside `ResearchDiscussionTransport`.
The public `session.notifications` exposes `targets`, `list`, `markRead`
and `subscribe`. Forward only explicitly chosen accounts via the optional
`mentions` property of a create or reply operation. Each `{userId, from, to}`
identifies an exact, standalone `@userId` in the submitted comment. Use
ordered half-open UTF-16 ranges and at most 16 mentions per message.

## Host integration

Follow the [collaborative editor setup](../../../README.md#collaborative-tiptap-editing-over-netron)
and [Titan Lumen migration and authorization guide](../../../../titan-lumen/README.md#discuss-a-passage).
The built-in Netron transport uses the same authenticated document subscription.
A custom transport exposes the panel by implementing all three methods on
`ResearchDiscussionTransport`. The editor reads the displayed page on demand.
A `discussions` notification contains no text and triggers no document log read.
After reconnect, the editor reads the current page again. Localize the controls
through `CollaborativeResearchEditor.labels`.

The following example assumes a connected session, two absolute source
offsets from the same confirmed revision, and a body provided by the author.

```ts
const api = session.discussions;
const anchor = api?.anchor(from, to);
if (api && anchor) {
  const request = {
    action: 'create' as const,
    operationId: crypto.randomUUID(),
    ...anchor,
    body,
  };
  const result = await api.write(request);
  if (result.success) {
    const detail = await api.get(result.id);
    // Display the authorized thread and its first page of replies.
  }
}
```

Use half-open UTF-16 offsets in the original Markdown, including CRLF.
A quote can contain up to 4,096 UTF-16 units. Comments and replies are plain
text up to 4,000 units. Thread IDs are scoped to the document. For
`api.list({ status: 'open' })`, continue with the last thread ID as
`beforeId`. For `api.get(id, afterId)`, continue with the last reply ID.
Follow `more` even on short pages. Each action on an existing thread needs
its latest `version` and a distinct `operationId`. Reuse an ID only with the
identical request after an uncertain response.

The server checks authorization for current and referenced historical
content. A hidden historical context makes the page unavailable. A revoked
document ends the editor session. Submitted comments live in the authoring
database. Unsent comment and reply text stays in the current view's memory
and is lost on reload. Escape closes the panel and returns focus to
**Comments**. Unsent text survives closing the panel and activates the
browser's page-leave warning. The private formula draft store is separate.
