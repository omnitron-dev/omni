# Editing research tables

Select a GFM table in the visual editor, then choose **Edit table**. A
table that spans several article pages opens its grid automatically. Each
continuation shows the same header. Editing a heading on any page changes
the single original heading.

## Working in the grid

- Select a heading, enter a replacement and press **Apply** or Enter.
  Escape dismisses the dialog. Inline Markdown and TeX stay available in
  the heading and cell fields. Enter a literal pipe as `\|`.
- Select a body cell to choose the active row and column. The toolbar
  reports the current coordinates. Row numbers are local to the displayed
  article page. **Earlier rows** and **Later rows** browse groups within
  that page.
- Open **Row actions** to insert a row above or below, move it up or down,
  or delete it. Moving the last row down can cross into the next page of
  the same table.
- Open **Column actions** to insert, move or delete a column or set its
  alignment. Moving a column carries the header, alignment and every row,
  including rows on other pages. Deletions require confirmation.
- Use Tab to reach fields and action buttons. Enter or Space opens a menu,
  arrow keys move through the options, and Escape closes it.

## Undo and synchronization

A complete table uses TipTap's native undo and redo history. A structural
change replaces the selected table block in a single transaction and
preserves adjacent source, including compact separators, BOM and CRLF.
Undo uses the original operation range for repeated rows.

For a table spanning pages, **Undo table change** reverses the latest grid
operation. **Redo table change** reapplies it. This control stays available
if the table shrinks to one page. It expires on a different source edit or
when the visual article editor unmounts. The session still owns pending
changes across view switches.

Each structural operation produces one UTF-16 range for the collaboration
session. A column change may cover almost the entire table. The grid checks
both the replacement and its inverse against the server's UTF-8 patch limit
when supplied. The session also enforces document and offline queue limits.
A quote inside a replaced range may require review.

## Limits

The grid handles up to 128 columns and one source line per row. Column
operations require matching column counts across all rows. Deleting the
last column, introducing an unescaped separator or making an edit that
cannot be parsed safely leaves the original text intact. Compact tables
may gain outer pipes when a single remaining column would otherwise become
a Markdown heading.

For multi-page structural changes the editor checks bounded fragments and
validates the candidate article before submitting. A change of session,
source or active page during that work invalidates the pending operation.
If an operation exceeds the server's single-patch limit, reduce the size of
the change or arrange a larger authorized editing budget. The editor never
sends a partial column update.

## Localization

Override grid strings through `ResearchEditor.labels`. A collaborative
host can set ordinary table labels through `editor.labels` and continued
table labels through `labels` on `CollaborativeResearchEditor`. Shared
keys include `header`, `cell`, `columnMenu`, `rowMenu`, `tableLimit` and
`tableInvalid`. The continued grid also accepts `undoTable` and
`redoTable`.
