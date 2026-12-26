import { OperationStatus } from 'src/components/operation-status';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Drawer,
  IconButton,
  LinearProgress,
  Stack,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
  useMediaQuery,
  useTheme,
} from '@mui/material';
import { Tabs } from '@omnitron-dev/prism/components/tabs';
import { ConfirmDialog } from '@omnitron-dev/prism/components/confirm-dialog';
import { CloseIcon } from '@omnitron-dev/prism/icons';
import { CopyFilesIcon, NewFolderIcon, UploadFileIcon, SwitchPanelsIcon } from 'src/assets/icons';
import type {
  FileDocument,
  FileEntry,
  FileLocation,
  FileTrash,
  FileArchiveOptions,
} from '@omnitron-dev/omnitron/dto/services';
import { fileNameError, fileStructureError } from '@omnitron-dev/omnitron/dto/services';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { FilePane, type FileAction } from 'src/components/files/file-pane';
import { ArchiveCopyOptions } from 'src/components/files/archive-copy-options';
import { FileTransferProgress } from 'src/components/files/transfer-progress';
import {
  describeFileError,
  encodeChunk,
  fileBytes,
  fileName,
  joinPath,
  lineEnding,
  relocateBuffer,
  type FileHost,
  type PaneSelection,
} from 'src/components/files/model';
import { files, nodes } from 'src/netron/client';
import { usePolledResource } from 'src/hooks/use-polled-resource';
const localHost: FileHost = { id: 'local', name: 'Local', host: 'daemon', isLocal: true };
const CodeEditor = lazy(() => import('src/components/files/code-editor'));
type BufferState = {
  id: string;
  location: FileLocation;
  document: FileDocument;
  text: string;
  readOnly: boolean;
  revision: number;
};
type Pending = {
  action: FileAction | 'saveCopy';
  pane: PaneSelection;
  destination?: PaneSelection;
  buffer?: BufferState;
};

/** Location panes and text buffers stay mounted while navigating between Console pages. */
export default function FilesPage({ visible = true }: { visible?: boolean }) {
  const theme = useTheme(),
    compact = useMediaQuery(theme.breakpoints.down('md'));
  const [hosts, setHosts] = useState<FileHost[]>([localHost]),
    [error, setError] = useState(''),
    [operation, setOperation] = useState<string | null>(null);
  const busy = operation !== null;
  const [discovery, setDiscovery] = useState<{ pending: boolean; error?: string }>({ pending: true });
  const [active, setActive] = useState<'left' | 'right'>('left'),
    [split, setSplit] = useState(50),
    [refreshKey, setRefreshKey] = useState(0);
  const [panes, setPanes] = useState<Record<'left' | 'right', PaneSelection | null>>({ left: null, right: null });
  const [pending, setPending] = useState<Pending | null>(null),
    [name, setName] = useState('');
  const [copyArchive, setCopyArchive] = useState<FileArchiveOptions | undefined>();
  const [copyReady, setCopyReady] = useState(true);
  const [buffers, setBuffers] = useState<BufferState[]>([]),
    [editorId, setEditorId] = useState(''),
    [editorOpen, setEditorOpen] = useState(false),
    [discard, setDiscard] = useState<string | null>(null);
  const [reloadBuffer, setReloadBuffer] = useState<string | null>(null);
  const [wrapEditor, setWrapEditor] = useState(false);
  const [editorPosition, setEditorPosition] = useState({ line: 1, column: 1, selected: 0 });
  const [queueOpen, setQueueOpen] = useState(false),
    [trash, setTrash] = useState<{ pane: PaneSelection; items: FileTrash[] } | null>(null);
  const [browserTransfer, setBrowserTransfer] = useState<{
    label: string;
    bytes: number;
    total: number;
    committing: boolean;
  } | null>(null);
  const uploadInput = useRef<HTMLInputElement>(null),
    uploadTarget = useRef<PaneSelection | null>(null),
    cancelled = useRef(false),
    workspace = useRef<HTMLDivElement>(null);
  const buffersRef = useRef(buffers);
  buffersRef.current = buffers;
  const jobs = usePolledResource(() => files.transfers(), { intervalMs: 2000, enabled: visible });
  const running = (jobs.data ?? []).filter((j) => ['running', 'planning'].includes(j.state));
  const unfinished = (jobs.data ?? []).filter((j) => j.cleanupPending || !['completed', 'cancelled'].includes(j.state));
  const selected = panes[active],
    other = panes[active === 'left' ? 'right' : 'left'];
  const buffer = buffers.find((b) => b.id === editorId);
  const completed = (jobs.data ?? [])
    .filter((j) => j.state === 'completed')
    .map((j) => j.id)
    .join(',');
  const mounted = useRef(true),
    acting = useRef(false);
  const loadHosts = useCallback(async () => {
    setDiscovery({ pending: true });
    try {
      const list = await nodes.listNodes();
      if (mounted.current) {
        setHosts([
          localHost,
          ...list
            .filter((n) => !n.isLocal && n.id !== localHost.id)
            .map((n) => ({ id: n.id, name: n.name, host: n.host, isLocal: false })),
        ]);
        setDiscovery({ pending: false });
      }
    } catch (e) {
      if (mounted.current) setDiscovery({ pending: false, error: describeFileError(e) });
    }
  }, []);
  // A hidden panel keeps its work. On actual removal (e.g. revoked access),
  // close admission synchronously before any pending promise can issue the next request.
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      cancelled.current = true;
    };
  }, []);
  useEffect(() => {
    void loadHosts();
  }, [loadHosts]);
  useEffect(() => {
    setRefreshKey((k) => k + 1);
  }, [completed]);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (buffersRef.current.some((b) => b.text !== b.document.content) || browserTransfer) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [browserTransfer]);
  const act = async (label: string, run: () => Promise<void>) => {
    if (!mounted.current || acting.current) return;
    acting.current = true;
    setOperation(label);
    setError('');
    try {
      await run();
    } catch (e) {
      setError(describeFileError(e));
    } finally {
      acting.current = false;
      if (mounted.current) setOperation(null);
    }
  };
  const refresh = () => setRefreshKey((k) => k + 1);
  const focusPane = (side: 'left' | 'right') => {
    setActive(side);
    requestAnimationFrame(() => {
      const region = workspace.current?.querySelector<HTMLElement>(`[data-file-side="${side}"]`);
      (
        region?.querySelector<HTMLElement>('tr[data-cursor="true"]') ??
        region?.querySelector<HTMLElement>('[data-keyboard-focus], [data-file-start]') ??
        region?.querySelector<HTMLElement>('[data-file-add]:not(:disabled), [data-file-retry]')
      )?.focus({ preventScroll: true });
    });
  };
  const hostName = (id: string) => hosts.find((h) => h.id === id)?.name ?? id;
  const label = (location: FileLocation) => `${hostName(location.nodeId)} / ${location.rootId} / ${location.path}`;
  const open = async (_entry: FileEntry, location: FileLocation, readOnly: boolean) =>
    act(`Opening ${location.path}`, async () => {
      const id = JSON.stringify(location),
        existing = buffersRef.current.find((b) => b.id === id);
      if (!existing) {
        if (buffersRef.current.length >= 8)
          throw new Error('Close a document before opening another (8 buffers per workspace)');
        const document = await files.readText(location);
        setBuffers((all) => [...all, { id, location, document, text: document.content, readOnly, revision: 0 }]);
      }
      setEditorId(id);
      setEditorOpen(true);
    });
  const save = (current: BufferState) =>
    act(`Saving ${current.location.path}`, async () => {
      if (current.readOnly || lineEnding(current.text) === 'mixed') throw new Error('This buffer is read only');
      const document = await files.saveText({
        ...current.location,
        content: current.text,
        version: current.document.version,
        bom: current.document.bom,
      });
      setBuffers((all) => all.map((b) => (b.id === current.id ? { ...b, document } : b)));
      refresh();
    });
  const closeBuffer = (id: string, confirmed = false) => {
    const current = buffersRef.current.find((b) => b.id === id);
    if (!confirmed && current && current.text !== current.document.content) {
      setDiscard(id);
      return;
    }
    const remaining = buffersRef.current.filter((b) => b.id !== id);
    setBuffers(remaining);
    if (id === editorId) setEditorId(remaining[0]?.id ?? '');
    if (!remaining.length) setEditorOpen(false);
    setDiscard(null);
  };
  const action = (side: 'left' | 'right', key: FileAction) => {
    const pane = panes[side];
    if (!pane) return;
    if (
      (key === 'rename' || key === 'trash') &&
      pane.entries.some((entry) => fileStructureError(entry.path, pane.root.protectedPaths))
    ) {
      setError('This structural path is protected from rename and removal');
      return;
    }
    const destination = panes[side === 'left' ? 'right' : 'left'];
    setActive(side);
    if (key === 'upload') {
      uploadTarget.current = pane;
      uploadInput.current?.click();
      return;
    }
    if (key === 'download') {
      void download(pane);
      return;
    }
    if (key === 'trashList') {
      void act('Loading trash', async () => setTrash({ pane, items: await files.trashList(pane.location) }));
      return;
    }
    setName(key === 'rename' ? (pane.entries[0]?.name ?? '') : '');
    setError('');
    setCopyArchive(undefined);
    setCopyReady(true);
    setPending({ action: key, pane, ...(destination ? { destination } : {}) });
  };
  const confirm = () =>
    act(
      pending?.action === 'copy'
        ? 'Preparing file transfer'
        : pending?.action === 'trash'
          ? 'Moving files to trash'
          : 'Saving file changes',
      async () => {
        if (!pending) return;
        const { pane } = pending;
        if (pending.action === 'copy') {
          if (!copyReady)
            throw new Error('Wait for compatible archive capabilities and enter a valid destination name');
          if (!pending.destination || pending.destination.root.readOnly)
            throw new Error('Select a writable destination in the other panel');
          await files.copy({
            sources: pane.entries.map((e) => ({ ...pane.location, path: e.path, version: e.version })),
            destination: pending.destination.location,
            ...(copyArchive && { archive: copyArchive }),
          });
          setQueueOpen(true);
          await jobs.refresh();
        } else if (pending.action === 'trash') {
          for (const [confirmed, entry] of pane.entries.entries()) {
            if (!mounted.current) return;
            const target = { ...pane.location, path: entry.path, version: entry.version };
            try {
              await files.trash(target);
            } catch (reason) {
              // Each move commits separately. A lost response may also follow a successful move.
              setPending(null);
              refresh();
              const remaining = pane.entries.length - confirmed - 1;
              setError(
                `Moved to trash: ${confirmed} of ${pane.entries.length} confirmed. ` +
                  `Move not confirmed for ${label(target)}. ${describeFileError(reason)} ` +
                  (remaining ? `${remaining} not attempted. ` : '') +
                  'Check the folder and trash before selecting files again.'
              );
              return;
            }
          }
        } else {
          const path = joinPath(pane.location.path, fileName(name));
          if (pending.action === 'mkdir') await files.mkdir({ ...pane.location, path });
          if (pending.action === 'rename') {
            const entry = pane.entries[0]!;
            const source = { ...pane.location, path: entry.path, version: entry.version };
            const projected = buffersRef.current.map((b) =>
              relocateBuffer(b, source, { path, version: entry.version })
            );
            if (new Set(projected.map((b) => b.id)).size !== projected.length)
              throw new Error('Close the open destination document before renaming');
            const renamed = await files.rename({ ...source, destination: path });
            const current = buffersRef.current.find((b) => b.id === editorId);
            if (current) setEditorId(relocateBuffer(current, source, renamed).id);
            setBuffers((all) => all.map((b) => relocateBuffer(b, source, renamed)));
          }
          if (pending.action === 'create' || pending.action === 'saveCopy')
            await files.saveText({
              ...pane.location,
              path,
              content: pending.buffer?.text ?? '',
              version: null,
              bom: pending.buffer?.document.bom ?? false,
            });
        }
        setPending(null);
        refresh();
      }
    );
  const upload = async (file: File) => {
    const pane = uploadTarget.current;
    if (!mounted.current || !pane || browserTransfer) return;
    let id: string | undefined,
      committing = false;
    cancelled.current = false;
    setError('');
    setBrowserTransfer({ label: `Upload ${file.name}`, bytes: 0, total: file.size, committing: false });
    try {
      id = crypto.randomUUID();
      const session = await files.beginUpload({
        id,
        ...pane.location,
        path: joinPath(pane.location.path, fileName(file.name)),
        size: file.size,
      });
      id = session.id;
      for (let offset = 0; offset < file.size;) {
        if (cancelled.current) throw new Error('Upload cancelled');
        const bytes = new Uint8Array(await file.slice(offset, offset + 256 * 1024).arrayBuffer());
        const chunk = await encodeChunk(bytes);
        if (cancelled.current) throw new Error('Upload cancelled');
        const ack = await files.uploadChunk({
          nodeId: pane.location.nodeId,
          id,
          offset,
          ...chunk,
        });
        offset = ack.offset;
        setBrowserTransfer({ label: `Upload ${file.name}`, bytes: offset, total: file.size, committing: false });
      }
      if (cancelled.current) throw new Error('Upload cancelled');
      committing = true;
      setBrowserTransfer({ label: `Publishing ${file.name}`, bytes: file.size, total: file.size, committing: true });
      await files.finishUpload({ nodeId: pane.location.nodeId, id });
      if (!mounted.current) return;
      await files.acknowledgeUpload({ nodeId: pane.location.nodeId, id }).catch(() => undefined);
      refresh();
    } catch (e) {
      // Unfinished writes do not expire. Only release this upload's staging
      // after cancellation, never cancel a publication with an unknown outcome.
      if (id && !committing) {
        try {
          await files.abortUpload({ nodeId: pane.location.nodeId, id });
        } catch {
          setError(`Upload interrupted; staging receipt ${id} requires reconciliation`);
          return;
        }
      }
      setError(
        `${describeFileError(e)}${id && committing ? ` · Publication outcome unknown; receipt ${id}. Do not upload a replacement until checked.` : ''}`
      );
    } finally {
      setBrowserTransfer(null);
    }
  };
  const download = async (pane: PaneSelection) => {
    const entry = pane.entries[0];
    if (!mounted.current || !entry || browserTransfer) return;
    // The portable browser fallback is bounded; server-to-server transfers never buffer the file here.
    if (entry.size > 32 * 1024 * 1024) {
      setError('Browser downloads are limited to 32 MiB. Use server-to-server copy or the CLI for larger files.');
      return;
    }
    cancelled.current = false;
    setError('');
    setBrowserTransfer({ label: `Download ${entry.name}`, bytes: 0, total: entry.size, committing: false });
    try {
      const chunks: ArrayBuffer[] = [];
      let offset = 0;
      // The first read verifies the selected version and records the download, even for an empty file.
      do {
        if (cancelled.current) throw new Error('Download cancelled');
        const frame = await files.readChunk({ ...pane.location, path: entry.path, version: entry.version, offset });
        if (cancelled.current) throw new Error('Download cancelled');
        const bytes = Uint8Array.from(atob(frame.data), (c) => c.charCodeAt(0));
        const end = offset + bytes.length;
        if (frame.offset !== offset || end > entry.size || (!bytes.length && !frame.eof) ||
          frame.eof !== (end === entry.size) || (await encodeChunk(bytes)).sha256 !== frame.sha256)
          throw new Error('Download checksum or sequence mismatch');
        chunks.push(bytes.buffer);
        offset = end;
        setBrowserTransfer({ label: `Download ${entry.name}`, bytes: offset, total: entry.size, committing: false });
      } while (offset < entry.size);
      if (cancelled.current) throw new Error('Download cancelled');
      const url = URL.createObjectURL(new Blob(chunks, { type: 'application/octet-stream' })),
        a = document.createElement('a');
      a.href = url;
      a.download = entry.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch (e) {
      setError(describeFileError(e));
    } finally {
      setBrowserTransfer(null);
    }
  };
  const retainedPending = useRef(pending);
  if (pending) retainedPending.current = pending;
  const dialogPending = pending ?? retainedPending.current;
  const namedAction = pending && ['mkdir', 'rename', 'create', 'saveCopy'].includes(pending.action);
  const nameError = namedAction ? fileNameError(name) : null;
  return (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        flex: 1,
        minHeight: 0,
        minWidth: 0,
        gap: 1,
        '@media (max-height: 600px)': { overflowY: 'auto' },
      }}
    >
      <Breadcrumbs
        heading="Files"
        active={visible}
        links={[{ name: 'Files' }]}
        action={
          <Stack
            direction="row"
            spacing={0.5}
            useFlexGap
            role="toolbar"
            aria-label="File actions"
            sx={{ alignItems: 'center' }}
          >
            {compact && (
              <ToggleButtonGroup
                exclusive
                size="small"
                value={active}
                aria-label="Visible file panel"
                onChange={(_, value) => {
                  if (value) focusPane(value);
                }}
              >
                <ToggleButton value="left">A</ToggleButton>
                <ToggleButton value="right">B</ToggleButton>
              </ToggleButtonGroup>
            )}
            <Tooltip
              title={`Copy ${active === 'left' ? 'A → B' : 'B → A'} · ${other ? label(other.location) : 'Choose a destination'} · F5`}
            >
              <span>
                <Button
                  size="small"
                  variant="outlined"
                  startIcon={<CopyFilesIcon fontSize="small" />}
                  aria-label={active === 'left' ? 'Copy A to B' : 'Copy B to A'}
                  disabled={!selected?.entries.length || !other || other.root.readOnly || busy}
                  onClick={() => action(active, 'copy')}
                  sx={{ minWidth: 72, fontFamily: 'monospace' }}
                >
                  {active === 'left' ? 'A → B' : 'B → A'}
                </Button>
              </span>
            </Tooltip>
            <Tooltip title={`New folder in panel ${active === 'left' ? 'A' : 'B'}`}>
              <span>
                <IconButton
                  size="small"
                  aria-label="New folder"
                  disabled={!selected || selected.root.readOnly || busy}
                  onClick={() => action(active, 'mkdir')}
                >
                  <NewFolderIcon fontSize="small" />
                </IconButton>
              </span>
            </Tooltip>
            <Tooltip title={`Upload from this computer to panel ${active === 'left' ? 'A' : 'B'}`}>
              <span>
                <IconButton
                  size="small"
                  aria-label="Upload from this computer"
                  disabled={!selected || selected.root.readOnly || Boolean(browserTransfer)}
                  onClick={() => action(active, 'upload')}
                >
                  <UploadFileIcon fontSize="small" />
                </IconButton>
              </span>
            </Tooltip>
            {!compact && (
              <Tooltip title={`Focus panel ${active === 'left' ? 'B' : 'A'} · Tab inside a file list`}>
                <IconButton
                  size="small"
                  aria-label={`Focus panel ${active === 'left' ? 'B' : 'A'}`}
                  onClick={() => focusPane(active === 'left' ? 'right' : 'left')}
                >
                  <SwitchPanelsIcon fontSize="small" />
                </IconButton>
              </Tooltip>
            )}
            {buffers.length > 0 && (
              <Button size="small" onClick={() => setEditorOpen(true)}>
                Editor · {buffers.length}
                {buffers.some((b) => b.text !== b.document.content) ? ' •' : ''}
              </Button>
            )}
            <Button size="small" variant={unfinished.length ? 'outlined' : 'text'} onClick={() => setQueueOpen(true)}>
              Transfers{unfinished.length ? ` · ${unfinished.length}` : ''}
            </Button>
          </Stack>
        }
      />
      {error && (
        <Alert severity="error" onClose={() => setError('')} sx={{ overflowWrap: 'anywhere' }}>
          {error}
        </Alert>
      )}
      <OperationStatus active={busy && !pending && !editorOpen && !trash && !queueOpen} label={operation ?? ''} />
      {jobs.error && <Alert severity="warning">Transfer status unavailable: {jobs.error}</Alert>}
      {browserTransfer && (
        <Box role="status">
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
            <Typography variant="caption" sx={{ flex: 1 }}>
              {browserTransfer.label} · {fileBytes(browserTransfer.bytes)} / {fileBytes(browserTransfer.total)}
              {browserTransfer.committing ? ' · confirming publication' : ''}
            </Typography>
            <Button
              size="small"
              disabled={browserTransfer.committing}
              onClick={() => {
                cancelled.current = true;
              }}
            >
              Cancel
            </Button>
          </Stack>
          <LinearProgress
            variant={browserTransfer.committing ? 'indeterminate' : 'determinate'}
            value={browserTransfer.total ? (browserTransfer.bytes / browserTransfer.total) * 100 : 0}
          />
        </Box>
      )}
      <Box ref={workspace} sx={{ display: 'flex', flex: 1, minWidth: 0, minHeight: 240, overflow: 'hidden' }}>
        <Box
          sx={{
            display: compact && active !== 'left' ? 'none' : 'flex',
            flex: compact ? 1 : `0 0 ${split}%`,
            minWidth: 0,
            minHeight: 0,
          }}
        >
          <FilePane
            side="left"
            visible={visible}
            hosts={hosts}
            discovery={discovery}
            retryDiscovery={loadHosts}
            active={active === 'left'}
            hidden={false}
            refreshKey={refreshKey}
            onFocus={() => setActive('left')}
            onSwitchPanel={() => focusPane('right')}
            onSelection={(value) => setPanes((p) => ({ ...p, left: value }))}
            onOpen={(...args) => void open(...args)}
            onAction={(key) => action('left', key)}
          />
        </Box>
        {!compact && (
          <Box
            role="separator"
            aria-label="Panel width"
            aria-orientation="vertical"
            aria-valuemin={30}
            aria-valuemax={70}
            aria-valuenow={split}
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.preventDefault();
                setSplit((v) => Math.max(30, Math.min(70, v + (e.key === 'ArrowLeft' ? -2 : 2))));
              }
            }}
            onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
            onPointerMove={(e) => {
              if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
              const rect = workspace.current!.getBoundingClientRect();
              setSplit(Math.max(30, Math.min(70, ((e.clientX - rect.left) / rect.width) * 100)));
            }}
            onPointerUp={(e) => {
              if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
            }}
            sx={{
              width: 8,
              flexShrink: 0,
              cursor: 'col-resize',
              touchAction: 'none',
              '&:hover, &:focus-visible': { bgcolor: 'action.hover', outlineColor: 'primary.main' },
            }}
          />
        )}
        <FilePane
          side="right"
          visible={visible}
          hosts={hosts}
          discovery={discovery}
          retryDiscovery={loadHosts}
          active={active === 'right'}
          hidden={compact && active !== 'right'}
          refreshKey={refreshKey}
          onFocus={() => setActive('right')}
          onSwitchPanel={() => focusPane('left')}
          onSelection={(value) => setPanes((p) => ({ ...p, right: value }))}
          onOpen={(...args) => void open(...args)}
          onAction={(key) => action('right', key)}
        />
      </Box>
      {running.length > 0 && (
        <Button size="small" onClick={() => setQueueOpen(true)} sx={{ justifyContent: 'flex-start' }}>
          <Box sx={{ width: 80, mr: 1 }}>
            <LinearProgress />
          </Box>
          {running.length} active transfer{running.length === 1 ? '' : 's'}
        </Button>
      )}
      <input
        ref={uploadInput}
        type="file"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void upload(file);
          e.target.value = '';
        }}
      />
      <Dialog
        open={Boolean(namedAction)}
        onClose={() => {
          if (!busy) setPending(null);
        }}
        fullWidth
        maxWidth="xs"
      >
        <DialogTitle>
          {dialogPending?.action === 'mkdir'
            ? 'New folder'
            : dialogPending?.action === 'rename'
              ? 'Rename'
              : dialogPending?.action === 'saveCopy'
                ? 'Save a copy'
                : 'New file'}
        </DialogTitle>
        <DialogContent>
          <OperationStatus active={busy} label={operation ?? ''} />
          <Typography variant="caption" sx={{ display: 'block', mb: 2, overflowWrap: 'anywhere' }}>
            {pending && label(pending.pane.location)}
          </Typography>
          {error && (
            <Alert severity="error" sx={{ mb: 1 }}>
              {error}
            </Alert>
          )}
          <TextField
            autoFocus
            fullWidth
            label="Name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            error={Boolean(name && nameError)}
            helperText={name && nameError ? nameError : 'One name in the current folder'}
            onFocus={(e) => e.target.select()}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !nameError && !busy) void confirm();
            }}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setPending(null)} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="contained"
            loading={busy}
            disabled={Boolean(nameError) || busy}
            onClick={() => void confirm()}
          >
            Apply
          </Button>
        </DialogActions>
      </Dialog>
      <ConfirmDialog
        open={Boolean(pending && !namedAction)}
        onClose={() => {
          if (!busy) setPending(null);
        }}
        loading={busy}
        title={dialogPending?.action === 'copy' ? 'Copy to destination' : 'Move to trash'}
        confirmLabel={dialogPending?.action === 'copy' ? 'Start copy' : 'Move to trash'}
        confirmColor={dialogPending?.action === 'copy' ? 'primary' : 'warning'}
        disabled={
          pending?.action === 'copy' && (!pending.destination || pending.destination.root.readOnly || !copyReady)
        }
        onConfirm={confirm}
        content={
          <Stack spacing={1}>
            <OperationStatus active={busy} label={operation ?? ''} />
            <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
              {dialogPending && label(dialogPending.pane.location)}
            </Typography>
            <Box sx={{ maxHeight: 160, overflow: 'auto' }}>
              {dialogPending?.pane.entries.map((e) => (
                <Typography key={e.path} variant="body2" sx={{ fontFamily: 'monospace', overflowWrap: 'anywhere' }}>
                  {e.name}
                </Typography>
              ))}
            </Box>
            {dialogPending?.action === 'copy' ? (
              <>
                <Typography variant="body2" sx={{ overflowWrap: 'anywhere', fontWeight: 600 }}>
                  →{' '}
                  {dialogPending.destination
                    ? label(dialogPending.destination.location)
                    : 'Select the other panel destination'}
                </Typography>
                {dialogPending.destination &&
                  dialogPending.pane.entries.length === 1 &&
                  dialogPending.pane.entries[0]?.kind === 'directory' && (
                    <ArchiveCopyOptions
                      key={`${JSON.stringify(dialogPending.pane.location)}:${dialogPending.pane.entries[0].path}:${JSON.stringify(dialogPending.destination.location)}`}
                      sourceNodeId={dialogPending.pane.location.nodeId}
                      destinationNodeId={dialogPending.destination.location.nodeId}
                      directoryName={dialogPending.pane.entries[0].name}
                      disabled={busy}
                      onChange={(choice) => {
                        setCopyArchive(choice.archive);
                        setCopyReady(choice.ready);
                      }}
                    />
                  )}
                <Typography variant="caption" color="text.secondary">
                  {copyArchive
                    ? 'Verifies the snapshot before publication and reserves a new destination entry without replacing existing files or folders.'
                    : 'Existing files are never overwritten. Completed files remain if a later file fails or the transfer is cancelled.'}
                </Typography>
              </>
            ) : (
              <Typography variant="body2">
                Items can be restored from this panel’s trash menu. Space is retained on the source node.
              </Typography>
            )}
            {error && <Alert severity="error">{error}</Alert>}
          </Stack>
        }
      />
      <Drawer
        anchor="right"
        open={queueOpen && visible}
        onClose={() => setQueueOpen(false)}
        slotProps={{ paper: { sx: { width: { xs: '100%', sm: 440 }, maxWidth: '100%' } } }}
      >
        <Stack direction="row" sx={{ p: 2, alignItems: 'center' }}>
          <Typography sx={{ flex: 1, fontWeight: 600 }}>Transfers</Typography>
          <IconButton aria-label="Close transfers" onClick={() => setQueueOpen(false)}>
            <CloseIcon />
          </IconButton>
        </Stack>
        <Typography variant="caption" color="text.secondary" sx={{ px: 2, pb: 2 }}>
          Node transfers run in daemon. Interrupted jobs resume only on your command.
        </Typography>
        <Box sx={{ px: 2 }}>
          <OperationStatus active={busy} label={operation ?? ''} />
        </Box>
        {jobs.error && <Alert severity="error">{jobs.error}</Alert>}
        {error && <Alert severity="error">{error}</Alert>}
        {jobs.loading && !jobs.data && (
          <Box sx={{ px: 2 }}>
            <OperationStatus active label="Loading transfers" />
          </Box>
        )}
        {jobs.data?.length === 0 && (
          <Typography color="text.secondary" sx={{ p: 2 }}>
            No transfers yet
          </Typography>
        )}
        {(jobs.data ?? []).map((job) => (
          <Box key={job.id} sx={{ p: 2, borderTop: 1, borderColor: 'divider', overflowWrap: 'anywhere' }}>
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mb: 1 }}>
              <Typography variant="body2" sx={{ flex: 1 }}>
                {job.source.map((s) => s.path.split('/').at(-1)).join(', ')}
              </Typography>
              <Chip
                size="small"
                variant="outlined"
                color={
                  job.cleanupPending || job.state === 'failed' || job.state === 'interrupted'
                    ? 'warning'
                    : job.state === 'completed'
                      ? 'success'
                      : 'default'
                }
                label={job.state}
              />
            </Stack>
            <Typography variant="caption" color="text.secondary">
              {job.source
                .map((s) => hostName(s.nodeId))
                .filter((v, i, a) => a.indexOf(v) === i)
                .join(', ')}{' '}
              → {label(job.destination)}
            </Typography>
            <FileTransferProgress job={job} />
            {job.currentPath && (
              <Typography variant="caption" sx={{ display: 'block' }} color="text.secondary">
                {job.currentPath}
              </Typography>
            )}
            {job.error && (
              <Alert severity="warning" sx={{ mt: 1 }}>
                {job.error}
              </Alert>
            )}
            <Stack direction="row" spacing={1}>
              {['running', 'planning'].includes(job.state) && (
                <Button
                  size="small"
                  disabled={busy}
                  onClick={() =>
                    void act('Pausing transfer', async () => {
                      await files.controlTransfer({ id: job.id, action: 'pause' });
                      await jobs.refresh();
                    })
                  }
                >
                  Pause
                </Button>
              )}
              {(job.cleanupPending || ['paused', 'failed', 'interrupted'].includes(job.state)) && (
                <Button
                  size="small"
                  disabled={busy}
                  onClick={() =>
                    void act(job.cleanupPending ? 'Cleaning up transfer data' : 'Resuming transfer', async () => {
                      await files.controlTransfer({ id: job.id, action: 'resume' });
                      await jobs.refresh();
                    })
                  }
                >
                  {job.cleanupPending ? 'Retry cleanup' : 'Resume'}
                </Button>
              )}
              {!['completed', 'cancelled'].includes(job.state) && (
                <Button
                  size="small"
                  disabled={busy}
                  onClick={() =>
                    void act('Cancelling transfer', async () => {
                      await files.controlTransfer({ id: job.id, action: 'cancel' });
                      await jobs.refresh();
                      refresh();
                    })
                  }
                >
                  Cancel
                </Button>
              )}
            </Stack>
          </Box>
        ))}
      </Drawer>
      <Dialog open={Boolean(trash) && visible} onClose={() => setTrash(null)} fullWidth maxWidth="sm">
        <DialogTitle>Restore from trash</DialogTitle>
        <DialogContent>
          <OperationStatus active={busy} label={operation ?? ''} />
          {error && <Alert severity="error">{error}</Alert>}
          {!trash?.items.length && <Typography color="text.secondary">Trash is empty</Typography>}
          {trash?.items.map((item) => (
            <Stack key={item.id} direction="row" spacing={1} sx={{ alignItems: 'center', py: 1 }}>
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
                  {item.path}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  {new Date(item.removedAt).toLocaleString()}
                </Typography>
              </Box>
              <Button
                disabled={busy}
                onClick={() =>
                  void act('Restoring file', async () => {
                    await files.restore({ nodeId: trash.pane.location.nodeId, id: item.id });
                    if (!mounted.current) return;
                    setTrash({ ...trash, items: await files.trashList(trash.pane.location) });
                    refresh();
                  })
                }
              >
                Restore
              </Button>
            </Stack>
          ))}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setTrash(null)}>Close</Button>
        </DialogActions>
      </Dialog>
      <Dialog
        open={editorOpen && visible && Boolean(buffer)}
        aria-label="File editor"
        onClose={() => setEditorOpen(false)}
        fullScreen={compact}
        maxWidth="xl"
        fullWidth
        keepMounted
        slotProps={{ paper: { sx: { height: compact ? '100%' : '86dvh', minHeight: 0, overflow: 'hidden' } } }}
      >
        <Stack
          data-keyboard-region="Editor tabs"
          direction="row"
          spacing={1}
          sx={{ px: 1, alignItems: 'center', borderBottom: 1, borderColor: 'divider', minWidth: 0 }}
        >
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Tabs
              value={editorId}
              onChange={setEditorId}
              onClose={(id) => closeBuffer(id)}
              variant="scrollable"
              scrollButtons="auto"
              aria-label="Open files"
              tabs={buffers.map((b) => ({
                value: b.id,
                label: `${b.location.path.split('/').at(-1)}${b.text !== b.document.content ? ' •' : ''}`,
                closable: true,
                closeDisabled: busy,
                closeLabel: `Close file ${b.location.path}`,
              }))}
            />
          </Box>
          <Tooltip title="Minimize editor; buffers stay open">
            <IconButton aria-label="Minimize editor" onClick={() => setEditorOpen(false)}>
              <CloseIcon />
            </IconButton>
          </Tooltip>
        </Stack>
        {buffer && (
          <>
            <Stack
              data-keyboard-region="Editor tools"
              direction="row"
              spacing={1}
              sx={{ p: 1, alignItems: 'center', flexWrap: 'wrap', gap: 0.5 }}
            >
              <Typography
                variant="caption"
                sx={{ flex: 1, minWidth: 160, overflowWrap: 'anywhere', fontFamily: 'monospace' }}
              >
                {label(buffer.location)}
              </Typography>
              <Chip
                size="small"
                variant="outlined"
                label={buffer.readOnly ? 'Read only' : buffer.text !== buffer.document.content ? 'Unsaved' : 'Saved'}
              />
              <Button
                size="small"
                disabled={busy || buffer.readOnly || lineEnding(buffer.text) === 'mixed'}
                onClick={() => {
                  setEditorOpen(false);
                  setName(buffer.location.path.split('/').at(-1) + '.copy');
                  setPending({
                    action: 'saveCopy',
                    pane: {
                      location: { ...buffer.location, path: buffer.location.path.split('/').slice(0, -1).join('/') },
                      root: { id: buffer.location.rootId, label: buffer.location.rootId, readOnly: false },
                      entries: [],
                    },
                    buffer,
                  });
                }}
              >
                Save copy
              </Button>
              <Button size="small" disabled={busy} onClick={() => setReloadBuffer(buffer.id)}>
                Reload
              </Button>
              <ToggleButton
                size="small"
                value="wrap"
                selected={wrapEditor}
                onChange={() => setWrapEditor((value) => !value)}
                aria-label="Wrap long lines"
              >
                Wrap
              </ToggleButton>
              <Button
                size="small"
                variant="contained"
                loading={operation?.startsWith('Saving ') ?? false}
                disabled={
                  busy ||
                  buffer.readOnly ||
                  buffer.text === buffer.document.content ||
                  lineEnding(buffer.text) === 'mixed'
                }
                onClick={() => void save(buffer)}
              >
                Save
              </Button>
            </Stack>
            <Box sx={{ px: 1 }}>
              <OperationStatus active={busy} label={operation ?? ''} />
            </Box>
            {error && (
              <Alert severity="error" onClose={() => setError('')}>
                {error}
              </Alert>
            )}
            {lineEnding(buffer.text) === 'mixed' && (
              <Alert severity="info">Mixed line endings: preview is read only to preserve the original bytes.</Alert>
            )}
          </>
        )}
        <Suspense fallback={<LinearProgress />}>
          {buffers.map((b) => (
            <Box key={b.id} sx={{ display: b.id === editorId ? 'flex' : 'none', flex: 1, minHeight: 0, minWidth: 0 }}>
              <CodeEditor
                key={`${b.id}:${b.revision}`}
                initial={b.text}
                name={b.location.path}
                readOnly={b.readOnly}
                active={editorOpen && visible && b.id === editorId}
                wrap={wrapEditor}
                onPosition={(position) => {
                  if (b.id === editorId) setEditorPosition(position);
                }}
                onChange={(text) =>
                  setBuffers((all) => all.map((item) => (item.id === b.id ? { ...item, text } : item)))
                }
                onSave={() => {
                  const current = buffersRef.current.find((item) => item.id === b.id);
                  if (current && !busy && current.text !== current.document.content) void save(current);
                }}
              />
            </Box>
          ))}
        </Suspense>
        <Typography
          variant="caption"
          color="text.secondary"
          sx={{ px: 2, py: 0.5, borderTop: 1, borderColor: 'divider' }}
        >
          Ln {editorPosition.line}, Col {editorPosition.column}
          {editorPosition.selected ? ` · ${editorPosition.selected} selected` : ''} · UTF-8
          {buffer?.document.bom ? ' BOM' : ''} · {buffer ? fileBytes(new TextEncoder().encode(buffer.text).length) : ''}{' '}
          · Ctrl/⌘+S save · Ctrl/⌘+F find · changes checked against the file version
        </Typography>
      </Dialog>
      <ConfirmDialog
        open={Boolean(reloadBuffer)}
        title="Reload the saved file?"
        content="This replaces the editor buffer with the current file on the node. Unsaved text will be discarded."
        confirmLabel="Reload"
        loading={busy}
        onClose={() => setReloadBuffer(null)}
        onConfirm={() =>
          act('Reloading saved file', async () => {
            const current = buffersRef.current.find((b) => b.id === reloadBuffer);
            if (!current) return;
            const document = await files.readText(current.location);
            setBuffers((all) =>
              all.map((b) =>
                b.id === current.id ? { ...b, document, text: document.content, revision: b.revision + 1 } : b
              )
            );
            setReloadBuffer(null);
          })
        }
      />
      <ConfirmDialog
        open={Boolean(discard)}
        title="Discard unsaved changes?"
        content="The saved file will remain unchanged. This editor buffer will be closed."
        confirmLabel="Discard"
        confirmColor="warning"
        onClose={() => setDiscard(null)}
        onConfirm={() => {
          if (discard) closeBuffer(discard, true);
        }}
      />
    </Box>
  );
}
