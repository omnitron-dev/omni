# Editing equations in a research document

`ResearchEditor` and the visual mode of `CollaborativeResearchEditor`
include a local MathLive field, LaTeX source and a KaTeX preview. The
host can pass `math.locale`, `math.maxLength` and `math.labels` to the
editor. A collaborative host passes these settings through `editor.math`.

## Insert an equation

Place the caret in a paragraph. Choose **Inline equation** to insert a
formula at the caret or convert a single selection of plain text.
**Display equation** inserts a separate block after the current block.
It can also replace an empty paragraph. The slash menu's **Equation**
entry opens the display editor.

Use a template for a fraction, square root, exponent, subscript, sum,
product, integral, limit, matrix or piecewise expression. A selected
expression fills the first slot. Otherwise the template supplies editable
example values. Symbol buttons insert Greek letters, operators and
relations. Both toolbars follow the last input surface used. In the
source field, the first slot of an inserted template is selected for
replacement.

The preview uses the reader's rendering engine. Fix any syntax error
before choosing **Apply**. One application creates one document
transaction. **Cancel** discards the open dialog's draft.

## Edit an existing equation

Select an equation to edit it directly with MathLive. Direct input updates
the document as you type. Choose **Edit equation** in the document toolbar
to open a separate draft with templates and a preview. Canceling this
draft preserves any earlier direct edits. Opening and closing an unchanged
formula preserves its original TeX, even when MathLive displays a normalized
expression.

| Action | Keyboard |
| --- | --- |
| Open the inline editor or edit the selected formula | Ctrl or Command + Shift + M |
| Open the display editor | Ctrl or Command + Alt + Shift + M |
| Enter inline math from the adjacent text caret | Left or Right arrow |
| Navigate a template or symbol toolbar | Tab to enter, then Left, Right, Home or End |
| Confirm a dialog | Ctrl or Command + Enter |
| Cancel a dialog | Escape |
| Leave direct input and retain the edit | Escape or **Return to document** |
| Undo a committed change | Ctrl or Command + Z in the document |

## Collaboration and long articles

The dialog tracks the selected formula by its absolute UTF-16 interval.
The editor moves that interval through exact nonoverlapping changes, including
changes before the current page. If another author edits the same expression
the dialog disables **Apply** and retains your draft for copying. Reopen
the latest expression before merging your changes. Access revocation closes
the editor.

The [paged editor](WINDOWS.md) keeps the dialog open while a change
spanning multiple pages rebuilds the index. Continue typing while the
editor finds the page containing the updated range. **Apply** becomes
available once the page is ready. If the target is lost, select and copy
the draft from **LaTeX source**.

## Recover a formula after reload

With [private drafts](DRAFTS.md) enabled, the collaborative editor saves
the open dialog in the same workspace slot as the document. The dialog
shows when the device confirms the save. Reload with the same authorized
user, corpus, document and slot to resume in visual mode. For a long
article, the editor opens the page containing the tracked interval.
An unfinished expression such as `\frac{1` survives reload. A document
can show zero pending edits while a formula is saved privately.

Only **Apply** changes the document. **Cancel** removes the formula
checkpoint while preserving other pending edits. A cursor reset, an
overlapping edit or a manual merge breaks the association with the
original range. Copy the expression from **LaTeX source**, dismiss the
dialog and select the intended location again. The editor never searches
for another occurrence of the same TeX.

Without a draft store, apply or copy your input before reloading.
Revoking access dismisses the dialog, removes the session copy and
requests erasure of the document's private slots on this device.

## Supported input

Inline formulas occupy one source line. Display formulas can span lines.
The document parser verifies the resulting Markdown and neighboring
content. Select ordinary text rather than a range across markup or multiple
blocks. Equations with unsupported metadata remain preserved in their
original source block.

MathLive loads on demand. If it is unavailable, the source field,
templates and preview remain available. Validation uses strict KaTeX
syntax with untrusted commands disabled and bounded expansion. It checks
renderability only. Custom MathLive macros may require expansion into
supported TeX before application. The field defaults to 65,536 UTF-16
units. The collaborative draft limit is 65,536 UTF-16 units, even if
the host permits longer standalone input. The editor, article index and
collaboration server apply their own document and operation limits.
