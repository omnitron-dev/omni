# Open the documents behind a review metric

A publisher can inspect the documents behind a total or a point on the
[review chart](WORKFLOW.md#compare-reviews-across-the-corpus). Include
`details` in `Lumen.getLiveReviewOverview` to get one page alongside the
totals. Omitting it keeps the response aggregate-only.

## Inspect a comparison interval

This example asks which documents had an overdue review submitted on the
second day of the comparison period. All dates are UTC in this example.
Use the actual chart boundaries for the reader's time zone.

```ts
const day = (d: number) => Date.UTC(2026, 3, d);
const filter = {
  from: day(3), until: day(5), boundaries: [day(3), day(4), day(5)],
  compare: { from: day(1), until: day(3), boundaries: [day(1), day(2), day(3)] },
};
const details = {
  period: 'comparison', bucket: 1, metric: 'overdue', limit: 20,
} as const;
const report = await lumen.getLiveReviewOverview({ ...filter, details });
const page = report.details!;
for (const { docId, pendingVotes, latest } of page.items) {
  showReviewLink({ docId, pendingVotes, revision: latest.revision, version: latest.version });
}
if (page.next) {
  const next = await lumen.getLiveReviewOverview({
    ...filter, details: { ...details, after: page.next },
  });
  showNextPage(next.details!);
}
```

The report, its comparison, the chart and the document page share one
database snapshot. The server applies the same template filter to both
periods. Selecting a chart interval changes only the document list.
`report.filter` contains the report filters. Keep the details query in the
view that requested it.

| Field in `details` | Effect |
| --- | --- |
| `period` | Defaults to `primary`. Use `comparison` only with `compare`. |
| `bucket` | Zero-based index in the selected period's boundaries. The first boundary is inclusive and the next exclusive. Omit to use the entire period. |
| `metric` | Omit for all reviewed documents in the chosen interval. Supported values are `active`, `overdue`, `awaitingPublication`, `published`, `approved`, `changesRequested` and `withdrawn`. |
| `limit` | Documents per page, 1–50. Defaults to 20. |
| `after` | Use the previous page's opaque `next` cursor. Omit on the first read. |

## Interpret the numbers

`details.total` counts distinct documents with at least one matching round.
A document with three published rounds contributes three to the publication
count and one to the list. Without a metric, the list total equals
`reviewedDocuments` in the selected period or bucket.
`approved` includes both published rounds and rounds awaiting publication.

Each item gives the current `headRevision` and counts for **all** accessible
rounds of that document in the selected interval and template. The
`metric` selects documents and the target of `latest`. For example, if a
document was returned for changes and then published, choosing
`changesRequested` links to the return decision while the row still counts
the publication. `latest.version` is the newest matching workflow event
number. `latest.revision` identifies the reviewed text. The latest action
may be `approve` while the outcome remains `active` if other votes are
still required. Periods use submission time, available as
`latest.startedAt` in Unix milliseconds.

## Keep pages consistent

The server requires publisher access and checks both host and authoring
permissions on the current document and each reviewed revision. The page
contains authorized document paths, counts and review metadata. It omits
Markdown, notes, source hashes, actor IDs and reviewer assignments.
Opening the linked document still requires a fresh access check.

Pages follow the database's document path order. Use the same publisher,
corpus and filters for each continuation. Changes to the visible list,
its review counts or its link targets invalidate the cursor. Text-only
autosaves that preserve visibility leave it usable. Fetching a page always
checks permissions again.

A malformed request returns 400. On a stale cursor (409), discard the
current page and request the first page with the same filters. On a
[live invalidation](OVERVIEW-PUSH.md), clear saved cursors before loading
the refreshed view.
