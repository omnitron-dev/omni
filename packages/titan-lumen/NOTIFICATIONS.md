# Mentions and private notifications

A writer can mention a collaborator when opening a discussion or replying.
A reply also notifies the original author and everyone who has replied.
The sender never receives their own notification. Repeating a mention, or
mentioning a participant, produces one inbox entry with kind `mention`.
Someone who was only mentioned receives later replies once they participate.

Apply `lumenNotificationMigration` (006), `lumenWorkflowMigration` (007),
`lumenInboxMigration` (008), `lumenStageMigration` (009),
`lumenReminderMigration` (010), `lumenEscalationMigration` (011),
`lumenRouteMigration` (012), `lumenReviewerLoadMigration` (013) and
`lumenRebalanceMigration` (014)
after the [authoring migrations](README.md)
through `lumenSuggestionMigration` (005) before enabling these methods on any
writer. See the [corpus inbox](INBOX.md) for cross-document delivery and read
boundaries. Existing posts retain their text and operation receipts. Migration does
not scan old prose for handles or send retroactive notifications. Downgrade
refuses to drop a nonempty inbox.

## Connect a document directory

Supply `liveEdit.resolveMentionTargets` on the server. Without it,
autocomplete returns an empty list, explicit mentions are refused and ordinary
replies still notify participants. Public cursor IDs are ephemeral. Keep the
directory separate from cursor sharing.

The following example uses an application function named
`discoverableCollaborators`. Scope its results to the authenticated author's
current directory visibility, corpus and document. Include only authorized
editors with stable, non-recycled IDs that may appear in shared comments.
The exact-ID branch must enforce the same visibility rules as search.

```ts
import type { LiveMentionResolver } from '@omnitron-dev/titan-lumen';

const resolveMentionTargets: LiveMentionResolver = async ({
  corpusId, docId, author, userIds, query, limit,
}) => {
  const people = await discoverableCollaborators(corpusId, docId, author);
  return people
    .filter(person => person.userId !== author)
    .filter(person => userIds
      ? userIds.includes(person.userId)
      : person.userId.toLowerCase().includes(query.toLowerCase()))
    .slice(0, limit)
    .map(({ userId, roles }) => ({ userId, roles }));
};
```

For a large directory, apply the filters and limit inside its database query.
The server requests up to 51 search results to determine `more`. Before
writing, it requests only the distinct selected IDs. Lookup runs outside the
write transaction. Inside the transaction the server checks the latest
document, original discussion and active anchor against the resolved roles.
The RPC returns only `{ userId }` per candidate. Keep roles, contacts and
other account metadata private.

## Address a comment

All methods require a verified Netron caller with `lumen.documents.write`
and access to the complete current document. Start with
`listLiveMentionTargets({ docId, query: 'bea', limit: 8 })` and insert the
chosen literal. Pass explicit half-open UTF-16 ranges into the exact body
sent over the wire. Keep them ordered, non-overlapping and aligned with
standalone handles. In this example the emoji occupies two code units.

```ts
const reply = {
  docId, action: 'reply' as const, id: thread.id, version: thread.version,
  operationId: crypto.randomUUID(),
  body: '📘 @bea, please check the proof.',
  mentions: [{ userId: 'bea', from: 3, to: 7 }],
};
const receipt = await lumen.writeLiveDiscussion(reply);
```

Use the same `mentions` field with [a new thread](README.md#discuss-a-passage).
At most 16 occurrences are accepted per message. Plain `@bea` without a
range stays text. A name embedded in an email address, an unlisted account,
a self-mention or a malformed range is rejected. A reply cannot add a
recipient who lacks access to the original context. Render stored ranges
from `thread.mentions` or `replies[i].mentions` without guessing new handles.

## Read and resume

```ts
const page = await lumen.listLiveNotifications({ docId, unreadOnly: true, limit: 20 });
const item = page.notifications[0];
if (item) {
  const discussion = await lumen.getLiveDiscussion({
    docId, id: item.threadId,
    ...(item.version > 1 && { afterId: item.version - 1, limit: 1 }),
  });
  const selected = item.version === 1
    ? discussion?.thread
    : discussion?.replies.find(reply => reply.id === item.version);
  if (selected) await lumen.markLiveNotificationRead({ docId, id: item.id });
}
```

Each document and recipient has an independent descending ID sequence.
Use the last notification ID as exclusive `beforeId` when `more` is true.
Pages contain at most 50 entries. Their size can shrink under the historical
snapshot budget. Each entry includes the message body, author, creation time,
kind, read state, thread ID and original version. Use the version to select
the exact reply even after later state changes.

The server checks the current document and the relevant historical snapshots
before listing or marking entries. A hidden historical context fails the page
with 404. Clear that view without discarding an otherwise authorized editing
session. For a 401 or 403 revoke the session and clear all private state.
A repeated read acknowledgement succeeds. An absent ID returns
`{ success: false }` without disclosing any other inbox.

The action receipt and deliveries commit in one transaction. After a lost
response, retry the same operation ID and unchanged payload. The server
checks access on replay, returns the receipt without another directory lookup
and sends no duplicate notification. A changed payload conflicts.

Use the [existing live subscription](README.md#live-updates-without-polling).
A `notifications` task wakes only the recipient's authorized views of that
document, including other tabs after marking a message read. A task carries
the subscription ID and type. Read the inbox after admission, on wake-up,
after document changes and on reconnect. A signal can coalesce or disappear
after a committed transaction. The durable inbox is authoritative. Restrict
the shared event channel to trusted server instances because the private
routing hashes are stable identifiers.
