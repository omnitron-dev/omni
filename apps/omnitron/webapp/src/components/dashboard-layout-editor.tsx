import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Box, Button, IconButton, MenuItem, Stack, TextField, Tooltip, Typography } from '@mui/material';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { ConfirmDialog, ReviewDialog } from '@omnitron-dev/prism/components/confirm-dialog';
import { ChevronRightIcon, DeleteIcon, EditIcon, PlusIcon } from 'src/assets/icons';
import {
  PANEL_SIZES, PANEL_TYPES, STAT_METRICS, dashboardId, exportBoard, panelReading, panelSource,
  type DashboardConfig, type DashboardPanel, type PanelType, type Size, type StatMetric,
} from 'src/utils/dashboard-layout';

type Access = Record<ReturnType<typeof panelSource>, boolean>;
const newPanel = (): DashboardPanel => ({
  id: dashboardId(),
  type: 'stat',
  size: 'small',
  title: '',
  config: { metric: 'online_apps' },
});

function PanelEditor({
  panel,
  edit,
  apps,
  position,
  count,
  available,
  onSave,
  onClose,
}: {
  panel: DashboardPanel;
  edit: boolean;
  apps: string[];
  position: number;
  count: number;
  available: Access;
  onSave(p: DashboardPanel, target: number): void;
  onClose(): void;
}) {
  const form = useId();
  const [target, setTarget] = useState(String(position));
  const [type, setType] = useState<PanelType>(panel.type);
  const initialTitle = panel.title === panelReading(panel) ? '' : panel.title;
  const [title, setTitle] = useState(initialTitle);
  const [discard, setDiscard] = useState(false);
  const [size, setSize] = useState<Size>(panel.size);
  const [metric, setMetric] = useState<StatMetric>(panel.config.metric ?? 'online_apps');
  const [app, setApp] = useState(panel.config.app ?? '');
  const source = panelSource(type, metric);
  const scoped = source === 'apps' || source === 'history';
  const automatic = type === 'stat' ? STAT_METRICS[metric] : PANEL_TYPES[type];
  const dirty = type !== panel.type || size !== panel.size || title !== initialTitle ||
    target !== String(position) || metric !== (panel.config.metric ?? 'online_apps') || app !== (panel.config.app ?? '');
  const close = () => dirty ? setDiscard(true) : onClose();
  return (<>
    <ReviewDialog open title={edit ? 'Edit panel' : 'Add panel'} onClose={close} maxWidth="xs"
      actions={<>
        <Button onClick={close}>Cancel</Button>
        <Button type="submit" variant="contained" form={form}>Apply to draft</Button>
      </>}>
      <Box
        component="form" id={form}
        onSubmit={(e) => {
          e.preventDefault();
          onSave({
            id: panel.id,
            type,
            size,
            title: title.trim() || automatic,
            config: { ...(type === 'stat' && { metric }), ...(scoped && app.trim() && { app: app.trim() }) },
          }, Number(target) - 1);
        }}
      >
          <Stack spacing={2} sx={{ pt: 1 }}>
            <TextField
              autoFocus
              size="small"
              label="Panel title"
              placeholder={automatic}
              value={title}
              onChange={e => setTitle(e.target.value)}
              slotProps={{ htmlInput: { maxLength: 100 } }}
            />
            <TextField
              select
              size="small"
              label="Source"
              value={type}
              onChange={(e) => {
                const t = e.target.value as PanelType;
                setType(t);
                if (!edit) setSize(t === 'stat' ? 'small' : 'large');
              }}
            >
              {Object.entries(PANEL_TYPES).map(([key, value]) => (
                <MenuItem key={key} value={key}>
                  {value}
                </MenuItem>
              ))}
            </TextField>
            {type === 'stat' && (
              <TextField
                select
                size="small"
                label="Metric"
                value={metric}
                onChange={(e) => setMetric(e.target.value as StatMetric)}
              >
                {Object.entries(STAT_METRICS).map(([key, value]) => (
                  <MenuItem key={key} value={key}>
                    {value}
                  </MenuItem>
                ))}
              </TextField>
            )}
            {!available[source] && <Alert severity="warning">
              This session cannot read this source. The panel can still be saved for another workspace.
            </Alert>}
            {scoped && (
              <>
                <TextField
                  size="small"
                  label="Application"
                  placeholder="All applications in this scope"
                  value={app}
                  onChange={(e) => setApp(e.target.value)}
                  slotProps={{ htmlInput: { list: form + '-apps', maxLength: 256 } }}
                  helperText="An exact application name follows the selected workspace and stack."
                />
                <datalist id={form + '-apps'}>
                  {apps.map((name) => (
                    <option key={name} value={name} />
                  ))}
                </datalist>
              </>
            )}
            <TextField select size="small" label="Width" value={size} onChange={(e) => setSize(e.target.value as Size)}>
              {Object.entries(PANEL_SIZES).map(([key, value]) => (
                <MenuItem key={key} value={key}>
                  {value}
                </MenuItem>
              ))}
            </TextField>
            <TextField size="small" required type="number" label="Position"
              slotProps={{ htmlInput: { min: 1, max: count, step: 1 } }}
              helperText={`Choose a position from 1 to ${count}.`}
              value={target} onChange={event => setTarget(event.target.value)} />
          </Stack>
      </Box>
    </ReviewDialog>
    <ConfirmDialog mobileSheet open={discard} title="Discard panel edits?" content="This panel’s changes will not be applied to the draft."
      confirmLabel="Discard" confirmColor="error" onClose={() => setDiscard(false)} onConfirm={onClose} />
  </>);
}

interface LayoutProps {
  board: DashboardConfig;
  apps: string[];
  available: Access;
  error: string | null;
  onSave(panels: DashboardPanel[]): void;
  onClose(): void;
}

/** Keep a draft separate from the board being read. Editing never changes subscriptions. */
export function DashboardLayoutEditor({ board, apps, available, error, onSave, onClose }: LayoutProps) {
  const [history, setHistory] = useState<DashboardPanel[][]>(() => [board.panels]);
  const draft = history.at(-1)!;
  const [panel, setPanel] = useState<DashboardPanel | null>(null);
  const [discard, setDiscard] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const add = useRef<HTMLButtonElement>(null);
  const editors = useRef(new Map<string, HTMLButtonElement>());
  const focus = useRef<HTMLElement | string | null>(null);
  const dirty = JSON.stringify(draft) !== JSON.stringify(board.panels);
  const editIndex = panel ? draft.findIndex(item => item.id === panel.id) : -1;
  const close = () => dirty ? setDiscard(true) : onClose();

  useEffect(() => {
    if (!dirty && !panel) return undefined;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, panel]);

  useLayoutEffect(() => {
    const target = focus.current;
    if (!target || panel) return;
    focus.current = null;
    const control = typeof target === 'string' ? editors.current.get(target) : target;
    control?.focus({ preventScroll: true });
    control?.scrollIntoView?.({ block: 'nearest' });
  }, [draft, panel]);

  const change = (items: DashboardPanel[], note: string, target: HTMLElement | string | null) => {
    setHistory(previous => [...previous.slice(-64), items]);
    setAnnouncement(note);
    focus.current = target;
  };
  const place = (item: DashboardPanel, target: number, control?: HTMLElement) => {
    const items = draft.filter(entry => entry.id !== item.id);
    if (!Number.isInteger(target) || target < 0 || target > items.length) return;
    items.splice(target, 0, item);
    change(items, `${item.title}, position ${target + 1} of ${items.length}.`, control ?? item.id);
    setPanel(null);
  };
  const undo = () => {
    if (history.length < 2) return;
    setHistory(previous => previous.slice(0, -1));
    setAnnouncement('Last change undone.');
  };

  return <>
    <ReviewDialog open title="Edit layout" maxWidth="sm" onClose={close} actions={<>
      <Button onClick={close}>Cancel</Button>
      <Button aria-disabled={history.length === 1} onClick={undo}
        sx={{ color: history.length === 1 ? 'text.disabled' : undefined }}>Undo</Button>
      <Button variant="contained" onClick={() => onSave(draft)} disabled={!dirty || !!error}>Save layout</Button>
    </>}>
      <Stack spacing={1.5}>
        <Stack direction="row" useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap', gap: 1 }}>
          <Typography variant="subtitle2" sx={{ flex: '1 1 9rem' }}>{board.name} · {draft.length}/64</Typography>
          <Button ref={add} size="small" variant="outlined" startIcon={<PlusIcon />} disabled={draft.length >= 64}
            onClick={() => setPanel(newPanel())}>Add panel</Button>
        </Stack>
        {error && <Alert severity="warning" variant="outlined">
          {error}
          <TextField label="Draft layout JSON" size="small" multiline rows={2} fullWidth sx={{ mt: 1 }}
            value={exportBoard({ ...board, panels: draft })} onFocus={event => event.target.select()}
            slotProps={{ input: { readOnly: true } }} helperText="Copy your draft to import it as another dashboard." />
        </Alert>}
        <Typography variant="caption" color="text.secondary">
          Select a panel to edit it or set its position. Alt + ↑ or ↓ moves it one place. Changes stay here until saved.
        </Typography>
        <Box role="status" aria-live="polite" sx={{ position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)' }}>{announcement}</Box>
        {!draft.length && <Typography variant="body2">Add a panel to this dashboard.</Typography>}
        <Box component="ol" aria-label="Panel order" sx={{ listStyle: 'none', m: 0, p: 0 }}>
          {draft.map((item, index) => {
            const reading = panelReading(item);
            const supported = available[panelSource(item.type, item.config.metric)];
            const controlName = item.title + ', position ' + (index + 1);
            return <Box component="li" key={item.id}
              onKeyDown={event => {
                if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
                event.preventDefault();
                place(item, index + (event.key === 'ArrowUp' ? -1 : 1), event.target as HTMLElement);
              }}
              sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap', alignItems: 'center', py: 0.75, borderTop: 1, borderColor: 'divider',
                '& .MuiIconButton-root': { width: 36, height: 36 }, '& [aria-disabled="true"]': { color: 'text.disabled' } }}>
              <Button aria-label={'Edit ' + controlName} aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                ref={el => { if (el) editors.current.set(item.id, el); else editors.current.delete(item.id); }}
                sx={{ flex: '1 1 9rem', minWidth: 0, justifyContent: 'flex-start', textAlign: 'start', gap: 1, px: 0.5, textTransform: 'none' }}
                onClick={() => setPanel(item)}>
                <Typography component="span" variant="caption" color="text.secondary">{index + 1}</Typography>
                <Box component="span" sx={{ minWidth: 0, flex: 1, overflowWrap: 'anywhere', color: 'text.primary' }}>
                  {item.title}
                  <Typography component="span" variant="caption" color={supported ? 'text.secondary' : 'warning.main'} sx={{ display: 'block' }}>
                    {[item.title !== reading && reading, item.config.app, PANEL_SIZES[item.size], !supported && 'Read access required'].filter(Boolean).join(' · ')}
                  </Typography>
                </Box>
                <EditIcon sx={{ fontSize: 16 }} />
              </Button>
              <Stack direction="row" sx={{ ml: 'auto' }}>
                {[-1, 1].map(direction => {
                  const blocked = direction === -1 ? index === 0 : index === draft.length - 1;
                  const action = direction === -1 ? 'Move earlier' : 'Move later';
                  return <Tooltip title={action} key={direction}>
                    <IconButton aria-label={action + ' · ' + controlName} size="small" aria-disabled={blocked}
                      onClick={event => { if (!blocked) place(item, index + direction, event.currentTarget); }}>
                      <ChevronRightIcon sx={{ fontSize: 21, transform: `rotate(${direction * 90}deg)` }} />
                    </IconButton>
                  </Tooltip>;
                })}
                <Tooltip title="Remove from layout">
                  <IconButton size="small" color="error" aria-label={'Remove ' + controlName}
                    onClick={() => change(draft.filter(entry => item.id !== entry.id),
                      `${item.title} removed. Use Undo to restore it.`, draft[index + 1]?.id ?? draft[index - 1]?.id ?? add.current)}>
                    <DeleteIcon sx={{ fontSize: 18 }} />
                  </IconButton>
                </Tooltip>
              </Stack>
            </Box>;
          })}
        </Box>
      </Stack>
    </ReviewDialog>
    {panel && <PanelEditor panel={panel} apps={apps} edit={editIndex >= 0} available={available}
      position={editIndex < 0 ? draft.length + 1 : editIndex + 1}
      count={draft.length + (editIndex < 0 ? 1 : 0)}
      onSave={place} onClose={() => setPanel(null)} />}
    <ConfirmDialog mobileSheet open={discard} title="Discard layout edits?" content="The saved dashboard will stay unchanged."
      confirmLabel="Discard" confirmColor="error" onClose={() => setDiscard(false)} onConfirm={onClose} />
  </>;
}
