'use client';

import { EmptyIcon } from '../../icons/empty.js';

/**
 * Admin Data Table Component
 *
 * Optimized table for admin data displays with built-in sorting,
 * skeleton loading, empty states, and pagination.
 *
 * @module components/admin-filters
 */

import { Fragment } from 'react';
import type { FocusEvent, ReactNode, Ref, SyntheticEvent } from 'react';
import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { useForkRef } from '@mui/material/utils';
import MuiTable from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import { isRowActionTarget, TableViewport } from '../table/table-viewport.js';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TableSortLabel from '@mui/material/TableSortLabel';
import TablePagination from '@mui/material/TablePagination';
import { usePageSizeOptions } from '../../ui/select-menu.js';
import Paper from '@mui/material/Paper';
import Box from '@mui/material/Box';
import Stack from '@mui/material/Stack';
import Checkbox from '@mui/material/Checkbox';
import Button from '@mui/material/Button';
import Typography from '@mui/material/Typography';
import Skeleton from '@mui/material/Skeleton';
import { styled, alpha } from '@mui/material/styles';
import type { SxProps, Theme } from '@mui/material/styles';

// =============================================================================
// TYPES
// =============================================================================

export interface ColumnDef<T> {
  /** Unique column identifier */
  key: string;
  /** Column header label */
  header: string;
  /** Column width */
  width?: number | string;
  /** Minimum readable column width before horizontal scrolling. */
  minWidth?: number;
  /** Whether column is sortable */
  sortable?: boolean;
  /** Cell alignment */
  align?: 'left' | 'center' | 'right';
  /** Custom cell renderer */
  render: (row: T, index: number) => ReactNode;
}

export interface AdminDataTableProps<T> {
  /** Column definitions */
  columns: ColumnDef<T>[];
  /** Data rows */
  data: T[];
  /** Total number of rows (for pagination) */
  total: number;
  /** First read or a change of scope. Hides all previous results and takes priority over refreshing. */
  loading?: boolean;
  /** Keep the supplied result read-only during a refresh of the exact same authorized query. */
  refreshing?: boolean;
  /** Localized status during a first read or change of scope. */
  loadingLabel?: string;
  /** Localized status while the current result is read-only. */
  refreshingLabel?: string;
  /**
   * Placeholder rows drawn while `loading`, capped by `pageSize`.
   * Defaults to 5 — see the note where they are built.
   */
  loadingRows?: number;
  /** Current page (0-indexed) */
  page: number;
  /** Rows per page */
  pageSize: number;
  /** Page change handler */
  onPageChange: (page: number) => void;
  /** Omit for a fixed page size. Page navigation remains available. */
  onPageSizeChange?: (size: number) => void;
  /** Current sort column key */
  sortBy?: string;
  /** Current sort direction */
  sortOrder?: 'asc' | 'desc';
  /** Sort change handler */
  onSort?: (column: string) => void;
  /** Message shown when no data */
  emptyMessage?: string;
  /**
   * Why the table has no rows, when the reason is a failure rather than an
   * absence.
   *
   * "No data found" and "we could not load this" look identical without it,
   * and the first reads as a healthy answer. That confusion is not
   * hypothetical: the omnitron console's traces page had both of its queries
   * failing against the database schema, had never returned a row, and
   * displayed "No traces collected yet" — a plausible answer that was not the
   * true one, for as long as the page had existed.
   *
   * When there are no rows, the empty state says the data could not be
   * loaded and shows this text as the reason, instead of `emptyMessage`.
   *
   * When there ARE rows it is a partial failure — some of the data arrived
   * and some did not — and a bar above the table says so. That case was
   * originally ignored, on the reasoning that rows on screen are their own
   * answer. They are not: a list that is short because one of its sources
   * failed looks exactly like a list that is short, which is the whole
   * defect this prop exists to remove, surviving in the case where it does
   * the most damage.
   */
  loadError?: string | null;
  /**
   * What to CALL a failed read, in the reader's language.
   *
   * `loadError` itself is a reason the caller has already translated; these
   * two are the sentences around it, and they were English literals in this
   * file. That was invisible while one consumer passed `loadError` at all —
   * and the moment four more did, four Russian screens grew an English
   * heading. Same contract as `emptyMessage` and `paginationLabels`: the
   * component states the situation, the host names it. Omitted, the English
   * defaults apply.
   */
  loadErrorLabels?: {
    /** Heading when the list is empty AND the read failed. */
    empty?: string;
    /** Heading when some rows arrived and the read still failed. */
    partial?: string;
  };
  /** Extract unique key from row */
  rowKey?: (row: T) => string;
  /** Row click handler */
  onRowClick?: (row: T) => void;
  /**
   * Per-row styling, for state a single column cannot carry.
   *
   * A disabled rule, a superseded release, a row the reader should still be
   * able to read but not act on: the signal belongs to the whole row, and
   * painting it cell by cell makes one row look like six unrelated ones.
   * Returned styles are merged over the row's own (cursor, hover, selected).
   */
  rowSx?: (row: T, index: number) => SxProps<Theme>;
  /**
   * Detail rendered in a full-width row directly under `row`, when it returns
   * something. Return `null`/`undefined` for a row that is not expanded.
   *
   * Expansion state belongs to the caller — which row is open is usually tied
   * to a URL, a keyboard handler, or a single-open-at-a-time rule this
   * component has no opinion about. Without this, a table that expands a row
   * had to be built by hand, and omnitron's console has two that still are:
   * pipeline run history and the trace list.
   */
  renderExpanded?: (row: T, index: number) => ReactNode;
  /** Choices when resizing is enabled. The current page size is always included. */
  pageSizeOptions?: number[];
  /** Sticky header */
  stickyHeader?: boolean;
  /** Dense mode (less padding) */
  dense?: boolean;
  /** Minimum table width before horizontal scrolling. */
  minWidth?: number | string;
  /** Accessible name of the scrollable table region. */
  scrollLabel?: string;
  /**
   * Ref to the focusable scroll region around the table, excluding pagination.
   * The same element stays mounted through loading, refresh, empty and error
   * states. Use it to restore focus when the originating row disappears.
   */
  viewportRef?: Ref<HTMLDivElement>;
  /** Container max height */
  maxHeight?: number | string;
  /**
   * Localised labels for the underlying MUI TablePagination. When
   * omitted, the MUI defaults (English) apply — consumers that
   * need a translated UI pass the strings from their i18n layer.
   */
  paginationLabels?: {
    /** Return action on an empty page after the first. */
    previousPage?: string;
    /** The requested page is empty but the query has a positive total. */
    emptyPage?: string;
    /** "Rows per page:" label next to the page-size selector */
    rowsPerPage?: string;
    /** Renderer for the "1–10 of 42" line. Same signature as MUI's labelDisplayedRows. */
    displayedRows?: (info: { from: number; to: number; count: number; page: number }) => React.ReactNode;
  };
  /** Additional styles */
  sx?: SxProps<Theme>;
  /**
   * Multi-select mode — adds a leading checkbox column and a header
   * checkbox that toggles all rows on the current page. Selection
   * state is controlled: pass `selectedKeys` and `onSelectionChange`.
   */
  selectable?: boolean;
  /** Localized checkbox names and selected count. Defaults to English. */
  selectionLabels?: {
    selectAllOnPage?: string;
    /** The callback receives the row and its zero-based index on this page. */
    selectRow?: string | ((row: T, index: number) => string);
    selectedCount?: (count: number) => string;
  };
  /** Currently-selected row keys (matched against `rowKey(row)`). */
  selectedKeys?: ReadonlySet<string>;
  /** Selection change handler. The new set is rebuilt every change. */
  onSelectionChange?: (keys: Set<string>) => void;
  /**
   * Render slot displayed above the table whenever `selectedKeys` is
   * non-empty — typically a row of bulk-action buttons. Receives the
   * current selection so callers can wire actions without re-tracking
   * state externally.
   */
  bulkActions?: (selected: ReadonlySet<string>) => ReactNode;
}

// =============================================================================
// STYLED COMPONENTS
// =============================================================================

const StyledTableContainer = styled(Paper)(({ theme }) => ({
  borderRadius: theme.shape.borderRadius,
  border: `1px solid ${theme.palette.divider}`,
  overflow: 'hidden',
  minWidth: 0,
  maxWidth: '100%',
}));

const StyledTableHead = styled(TableHead)(({ theme }) => ({
  backgroundColor: alpha(theme.palette.grey[500], 0.08),
  '& .MuiTableCell-head': {
    fontWeight: 600,
    fontSize: theme.typography.pxToRem(13),
    color: theme.palette.text.secondary,
    backgroundColor: theme.vars?.palette.background.paper ?? theme.palette.background.paper,
    whiteSpace: 'nowrap',
    borderBottom: `1px solid ${theme.palette.divider}`,
  },
}));

const StyledTableRow = styled(TableRow)(({ theme }) => ({
  transition: theme.transitions.create('background-color', {
    duration: theme.transitions.duration.shortest,
  }),
  // Count rows only. Emotion may place a style element among the siblings.
  '&:nth-of-type(even)': {
    backgroundColor: alpha(theme.palette.grey[500], 0.02),
  },
  '&:hover': {
    backgroundColor: alpha(theme.palette.primary.main, 0.04),
  },
  '& .MuiTableCell-body': {
    borderBottom: `1px solid ${alpha(theme.palette.divider, 0.6)}`,
  },
}));

// Single shared empty Set so default `selection` doesn't churn references
// when `selectedKeys` is omitted.
const EMPTY_SELECTION: ReadonlySet<string> = new Set<string>();

// Native inert covers the DOM subtree. React events from a portalled cell
// control can still reach the table through the component tree.
function blockRowAction(event: SyntheticEvent) {
  if ('key' in event && (event.key === 'Tab' || event.key === 'Escape')) return;
  event.preventDefault();
  event.stopPropagation();
}

const unavailable = (node: HTMLElement) => !node.isConnected || node.matches(':disabled, [aria-disabled="true"]');

// Browsers can leave a single pixel of a tabbed button in view. Reveal its
// complete focus ring without scrolling the page or moving focus again.
function revealAction({ currentTarget: viewport, target }: FocusEvent<HTMLElement>) {
  if (!viewport.contains(target) || !target.matches(':is(button, a[href], [role="button"]):focus-visible') ||
    viewport.scrollWidth <= viewport.clientWidth) return;
  const style = getComputedStyle(target);
  const ring = Math.max(0, parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset));
  const box = target.getBoundingClientRect();
  if (box.width + 2 * ring > viewport.clientWidth) return;
  const left = viewport.getBoundingClientRect().left + viewport.clientLeft;
  const start = box.left - ring - left;
  const end = box.right + ring - left - viewport.clientWidth;
  // Physical deltas also work with negative RTL scroll offsets.
  if (start < 0 || end > 0) viewport.scrollBy({ left: start < 0 ? Math.floor(start) : Math.ceil(end), behavior: 'instant' });
}

// =============================================================================
// COMPONENT
// =============================================================================

/**
 * AdminDataTable - Data table optimized for admin sections.
 *
 * Features skeleton loading rows, sortable column headers, empty states,
 * alternating row colors, sticky header support, and compact pagination.
 *
 * @example
 * ```tsx
 * const columns: ColumnDef<Transaction>[] = [
 *   { key: 'id', header: 'ID', width: 80, render: (row) => row.id },
 *   { key: 'amount', header: 'Amount', align: 'right', sortable: true,
 *     render: (row) => <AmountCell amount={row.amount} currency="BTC" /> },
 *   { key: 'status', header: 'Status', render: (row) => <StatusChip status={row.status} /> },
 * ];
 *
 * <AdminDataTable
 *   columns={columns}
 *   data={transactions}
 *   total={1200}
 *   page={0}
 *   pageSize={25}
 *   onPageChange={setPage}
 *   loading={isLoading}
 *   sortBy="amount"
 *   sortOrder="desc"
 *   onSort={handleSort}
 * />
 * ```
 */
export function AdminDataTable<T>({
  columns,
  data,
  total,
  loading = false,
  refreshing = false,
  loadingLabel = 'Loading data…',
  refreshingLabel = 'Refreshing data…',
  loadingRows = 5,
  page,
  pageSize,
  onPageChange,
  onPageSizeChange,
  sortBy,
  sortOrder = 'asc',
  onSort,
  emptyMessage = 'No data found',
  loadError = null,
  loadErrorLabels,
  rowKey,
  onRowClick,
  rowSx,
  renderExpanded,
  pageSizeOptions = [10, 25, 50, 100],
  stickyHeader = false,
  dense = false,
  maxHeight,
  minWidth,
  scrollLabel,
  viewportRef,
  paginationLabels,
  sx,
  selectable = false,
  selectionLabels,
  selectedKeys,
  onSelectionChange,
  bulkActions,
}: AdminDataTableProps<T>): ReactNode {
  const busy = loading || refreshing;
  const hasRows = !loading && data.length > 0;
  const empty = !busy && !hasRows;
  const showPlaceholders = busy && !hasRows;

  // Native inert blurs a focused row. Keep keyboard navigation in its
  // viewport and restore only the same keyed DOM node, never a row index.
  const bodyRef = useRef<HTMLTableSectionElement>(null);
  const viewportElement = useRef<HTMLDivElement>(null);
  const handleViewportRef = useForkRef(viewportElement, viewportRef);
  const pager = useRef<HTMLDivElement>(null);
  const emptyPrevious = useRef<HTMLButtonElement>(null);
  const pageRequest = useRef<{ page: number; direction: 'previous' | 'next' } | null>(null);
  const controlTarget = useRef<HTMLElement | null>(null);
  const controlFocus = {
    onFocusCapture(event: FocusEvent<HTMLElement>) {
      // Keep tracking the pager's portalled size menu. A dialog opened
      // from a bulk action, on the other hand, owns its own focus.
      controlTarget.current = event.currentTarget === pager.current || event.currentTarget.contains(event.target)
        ? event.target : null;
    },
    onBlurCapture(event: FocusEvent<HTMLElement>) {
      if (event.relatedTarget || !unavailable(event.target)) controlTarget.current = null;
    },
  };
  const scope = useMemo(() => ({ page, pageSize, sortBy, sortOrder }), [page, pageSize, sortBy, sortOrder]);
  const parked = useRef<{ node: HTMLElement; scope: typeof scope } | null>(null);
  const restoring = useRef(false);
  const cancelReturn = () => { parked.current = null; pageRequest.current = null; };
  useLayoutEffect(() => {
    const action = controlTarget.current;
    const request = pageRequest.current;
    if (!refreshing && !parked.current && !action && !request) return;
    const body = bodyRef.current;
    const viewport = viewportElement.current;
    if (!body || !viewport) return;
    const active = body.ownerDocument.activeElement;
    // Clearing a selection removes its focused action. Reuse the pager's
    // fallback only if focus hasn't moved elsewhere in the meantime.
    if (action && unavailable(action)) {
      controlTarget.current = null;
      if (active === action || active === body.ownerDocument.body) viewport.focus({ preventScroll: true });
    }
    // A first read removes pagination. Resume keyboard paging only if the
    // requested page arrived and focus never left the parked viewport.
    if (request && (!busy || body.ownerDocument.activeElement !== viewport)) {
      pageRequest.current = null;
      if (!busy && !loadError && page === request.page && body.ownerDocument.activeElement === viewport) {
        const buttons = Array.from(pager.current?.querySelectorAll<HTMLElement>('[data-mui-pagination-action]') ?? [])
          .filter(button => !unavailable(button) && button.tabIndex >= 0);
        // The last row can disappear between the count and the requested
        // page. Its return button lives outside the unmounted MUI pager.
        (buttons.find(button => button.dataset.muiPaginationAction === request.direction)
          ?? buttons[0] ?? emptyPrevious.current)?.focus();
      }
    }
    const saved = parked.current;
    if (saved && (scope !== saved.scope || !hasRows || active !== viewport || !body.contains(saved.node))) {
      cancelReturn();
    } else if (saved && !refreshing) {
      cancelReturn();
      if (!loadError) {
        restoring.current = true;
        try { saved.node.focus({ preventScroll: true }); }
        finally { restoring.current = false; }
      }
    } else if (refreshing && hasRows && active instanceof HTMLElement && body.contains(active)) {
      viewport.focus({ preventScroll: true });
      if (active.closest('tr')?.hasAttribute('data-keyed')) parked.current = { node: active, scope };
    }
  });

  const getRowKey = useCallback(
    (row: T, index: number): string => {
      if (rowKey) return rowKey(row);
      const record = row as Record<string, unknown>;
      if (record['id'] !== undefined) return String(record['id']);

      // Falling back to the index is fine for React reconciliation, but it is
      // NOT an identity: sort or paginate and position N is a different
      // record. With `selectable` that turns a selection into "rows 2 and 5
      // of whatever is currently on screen", and a bulk action then applies
      // to records the operator never picked. Surface it in development
      // rather than let a delete find out at runtime.
      if (selectable && process.env['NODE_ENV'] !== 'production') {
        console.error(
          '[AdminDataTable] `selectable` is on but rows have no stable key: ' +
            'pass `rowKey`, or give each row an `id`. Index-based keys make the ' +
            'selection positional, so sorting or paging silently re-targets it.'
        );
      }
      return String(index);
    },
    [rowKey, selectable]
  );

  // Stable empty set so callers can omit `selectedKeys` without us
  // creating a fresh Set every render (which would defeat memoisation
  // downstream).
  const selection = selectedKeys ?? EMPTY_SELECTION;
  const selectRow = selectionLabels?.selectRow ?? 'select row';

  const pageRowKeys = useMemo(
    () => (selectable && hasRows ? data.map((row, index) => getRowKey(row, index)) : []),
    [selectable, hasRows, data, getRowKey]
  );

  const allPageSelected = pageRowKeys.length > 0 && pageRowKeys.every((k) => selection.has(k));
  const somePageSelected = !allPageSelected && pageRowKeys.some((k) => selection.has(k));

  const toggleAllOnPage = useCallback(() => {
    if (!onSelectionChange) return;
    const next = new Set(selection);
    if (allPageSelected) {
      pageRowKeys.forEach((k) => next.delete(k));
    } else {
      pageRowKeys.forEach((k) => next.add(k));
    }
    onSelectionChange(next);
  }, [onSelectionChange, selection, allPageSelected, pageRowKeys]);

  const toggleRow = useCallback(
    (key: string) => {
      if (!onSelectionChange) return;
      const next = new Set(selection);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      onSelectionChange(next);
    },
    [onSelectionChange, selection]
  );

  const handleSort = useCallback(
    (columnKey: string) => {
      onSort?.(columnKey);
    },
    [onSort]
  );

  const handlePageChange = useCallback(
    (event: React.MouseEvent<HTMLElement> | null, newPage: number) => {
      if (busy) return;
      pageRequest.current = event?.detail === 0 && event.currentTarget === controlTarget.current
        ? { page: newPage, direction: newPage > page ? 'next' : 'previous' } : null;
      onPageChange(newPage);
    },
    [busy, page, onPageChange]
  );

  const sizes = usePageSizeOptions(pageSize, pageSizeOptions, !!onPageSizeChange);
  const handlePageSizeChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      if (busy || !onPageSizeChange) return;
      onPageSizeChange(parseInt(event.target.value, 10));
      onPageChange(0);
    },
    [busy, onPageSizeChange, onPageChange]
  );

  // Skeleton rows for loading state.
  //
  // Not `pageSize` of them. A page size of 25 or 100 is a ceiling on what the
  // table MAY hold, not a prediction of what is coming, so a table that
  // resolves to three rows — or to none — first drew a hundred grey bars and
  // then threw them away. Measured on omnitron's /deployments, which has no
  // deployments and flashed 25. Enough rows to read as a table, capped by the
  // page size so a deliberately small page does not overshoot.
  const skeletonRowCount = Math.max(1, Math.min(pageSize, loadingRows));
  const skeletonRows = showPlaceholders && Array.from({ length: skeletonRowCount }, (_, i) => (
    <TableRow key={`skeleton-${i}`} aria-hidden="true">
      {selectable && (
        <TableCell padding="checkbox">
          <Skeleton variant="rectangular" width={18} height={18} sx={{ borderRadius: 0.5 }} />
        </TableCell>
      )}
      {columns.map((col) => (
        <TableCell key={col.key} align={col.align ?? 'left'}>
          <Skeleton
            variant="text"
            width={col.align === 'right' ? '60%' : '80%'}
            sx={{ ml: col.align === 'right' ? 'auto' : 0, borderRadius: 0.5 }}
          />
        </TableCell>
      ))}
    </TableRow>
  ));

  const showBulkBar = hasRows && !busy && selectable && selection.size > 0 && !!bulkActions;
  const rowClick = busy ? undefined : onRowClick;

  return (
    <StyledTableContainer sx={sx}>
      {busy && (
        <Typography role="status" variant="body2" sx={{ color: 'text.secondary', px: 2, py: 1, overflowWrap: 'anywhere' }}>
          {loading ? loadingLabel : refreshingLabel}
        </Typography>
      )}
      {hasRows && !busy && loadError && (
        <Box
          role="status"
          sx={{
            display: 'flex',
            flexWrap: 'wrap',
            overflowWrap: 'anywhere',
            alignItems: 'center',
            gap: 1,
            px: 2,
            py: 1,
            borderBottom: 1,
            borderColor: 'divider',
            bgcolor: (theme) => alpha(theme.palette.warning.main, 0.12),
          }}
        >
          <Typography variant="body2" sx={{ color: 'warning.dark', fontWeight: 600 }}>
            {loadErrorLabels?.partial ?? 'Some of this data could not be loaded'}
          </Typography>
          <Typography variant="caption" sx={{ color: 'text.secondary' }}>
            {loadError}
          </Typography>
        </Box>
      )}
      {showBulkBar && (
        <Stack
          {...controlFocus}
          direction="row"
          spacing={2}
          useFlexGap
          sx={{
            alignItems: 'center',
            flexWrap: 'wrap',
            overflowWrap: 'anywhere',
            '& > *': { maxWidth: '100%' },
            // Keyboard scrolling must leave room for the focus outline.
            '& :is(button, a, [tabindex])': { scrollMarginBlock: '6px' },
            px: 2,
            py: 1,
            borderBottom: (theme) => `1px solid ${theme.palette.divider}`,
            bgcolor: (theme) => alpha(theme.palette.primary.main, 0.06),
          }}
        >
          <Typography
            variant="body2"
            sx={{
              fontWeight: 600,
              marginInlineEnd: 'auto',
            }}
          >
            {selectionLabels?.selectedCount?.(selection.size) ?? `${selection.size} selected`}
          </Typography>
          {bulkActions(selection)}
        </Stack>
      )}
      <TableViewport
        ref={handleViewportRef}
        label={scrollLabel}
        maxHeight={maxHeight}
        keyboardNavigation={!busy}
        onFocusCapture={event => { if (!restoring.current) revealAction(event); }}
        onBlur={cancelReturn}
        onPointerDown={cancelReturn}
        onWheel={cancelReturn}
        onKeyDown={cancelReturn}
      >
        <MuiTable aria-busy={busy} sx={{ minWidth }} size={dense ? 'small' : 'medium'} stickyHeader={stickyHeader}>
          <StyledTableHead>
            <TableRow>
              {selectable && (
                <TableCell padding="checkbox">
                  <Checkbox
                    size="small"
                    indeterminate={somePageSelected}
                    checked={allPageSelected}
                    disabled={busy || pageRowKeys.length === 0}
                    onChange={toggleAllOnPage}
                    slotProps={{
                      input: { 'aria-label': selectionLabels?.selectAllOnPage ?? 'select all rows on page' },
                    }}
                  />
                </TableCell>
              )}
              {columns.map((col) => (
                <TableCell
                  key={col.key}
                  align={col.align ?? 'left'}
                  style={{ width: col.width, minWidth: col.minWidth }}
                  sortDirection={sortBy === col.key ? sortOrder : false}
                >
                  {!empty && col.sortable && onSort ? (
                    <TableSortLabel
                      component="button"
                      type="button"
                      disabled={busy}
                      active={sortBy === col.key}
                      direction={sortBy === col.key ? sortOrder : 'asc'}
                      onClick={() => handleSort(col.key)}
                    >
                      {col.header}
                    </TableSortLabel>
                  ) : (
                    col.header
                  )}
                </TableCell>
              ))}
            </TableRow>
          </StyledTableHead>

          <TableBody
            ref={bodyRef}
            inert={busy}
            onPointerDownCapture={busy ? blockRowAction : undefined}
            onPointerUpCapture={busy ? blockRowAction : undefined}
            onMouseDownCapture={busy ? blockRowAction : undefined}
            onMouseUpCapture={busy ? blockRowAction : undefined}
            onTouchStartCapture={busy ? blockRowAction : undefined}
            onTouchEndCapture={busy ? blockRowAction : undefined}
            onClickCapture={busy ? blockRowAction : undefined}
            onDoubleClickCapture={busy ? blockRowAction : undefined}
            onContextMenuCapture={busy ? blockRowAction : undefined}
            onKeyDownCapture={busy ? blockRowAction : undefined}
            onKeyUpCapture={busy ? blockRowAction : undefined}
            onSubmitCapture={busy ? blockRowAction : undefined}
            onChangeCapture={busy ? blockRowAction : undefined}
          >
            {showPlaceholders
              ? skeletonRows
              : data.map((row, index) => {
                  const key = getRowKey(row, index);
                  const keyed = !!rowKey || (row as Record<string, unknown>)['id'] != null;
                  const reactKey = (keyed ? 'key:' : 'position:') + key;
                  const isSelected = selectable && selection.has(key);
                  const body = (
                    <StyledTableRow
                      key={reactKey}
                      data-keyed={keyed || undefined}
                      hover
                      selected={isSelected}
                      tabIndex={onRowClick || selectable ? -1 : undefined}
                      data-row-action={rowClick ? true : undefined}
                      onClick={rowClick ? event => { if (isRowActionTarget(event.target)) rowClick(row); } : undefined}
                      sx={{
                        cursor: rowClick ? 'pointer' : 'default',
                        '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 },
                        ...rowSx?.(row, index),
                      }}
                    >
                      {selectable && (
                        <TableCell
                          padding="checkbox"
                          // Stop row-click bubbling so toggling a row's
                          // checkbox doesn't also fire onRowClick.
                          onClick={(e) => e.stopPropagation()}
                        >
                          <Checkbox
                            size="small"
                            disabled={busy}
                            checked={isSelected}
                            onChange={() => toggleRow(key)}
                            slotProps={{
                              input: { 'aria-label': typeof selectRow === 'function' ? selectRow(row, index) : selectRow },
                            }}
                          />
                        </TableCell>
                      )}
                      {columns.map((col) => (
                        <TableCell key={col.key} align={col.align ?? 'left'}>
                          {col.render(row, index)}
                        </TableCell>
                      ))}
                    </StyledTableRow>
                  );
                  const detail = renderExpanded?.(row, index);
                  if (detail == null) return body;
                  return (
                    <Fragment key={`group:${reactKey}`}>
                      {body}
                      {/*
                        `hover` and the row styling are deliberately absent:
                        this is a continuation of the row above, not a row of
                        its own, and giving it its own hover state makes the
                        pair read as two records.
                      */}
                      <TableRow data-keyed={keyed || undefined}>
                        <TableCell colSpan={columns.length + (selectable ? 1 : 0)} sx={{ py: 0, borderBottom: 0 }}>
                          {detail}
                        </TableCell>
                      </TableRow>
                    </Fragment>
                  );
                })}
          </TableBody>
        </MuiTable>
      </TableViewport>
      {empty && (
        <Stack spacing={1.5} sx={{ px: 2, py: 6, alignItems: 'center', textAlign: 'center', overflowWrap: 'anywhere' }}>
          <EmptyIcon />
          <Box role="status" sx={{ color: 'text.secondary', maxWidth: '100%' }}>
            <Typography variant="body2">
              {loadError
                ? (loadErrorLabels?.empty ?? 'Could not load this data')
                : total > 0 ? (paginationLabels?.emptyPage ?? 'No rows on this page') : emptyMessage}
            </Typography>
            {loadError && <Typography variant="caption">{loadError}</Typography>}
          </Box>
          {page > 0 && (
            <Button ref={emptyPrevious} {...controlFocus} type="button" disabled={busy} onClick={event => handlePageChange(event, page - 1)}>
              {paginationLabels?.previousPage ?? 'Previous page'}
            </Button>
          )}
        </Stack>
      )}
      {hasRows && (
        <TablePagination
          // MUI disables the trigger but leaves an open, portalled size menu
          // alive. Discard any uncommitted option when a read interrupts it.
          key={busy ? 'pending' : 'ready'}
          ref={pager}
          {...controlFocus}
          component="div"
          disabled={busy}
          count={total}
          page={page}
          rowsPerPage={pageSize}
          {...sizes}
          onPageChange={handlePageChange}
          onRowsPerPageChange={handlePageSizeChange}
          {...(paginationLabels?.rowsPerPage != null && { labelRowsPerPage: paginationLabels.rowsPerPage })}
          {...(paginationLabels?.displayedRows != null && { labelDisplayedRows: paginationLabels.displayedRows })}
          sx={{
            borderTop: (theme) => `1px solid ${theme.palette.divider}`,
            '& .MuiTablePagination-displayedRows, & .MuiTablePagination-selectLabel': { fontSize: '0.8rem' },
            '& [data-mui-pagination-action], & [role="combobox"]': { scrollMarginBlock: '6px' },
          }}
        />
      )}
    </StyledTableContainer>
  );
}
