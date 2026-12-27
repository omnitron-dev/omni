# Recovering edits after a reload

Enable local drafts only for documents the signed-in author is allowed to
keep offline. The host supplies the authenticated user, corpus and canonical
document identifiers. Pass a stable ID for **one workspace tab**. Restore it
on reload and allocate a new ID when duplicating a tab. Browsers can copy
session storage into a new window.

```tsx
import {
  CollaborativeResearchEditor,
  ResearchCollaboration,
  openResearchDraft,
  type ResearchDraftScope,
  type ResearchEditTransport,
} from '@omnitron-dev/prism/components/research-editor';

export async function openPaper(
  scope: ResearchDraftScope,
  transport: ResearchEditTransport,
  accessRevoked: AbortSignal
) {
  const draftStore = await openResearchDraft(scope);
  const session = new ResearchCollaboration({ docId: scope.docId, transport, draftStore });
  accessRevoked.addEventListener('abort', session.revoke, { once: true });
  if (accessRevoked.aborted) session.revoke();

  return {
    editor: <CollaborativeResearchEditor session={session} />,
    session,
    // Call after detaching views and finishing any active synchronization.
    async leave() {
      if ((await session.flushDraft()) === 'error') {
        throw new Error('The latest local copy could not be confirmed.');
      }
      accessRevoked.removeEventListener('abort', session.revoke);
      draftStore.close();
    },
  };
}
```

Create the session once in the document-open flow. For example, a host with
stable workspace tabs can pass `slotId: workspaceTab.id`. Abort the signal
on logout, principal change or an access revocation event. A normal tab close
keeps pending edits. An explicit revocation hides the text immediately and
requests erasure of **all slots for that author, corpus and document**.
Close or revoke each document that is leaving the authorized workspace.

## Recovery and failures

- `listResearchDrafts({ userId, corpusId, docId })` lists slot IDs, update
  times, base revisions, pending counts, any review state and a
  `hasFormula` flag for open equation dialogs, newest first.
  After authorization, let the author select a saved slot to resume.
- The checkpoint includes the base text, its revision and SHA-256, the local
  text, ordered UTF-16 edits, the outstanding operation ID, editing limits
  and any merge in progress. For a three-way review the checkpoint also
  stores the common ancestor, verified remote ranges and decisions on
  individual overlaps. A lost acknowledgement can be reconciled
  using the original ID. A human merge still needs confirmation.
- `session.getSnapshot().storage` describes the local copy. `saved` confirms
  the IndexedDB commit. Check `pending` separately for server delivery.
  Await `session.flushDraft()` before intentional navigation. Keep the
  editor available on failure and offer a retry. Browsers can terminate a
  tab before asynchronous unload work finishes.
- A failed write preserves the previous complete checkpoint. If two
  editors reuse a slot, the stale writer gets `ResearchDraftConflictError`.
  Keep the unsaved text for review before reopening that slot. Raw store
  users must call `load()` before replacing or clearing an existing copy.
- `revoke()` rotates a generation in the same transaction that deletes
  the slots. Other live tabs receive `onRevoke` through BroadcastChannel.
  A suspended writer still gets `ResearchDraftRevokedError` on its next
  operation. A stale handle cannot erase a later authorized session.

## Storage boundaries

IndexedDB contains the original text. It is readable by scripts on the same
origin. Use a secure browser context and an appropriate device policy.
Keep credentials in the host transport. Never include tokens in IDs or
document content. Revocation requires delivery of the event to a device.
A disconnected device cannot learn about a remote permission change until
it reconnects. The server checks authorization before returning or committing
edits.

The base, local copy, optional common ancestor and optional merge each
have an 8 MiB UTF-8 ceiling.
A checkpoint accepts up to 4,096 pending edits and 8 MiB of combined insertions.
The server may set smaller editing limits. Browser quota, user storage
settings and site-data eviction also apply.

The editor checks the queue before accepting an edit. A continuous run of
typing can extend the last unsent insertion. On `draftLimit` the latest
edit has not been applied. Copy the source if needed and synchronize the
pending changes before continuing.

An authorized draft opens while Netron is connecting. A pending operation
can leave the device once its ID and exact payload are durably stored. Later
typing can continue to save independently. If removal of an acknowledged
draft fails, use **Sync now** to retry cleanup. When reopening an unfinished
merge, review the latest saved version before submitting it.

## Equation drafts

The [equation dialog](FORMULAS.md) shares the same private store, writer
generation and conflict checks. A slot with `pending: 0` and
`hasFormula: true` contains an unapplied expression. Do not clear that
slot when the last document edit reaches the server. The session keeps
the checkpoint until the author applies or cancels the formula. Waiting
for `session.flushDraft()` also covers these changes.

The optional `ResearchDraft.formula` holds the input, equation kind,
insertion or edit mode and a half-open UTF-16 range in the saved local
text. The range includes the original selection or TeX. It becomes
`null` if a merge, reset or overlapping edit breaks continuity. The
remaining input is available for copying only. A checkpoint with no
queued edits requires a formula and exact equality between the local
text and verified base. Formula inputs and original selections are each
limited to 65,536 UTF-16 units. The journal accepts incomplete LaTeX
so the author can finish it later.
