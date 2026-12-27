# Suggest and review changes

Open **Review** on a saved document. Select a passage and choose
**Suggest edit**. In the visual editor you can also select text and start
typing to fill in a replacement. Review mode keeps the saved document intact
while you work. The proposed text uses the document's Markdown notation.

| Goal | What to select | What to submit |
| --- | --- | --- |
| Replace words | The exact occurrence | New text with **Propose change** |
| Insert text | A cursor position | Text to insert with **Propose change** |
| Remove a passage | The exact occurrence | Clear the replacement and choose **Delete selection** |

The original and proposed text are shown in the review panel. **Show passage**
selects the current occurrence. Click an underline or an insertion marker
to focus a proposal. The panel also lists overlapping suggestions individually.
Use **Edit source** for ranges that span article windows or include invisible
Markdown syntax. Each side may contain up to 4,096 UTF-16 units.
The document and patch byte limits still apply.

## Decide

- **Accept** applies one range edit to the latest checked revision. History
  attributes the edit to the reviewer. **Accepted** retains the proposer
  and the reviewer.
- **Reject** closes the proposal without creating a document revision. Find
  it again under **Rejected**.
- **Detached** lists proposals whose anchors can no longer be verified.
  A conflicting edit or two insertions at the same gap can detach a proposal.
  You can reject it and propose a new change against the current text.
  Identical words elsewhere never become the target automatically.

Independent edits move a submitted proposal with the passage. If a revision
arrives while you are still composing, the editor keeps your unsent text.
Check the new selection and choose **Apply draft to current selection**
before submitting. A proposal draft stays in memory while you switch panels.
Submit it before closing the tab. Only confirmed proposals appear for
coauthors after reload.

After a lost response, choose **Retry** to submit the exact original request.
**Stop retrying** leaves the outcome unknown. Check the proposal list and
history before making another submission. Use **Sync now** to reload an open
page and the document after a missed notification.

## Application integration

Follow the [authoring setup](../../../README.md#collaborative-tiptap-editing-over-netron)
and [Titan Lumen review contract](../../../../titan-lumen/REVIEWS.md).
The built-in transport uses Netron subscriptions. **Review** is for proposing
edits to passages. With [editorial roles](WORKFLOW.md), both authors and
reviewers can propose an edit. Only an author can apply it to an unlocked
draft. The resulting revision still needs independent approval to be published.

A custom transport supplies both methods in `ResearchSuggestionTransport`.
The session provides `session.suggestions`, including for headless clients.
The example uses offsets in the confirmed source and an author-supplied replacement.

```ts
const api = session.suggestions;
const anchor = api?.anchor(from, to);
if (!api || !anchor) throw new Error('Review the saved selection again');
const proposal = {
  ...anchor, action: 'propose' as const,
  operationId: crypto.randomUUID(), patch: replacement,
};
const result = await api.write(proposal);
if (!result.success) throw new Error('Check the current document before resubmitting');
```

To accept, read the current page and present the proposed change to the reviewer.
Keep the page's revision and hash with the decision. Do not substitute newer
values if the document changes before the reviewer confirms.

```ts
const page = await api.list({ status: 'open' });
const selected = await askReviewer(page.suggestions);
if (selected && page.suggestions.includes(selected.item)) {
  const decision = {
    action: selected.approve ? 'accept' as const : 'reject' as const,
    id: selected.item.id, operationId: crypto.randomUUID(),
    baseRevision: page.headRevision, baseHash: page.headHash,
  };
  const result = await api.write(decision);
  if (!result.success) throw new Error('Review the current proposal again');
}
```

Listen for changes through `api.subscribe` and reload the visible page on
invalidation and document revision changes. Call the returned unsubscribe
function when the view closes. For comments and personal messages see
[discussions and notifications](DISCUSSIONS.md).
