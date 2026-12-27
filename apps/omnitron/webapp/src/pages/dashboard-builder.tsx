import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Box,
  Button,
  FormControlLabel,
  Grid,
  IconButton,
  Menu,
  MenuItem,
  Stack,
  Switch,
  TextField,
  Typography,
} from '@mui/material';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { SearchInput } from '@omnitron-dev/prism/components/search-input';
import { ReviewDialog } from '@omnitron-dev/prism/components/confirm-dialog';
import { DashboardLayoutEditor } from 'src/components/dashboard-layout-editor';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { DashboardWidget } from 'src/components/dashboard-panels';
import { OperationStatus } from 'src/components/operation-status';
import { useDashboardSources } from 'src/hooks/use-dashboard-sources';
import { EditIcon, MoreVertIcon, RefreshIcon } from 'src/assets/icons';
import { readStored, writeStored } from 'src/utils/storage';
import { METRIC_WINDOWS, type MetricWindow } from 'src/utils/metric-series';
import {
  LAYOUT_KEY,
  matchesPanel,
  REFRESH_INTERVALS,
  blankBoard,
  dashboardId,
  defaultBoard,
  exportBoard,
  importBoard,
  parseBoards,
  type DashboardConfig,
  type DashboardPanel,
} from 'src/utils/dashboard-layout';

const ACTIVE_KEY = 'omnitron_dashboard_active';
const GRID = {
  small: { xs: 12, sm: 6, lg: 3 },
  medium: { xs: 12, sm: 6, lg: 4 },
  large: { xs: 12, md: 6 },
  full: { xs: 12 },
};
type BoardDialog = 'create' | 'settings' | 'duplicate' | 'delete' | 'import' | 'export';
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function initialLayouts() {
  const raw = readStored(LAYOUT_KEY);
  try {
    return { raw, boards: raw === null ? [defaultBoard()] : parseBoards(raw), error: null };
  } catch (err) {
    return {
      raw,
      boards: [defaultBoard()],
      error: `Saved layouts could not be read. The original is preserved. ${message(err)}`,
    };
  }
}

function BoardEditor({
  mode,
  board,
  issue,
  onSave,
  onClose,
}: {
  mode: BoardDialog;
  board: DashboardConfig;
  issue: string | null;
  onSave(board: DashboardConfig | null): void;
  onClose(): void;
}) {
  const [name, setName] = useState(mode === 'create' ? '' : mode === 'duplicate' ? `${board.name.slice(0, 95)} copy` : board.name);
  const [interval, setInterval] = useState(board.refreshInterval);
  const [window, setWindow] = useState<MetricWindow>(board.window);
  const [raw, setRaw] = useState(mode === 'export' ? exportBoard(board) : '');
  const [error, setError] = useState('');
  const portable = mode === 'export' || mode === 'import';
  const titles: Record<BoardDialog, string> = {
    create: 'New dashboard',
    settings: 'Dashboard settings',
    duplicate: 'Duplicate dashboard',
    delete: 'Delete dashboard',
    import: 'Import layout',
    export: 'Export layout',
  };
  return (
    <ReviewDialog open title={titles[mode]} onClose={onClose} maxWidth={portable ? 'sm' : 'xs'}
      actions={<>
        {mode !== 'export' && <Button autoFocus={mode === 'delete'} onClick={onClose}>Cancel</Button>}
        <Button type="submit" form="dashboard-settings" variant="contained" color={mode === 'delete' ? 'error' : 'primary'}
          disabled={mode !== 'export' && !!issue}>
          {mode === 'delete' ? 'Delete' : mode === 'export' ? 'Done' : mode === 'import' ? 'Import' : 'Save'}
        </Button>
      </>}>
      <Box
        component="form" id="dashboard-settings"
        onSubmit={(e) => {
          e.preventDefault();
          setError('');
          try {
            if (mode === 'export') {
              onClose();
              return;
            }
            if (mode === 'delete') {
              onSave(null);
              return;
            }
            if (mode === 'import') {
              onSave(importBoard(raw));
              return;
            }
            if (!name.trim()) throw new Error('Enter a dashboard name.');
            const next =
              mode === 'create'
                ? blankBoard(name.trim())
                : { ...board, id: mode === 'duplicate' ? dashboardId() : board.id };
            onSave({ ...next, name: name.trim(), refreshInterval: interval, window });
          } catch (err) {
            setError(message(err));
          }
        }}
      >
          <Stack spacing={2} sx={{ pt: 1 }}>
            {issue && mode !== 'export' && <Alert severity="warning">{issue}</Alert>}
            {error && <Alert severity="error">{error}</Alert>}
            {portable ? (
              <TextField
                multiline
                minRows={7}
                maxRows={16}
                size="small"
                label="Layout JSON"
                value={raw}
                onChange={(e) => setRaw(e.target.value)}
                slotProps={{
                  input: { readOnly: mode === 'export' },
                  htmlInput: { maxLength: 131072, spellCheck: false },
                }}
                helperText={
                  mode === 'export'
                    ? 'Copy this versioned layout to another browser or workspace. Measurements are read at the destination.'
                    : 'A valid layout opens as a separate dashboard.'
                }
              />
            ) : mode === 'delete' ? (
              <Typography>
                Delete “{board.name}” and its {board.panels.length} panels from this browser?
              </Typography>
            ) : (
              <>
                <TextField
                  label="Dashboard name"
                  size="small"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  slotProps={{ htmlInput: { maxLength: 100 } }}
                />
                <TextField
                  select
                  size="small"
                  label="Refresh interval"
                  value={interval}
                  onChange={(e) => setInterval(Number(e.target.value))}
                >
                  {REFRESH_INTERVALS.map((ms) => (
                    <MenuItem key={ms} value={ms}>
                      {ms / 1000} seconds
                    </MenuItem>
                  ))}
                </TextField>
                <TextField
                  select
                  size="small"
                  label="History window"
                  value={window}
                  onChange={(e) => setWindow(e.target.value as MetricWindow)}
                >
                  {Object.entries(METRIC_WINDOWS).map(([key, period]) => (
                    <MenuItem key={key} value={key}>
                      {period.label}
                    </MenuItem>
                  ))}
                </TextField>
              </>
            )}
          </Stack>
      </Box>
    </ReviewDialog>
  );
}

export default function DashboardBuilderPage() {
  const [initial] = useState(initialLayouts);
  const [boards, setBoards] = useState(initial.boards);
  const [selected, setSelected] = useState(() => readStored(ACTIVE_KEY) ?? '');
  const board = boards.find((item) => item.id === selected) ?? boards[0]!;
  const [issue, setIssue] = useState(initial.error);
  const [sessionOnly, setSessionOnly] = useState(false);
  const [search, setSearch] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const stored = useRef(initial.raw);
  const [editing, setEditing] = useState(false);
  const [live, setLive] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const [dialog, setDialog] = useState<BoardDialog | null>(null);
  const { sources, refresh, available } = useDashboardSources(board, live && !editing);
  const visible = board.panels.filter(item => matchesPanel(item, search));
  const select = (id: string) => {
    setSearch('');
    setSelected(id);
    writeStored(ACTIVE_KEY, id);
  };
  useEffect(() => {
    const sync = (event?: StorageEvent) => {
      if (event && event.key !== null && event.key !== LAYOUT_KEY) return;
      // Read the current value, not an earlier event in a burst from another tab.
      const raw = readStored(LAYOUT_KEY);
      if (raw === stored.current) {
        setIssue(initial.error && raw === initial.raw ? initial.error : null);
        return;
      }
      if (dialog || editing || sessionOnly) {
        setIssue(sessionOnly
          ? 'Layouts changed in another tab. Export the session layout before reloading.'
          : 'Layouts changed in another tab. Close this editor to load the latest layouts.');
        return;
      }
      try {
        const next = raw === null ? [defaultBoard()] : parseBoards(raw);
        stored.current = raw;
        setMenu(null);
        setBoards(next);
        setIssue(null);
        setSearch('');
      } catch (err) {
        setIssue('Unable to read changed layouts. The original is preserved. ' + message(err));
      }
    };
    sync();
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [dialog, editing, sessionOnly, initial]);

  const pending = useRef<object | null>(null);
  useLayoutEffect(() => () => { pending.current = null; }, [editing, dialog]);

  // Compare under a shared same-origin lock where available. Never queue a
  // second tab's write or publish an abandoned editor's pending submission.
  function commit(next: DashboardConfig[], id: string, close: () => void) {
    if (issue || pending.current) return;
    const request = {};
    pending.current = request;
    const finish = (problem?: string) => {
      if (pending.current !== request) return;
      pending.current = null;
      if (problem) { setIssue(problem); return; }
      if (readStored(LAYOUT_KEY) !== stored.current) {
        setIssue('Layouts changed in another tab. Close this editor to load the latest layouts.');
        return;
      }
      const raw = JSON.stringify(next);
      const persisted = writeStored(LAYOUT_KEY, raw);
      if (persisted) stored.current = raw;
      setSessionOnly(!persisted);
      setBoards(next);
      select(id);
      close();
    };
    if (!navigator.locks?.request) {
      finish();
      return;
    }
    void navigator.locks.request(LAYOUT_KEY, { ifAvailable: true }, lock =>
      finish(lock ? undefined : 'Another tab is saving layouts. Close and reopen this editor to try again.')
    ).catch(() => finish('Browser access to the layout lock failed. Copy this draft before closing.'));
  }
  function setPanels(panels: DashboardPanel[]) {
    commit(boards.map(b => b.id === board.id ? { ...b, panels } : b), board.id, () => setEditing(false));
  }
  const openBoard = (mode: BoardDialog) => {
    setMenu(null);
    setDialog(mode);
  };
  const manual = async () => {
    setRefreshing(true);
    try {
      await refresh();
    } finally {
      setRefreshing(false);
    }
  };
  return (
    <Stack spacing={2} sx={{ minWidth: 0 }}>
      <Breadcrumbs
        links={[{ name: 'Dashboard Builder' }]}
        action={
          <Stack direction="row" spacing={0.75} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
            <FormControlLabel
              sx={{ m: 0 }}
              control={<Switch size="small" checked={live} onChange={(e) => setLive(e.target.checked)} />}
              label="Live"
            />
            <IconButton
              size="small"
              aria-label="Refresh dashboard"
              disabled={refreshing}
              data-console-command="refresh"
              onClick={() => void manual()}
            >
              <RefreshIcon />
            </IconButton>
            <Button
              size="small"
              variant="outlined"
              aria-haspopup="dialog"
              startIcon={<EditIcon />}
              onClick={() => setEditing(true)}
            >
              Edit layout
            </Button>
          </Stack>
        }
      />
      <Stack direction="row" useFlexGap spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
        <TextField
          select
          size="small"
          label="Dashboard"
          value={board.id}
          onChange={(e) => select(e.target.value)}
          sx={{ minWidth: 0, flex: { xs: '1 1 11rem', sm: '0 1 15rem' }, maxWidth: '100%' }}
        >
          {boards.map((b) => (
            <MenuItem key={b.id} value={b.id}>
              {b.name}
            </MenuItem>
          ))}
        </TextField>
        <IconButton
          size="small"
          aria-label="Dashboard options"
          aria-haspopup="menu"
          onClick={(e) => setMenu(e.currentTarget)}
        >
          <MoreVertIcon />
        </IconButton>
        {board.panels.length > 0 && <Box data-console-command="search" sx={{ flex: '1 1 16rem', minWidth: 0 }}>
          <SearchInput ref={field} value={search} onChange={setSearch} placeholder="Panel, metric or application"
            aria-label="Find panels" clearTooltip="Clear panel search"
            onKeyDown={event => {
              if (event.key === 'Escape' && search && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                setSearch('');
              }
            }} />
        </Box>}
        <Typography variant="caption" color="text.secondary">
          {visible.length}/{board.panels.length} panels · {sources.subject} · {METRIC_WINDOWS[board.window].label} ·{' '}
          {live ? `${board.refreshInterval / 1000} s refresh` : 'Paused'}
        </Typography>
      </Stack>
      {issue && <Alert severity="warning">{issue}</Alert>}
      {sessionOnly && <Alert severity="warning">
        Browser storage unavailable. Changes apply to this session. Export the layout to keep it.
      </Alert>}
      <OperationStatus active={refreshing} label="Refreshing dashboard sources" />
      {!board.panels.length && (
        <Alert severity="info">
          This dashboard has no panels.{' '}
          <Button
            size="small"
            onClick={() => setEditing(true)}
          >
            Add panel
          </Button>
        </Alert>
      )}
      {board.panels.length > 0 && !visible.length && <Alert severity="info">
        No panels match this search. <Button onClick={() => { setSearch(''); field.current?.focus(); }}>Show all panels</Button>
      </Alert>}
      <Grid container spacing={1.5}>
        {visible.map((p) => (
          <Grid key={p.id} size={GRID[p.size]} sx={{ minWidth: 0 }}>
            <DashboardWidget
              panel={p}
              board={board}
              sources={sources}
            />
          </Grid>
        ))}
      </Grid>
      <Menu open={Boolean(menu)} anchorEl={menu} onClose={() => setMenu(null)}>
        {(['settings', 'create', 'duplicate', 'import', 'export', 'delete'] as const).map((mode) => (
              <MenuItem
                key={mode}
                disabled={
                  (mode === 'delete' && boards.length === 1) ||
                  (['create', 'duplicate', 'import'].includes(mode) && boards.length >= 64)
                }
                onClick={() => openBoard(mode)}
              >
                {
                  {
                    settings: 'Settings',
                    create: 'New dashboard',
                    duplicate: 'Duplicate',
                    import: 'Import layout',
                    export: 'Export layout',
                    delete: 'Delete dashboard',
                  }[mode]
                }
              </MenuItem>
            ))}
      </Menu>
      {editing && <DashboardLayoutEditor board={board}
        apps={[...new Set(sources.apps.data?.map(app => app.name) ?? [])].sort()} available={available}
        error={issue} onClose={() => setEditing(false)} onSave={setPanels} />}
      {dialog && (
        <BoardEditor
          mode={dialog}
          issue={issue}
          board={board}
          onClose={() => setDialog(null)}
          onSave={(next) => {
            const updated = next
              ? dialog === 'settings'
                ? boards.map((b) => (b.id === next.id ? next : b))
                : [...boards, next]
              : boards.filter((b) => b.id !== board.id);
            commit(updated, next?.id ?? updated[0]!.id, () => {
              setDialog(null);
              if (dialog === 'create') setEditing(true);
            });
          }}
        />
      )}
    </Stack>
  );
}
