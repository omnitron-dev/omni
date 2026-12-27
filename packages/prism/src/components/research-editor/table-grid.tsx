'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Menu,
  MenuItem,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import { CursorPagination } from '../table/cursor-pagination.js';
import { type Sheet, type TableCommand, tableLimit } from './table-structure.js';
import { fieldEdit } from './source-input.js';

export const tableLabels = {
  cell: (row: number, column: number) => 'Row ' + row + ', column ' + column,
  header: (column: number) => 'Edit column ' + column + ' heading',
  tableHint: 'Choose a cell for row and column actions. Select a heading to rename it.',
  earlierRows: 'Earlier rows',
  laterRows: 'Later rows',
  rowMenu: 'Row actions',
  columnMenu: 'Column actions',
  rowBefore: 'Insert row above',
  rowAfter: 'Insert row below',
  rowUp: 'Move row up',
  rowDown: 'Move row down',
  deleteRow: 'Delete row',
  columnBefore: 'Insert column left',
  columnAfter: 'Insert column right',
  columnLeft: 'Move column left',
  columnRight: 'Move column right',
  deleteColumn: 'Delete column',
  alignLeft: 'Align left',
  alignCenter: 'Align center',
  alignRight: 'Align right',
  alignDefault: 'Default alignment',
  editTable: 'Edit table',
  closeTable: 'Done editing table',
  tableSave: 'Apply',
  tableCancel: 'Cancel',
  tableWorking: 'Checking the entire table…',
  tableInvalid:
    'This change would alter another cell or make the table invalid. Check the row lengths and escape literal pipes.',
  tableChanged: 'The source changed. Reopen the table to edit the latest version.',
  tableLimit: 'The edit or its undo would exceed the UTF-8 byte limit. No table data was changed.',
  tableGridLimit: 'The grid supports up to 128 columns and one Markdown row per line.',
};
export type TableLabels = typeof tableLabels;
type Action = Exclude<TableCommand['action'], 'text'>;
const rows: Action[] = ['rowBefore', 'rowAfter', 'rowUp', 'rowDown', 'deleteRow'];
const columns: Action[] = [
  'columnBefore',
  'columnAfter',
  'columnLeft',
  'columnRight',
  'deleteColumn',
  'alignLeft',
  'alignCenter',
  'alignRight',
  'alignDefault',
];

type Apply = (command: TableCommand) => string | Promise<string>;
type Target = { row: number; column: number };
type MenuState = Target & { element: HTMLElement; items: Action[]; raw: string };
type DialogState = Target & { raw: string; value: string; action: 'text' | 'deleteRow' | 'deleteColumn' };

export function TableGrid({
  sheet,
  title,
  labels,
  readOnly,
  apply,
  initial,
  earlier,
  later,
}: {
  sheet: Sheet;
  title: string;
  labels: TableLabels;
  readOnly: boolean;
  apply: Apply;
  initial?: Target;
  earlier?: boolean;
  later?: boolean;
}) {
  const width = sheet.header.cells.length;
  const count = Math.max(1, Math.min(20, Math.floor(tableLimit / width)));
  const [target, setTarget] = useState<Target>(initial ?? { row: 1, column: 0 });
  const [page, setPage] = useState(() => Math.floor(Math.max(0, target.row - 1) / count));
  const start = Math.min(page, Math.floor(Math.max(0, sheet.rows.length - 1) / count)) * count;
  const last = Math.min(sheet.rows.length, start + count);
  const row = target.row > start && target.row <= last ? target.row : last ? start + 1 : 0;
  const column = Math.min(target.column, width - 1);
  const [menu, setMenu] = useState<MenuState>();
  const [dialog, setDialog] = useState<DialogState>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const active = useRef(true);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  // GFM strips trailing padding. Keep the span visible while a new word is
  // being typed, but never reuse it after a different edition is received.
  const [typing, setTyping] = useState<{ raw: string; row: number; column: number; from: number; value: string }>();
  const cell = (i: number, j: number) =>
    typing?.raw === sheet.raw && typing.row === i && typing.column === j
      ? typing
      : sheet.rows[i - 1]!.cells[j]!.content;
  const issue = (e: unknown) =>
    e instanceof Error && e.message === 'table_patch_limit'
      ? labels.tableLimit
      : e instanceof Error && e.message === 'stale_table'
        ? labels.tableChanged
        : labels.tableInvalid;
  function run(cmd: TableCommand) {
    if (readOnly || busy) return undefined;
    setError('');
    try {
      const result = apply(cmd);
      if (typeof result === 'string') {
        setDialog(undefined);
        if (cmd.action === 'columnLeft' || cmd.action === 'columnRight')
          setTarget({ row, column: column + (cmd.action === 'columnLeft' ? -1 : 1) });
        if (cmd.action === 'rowUp' || cmd.action === 'rowDown') {
          const next = row + (cmd.action === 'rowUp' ? -1 : 1);
          setPage(Math.floor((next - 1) / count));
          setTarget({ row: next, column });
        }
        return result;
      }
      setBusy(true);
      void result
        .then(
          () => {
            if (active.current) setDialog(undefined);
          },
          (e) => {
            if (active.current) setError(issue(e));
          }
        )
        .finally(() => {
          if (active.current) setBusy(false);
        });
    } catch (e) {
      setError(issue(e));
    }
    return undefined;
  }
  function enter(i: number, j: number, input: HTMLInputElement) {
    const current = cell(i, j),
      value = input.value;
    const edit = fieldEdit(current.value, value, input.selectionEnd ?? value.length);
    const raw = run({
      action: 'text',
      row: i,
      column: j,
      value,
      edit: { from: current.from + edit.from, to: current.from + edit.to, patch: edit.patch },
    });
    if (raw !== undefined) setTyping({ raw, row: i, column: j, value, from: current.from });
  }
  function choose(action: Action) {
    if (!menu) return;
    setMenu(undefined);
    if (menu.raw !== sheet.raw) {
      setError(labels.tableChanged);
      return;
    }
    if (action === 'deleteColumn' || action === 'deleteRow') {
      setError('');
      setDialog({ ...menu, value: '', action });
    } else run({ action, row: menu.row, column: menu.column });
  }
  function confirm() {
    if (!dialog || dialog.raw !== sheet.raw) return;
    const { column: j, value, action } = dialog;
    if (action !== 'text') run({ row: dialog.row, column: j, action });
    else {
      const current = sheet.header.cells[j]!.content;
      const edit = fieldEdit(current.value, value, value.length);
      if (current.value === value) {
        setDialog(undefined);
        return;
      }
      run({
        action: 'text',
        row: 0,
        column: j,
        value,
        edit: { from: current.from + edit.from, to: current.from + edit.to, patch: edit.patch },
      });
    }
  }
  const menuButton = (items: Action[], label: string) => (
    <Button
      type="button"
      size="small"
      disabled={busy || readOnly}
      aria-haspopup="menu"
      aria-expanded={menu?.items === items}
      onClick={(event) => setMenu({ element: event.currentTarget, items, row, column, raw: sheet.raw })}
    >
      {label}
    </Button>
  );
  const message = busy ? (
    <Typography role="status">{labels.tableWorking}</Typography>
  ) : error ? (
    <Typography role="alert" color="error">
      {error}
    </Typography>
  ) : null;
  return (
    <Box sx={{ minWidth: 0 }} aria-busy={busy}>
      <Stack direction="row" sx={{ alignItems: 'center', flexWrap: 'wrap' }} useFlexGap spacing={0.5}>
        <Typography variant="caption">{row ? labels.cell(row, column + 1) : title}</Typography>
        {menuButton(rows, labels.rowMenu)}
        {menuButton(columns, labels.columnMenu)}
      </Stack>
      <Typography variant="body2" color="text.secondary">
        {labels.tableHint}
      </Typography>
      {!dialog && message}
      {sheet.rows.length > count && (
        <CursorPagination
          previous={start ? () => setPage(start / count - 1) : null}
          next={last < sheet.rows.length ? () => setPage(start / count + 1) : null}
          status={start + 1 + '–' + last + ' / ' + sheet.rows.length}
          labels={{ navigation: title, previous: labels.earlierRows, next: labels.laterRows }}
        />
      )}
      <TableContainer>
        <Table size="small" aria-label={title}>
          <TableHead>
            <TableRow>
              {sheet.header.cells.map(({ content }, j) => (
                <TableCell key={j} scope="col" sx={{ p: 0.5 }}>
                  <Button
                    type="button"
                    size="small"
                    disabled={readOnly || busy}
                    aria-label={labels.header(j + 1)}
                    aria-description={content.value}
                    onFocus={() => setTarget({ row, column: j })}
                    onClick={() => {
                      setTarget({ row, column: j });
                      setError('');
                      setDialog({ raw: sheet.raw, action: 'text', row: 0, column: j, value: content.value });
                    }}
                    sx={{
                      textTransform: 'none',
                      textAlign: 'left',
                      minWidth: 120,
                      overflowWrap: 'anywhere',
                      justifyContent: 'flex-start',
                    }}
                  >
                    {content.value || labels.header(j + 1)}
                  </Button>
                </TableCell>
              ))}
            </TableRow>
          </TableHead>
          <TableBody>
            {sheet.rows.slice(start, last).map((entry, i) => {
              const n = start + i + 1;
              return (
                <TableRow key={n}>
                  {entry.cells.map((_, j) => (
                    <TableCell key={j} sx={{ p: 0.5 }}>
                      <Box
                        component="input"
                        aria-label={labels.cell(n, j + 1)}
                        aria-description={sheet.header.cells[j]?.content.value}
                        value={cell(n, j).value}
                        readOnly={readOnly || busy}
                        onFocus={() => setTarget({ row: n, column: j })}
                        onChange={(event) => enter(n, j, event.currentTarget as HTMLInputElement)}
                        sx={{
                          boxSizing: 'border-box',
                          width: '100%',
                          minWidth: 120,
                          px: 1,
                          py: 0.75,
                          font: 'inherit',
                          color: 'text.primary',
                          bgcolor: 'background.paper',
                          border: '1px solid',
                          borderColor: row === n && column === j ? 'primary.main' : 'divider',
                          borderRadius: 1,
                        }}
                      />
                    </TableCell>
                  ))}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </TableContainer>
      <Menu open={!!menu} anchorEl={menu?.element} onClose={() => setMenu(undefined)}>
        {menu?.items.map((action) => (
          <MenuItem
            key={action}
            onClick={() => choose(action)}
            disabled={
              readOnly ||
              busy ||
              (action === 'deleteColumn' && width <= 1) ||
              (action === 'columnLeft' && column === 0) ||
              (action === 'columnRight' && column === width - 1) ||
              (action === 'rowUp' && row <= 1 && !earlier) ||
              (action === 'rowDown' && row === sheet.rows.length && !later) ||
              ((action === 'columnBefore' || action === 'columnAfter') && width >= tableLimit) ||
              ((action === 'rowBefore' || action === 'deleteRow') && !row)
            }
          >
            {labels[action]}
          </MenuItem>
        ))}
      </Menu>
      <Dialog
        open={!!dialog}
        fullWidth
        maxWidth="xs"
        onClose={() => {
          if (!busy) setDialog(undefined);
        }}
      >
        {dialog && (
          <>
            <DialogTitle>
              {dialog.action === 'text' ? labels.header(dialog.column + 1) : labels[dialog.action]}
            </DialogTitle>
            <DialogContent>
              {dialog.action === 'text' ? (
                <TextField
                  label={labels.header(dialog.column + 1)}
                  value={dialog.value}
                  fullWidth
                  autoFocus
                  margin="normal"
                  disabled={busy || readOnly}
                  onChange={(e) => setDialog({ ...dialog, value: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      confirm();
                    }
                  }}
                />
              ) : (
                <Typography>
                  {labels.cell(dialog.row, dialog.column + 1)} · {sheet.header.cells[dialog.column]?.content.value}
                </Typography>
              )}
              {dialog.raw !== sheet.raw ? <Typography role="alert">{labels.tableChanged}</Typography> : message}
            </DialogContent>
            <DialogActions>
              <Button type="button" disabled={busy} onClick={() => setDialog(undefined)}>
                {labels.tableCancel}
              </Button>
              <Button
                type="button"
                variant="contained"
                color={dialog.action === 'text' ? 'primary' : 'error'}
                disabled={busy || readOnly || dialog.raw !== sheet.raw}
                onClick={confirm}
              >
                {dialog.action === 'text' ? labels.tableSave : labels[dialog.action]}
              </Button>
            </DialogActions>
          </>
        )}
      </Dialog>
    </Box>
  );
}
