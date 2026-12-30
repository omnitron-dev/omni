import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { BackendRuntimeCard } from 'src/components/backend-runtime';
import { useEffect, useState } from 'react';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import CardHeader from '@mui/material/CardHeader';
import Typography from '@mui/material/Typography';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import Chip from '@mui/material/Chip';
import InputAdornment from '@mui/material/InputAdornment';
import CircularProgress from '@mui/material/CircularProgress';
import Switch from '@mui/material/Switch';
import FormControlLabel from '@mui/material/FormControlLabel';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
import FormControl from '@mui/material/FormControl';
import Divider from '@mui/material/Divider';
import Box from '@mui/material/Box';

import { EyeIcon, DeleteIcon } from 'src/assets/icons';

import { Alert, FormAlert } from '@omnitron-dev/prism/components/alert';
import { TabPanel, Tabs } from '@omnitron-dev/prism/components/tabs';
import { Table, type TableColumn } from '@omnitron-dev/prism/components/table';
import { useAuthStore, type ConsoleUser } from 'src/auth/store';
import { useAccess } from 'src/auth/access';
import { usePageTab } from 'src/hooks/use-page-tab';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { auth } from 'src/netron/client';
import { formatDateShort, timeAgo } from 'src/utils/formatters';

import type { OmnitronActiveSession } from '@omnitron-dev/omnitron/dto/services';
import { consolePasswordError } from '@omnitron-dev/omnitron/dto/services';
import { writeStored } from '../utils/storage';
import { ALERT_SEVERITIES } from '@omnitron-dev/omnitron/alerts';
import {
  LS_ALERT_SEVERITY,
  LS_DESKTOP_NOTIFICATIONS,
  LS_SOUND_ALERTS,
  readLocalBool,
  readMinSeverity,
  writeLocalBool,
} from '../utils/alert-notify-settings';

// =============================================================================
// Shared
// =============================================================================

const cardSx = { borderRadius: 2 } as const;
const cardContentSx = { p: 3, '&:last-child': { pb: 3 } } as const;

function InfoRow({ label, value, mono }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <Stack
      direction="row"
      sx={{
        justifyContent: "space-between",
        alignItems: "center",
        gap: 2,
        minWidth: 0,
        py: 0.5
      }}>
      <Typography variant="body2" sx={{
        color: "text.secondary"
      }}>{label}</Typography>
      <Typography
        // `value` is a ReactNode, and one caller passes a Chip — a <div>.
        // Typography renders a <p> by default, and a <div> inside a <p> is
        // invalid HTML that React reports as a nesting error. The element is
        // a row label's value, not a paragraph.
        component="div"
        variant="body2"
        sx={{
          fontWeight: 600,
          minWidth: 0, overflowWrap: 'anywhere', textAlign: 'right',
          ...(mono && { fontFamily: 'monospace', fontSize: '0.8rem' }),
        }}>
        {value}
      </Typography>
    </Stack>
  );
}

// =============================================================================
// General Tab
// =============================================================================

function GeneralSection({ user }: { user: ConsoleUser }) {
  const { can } = useAccess();
  return (
    <Stack spacing={2}>
    <Card variant="outlined" sx={{ ...cardSx, maxWidth: 480 }}>
      <CardHeader title="Profile" subheader="Account information" />
      <CardContent sx={{ ...cardContentSx, pt: 0 }}>
        <Stack spacing={0.5}>
          <InfoRow label="Username" value={user.username} mono />
          <InfoRow label="Display Name" value={user.displayName} />
          <InfoRow label="Role" value={<Chip label={user.role} size="small" variant="outlined" sx={{ height: 22, fontSize: '0.7rem', fontWeight: 600 }} />} />
          <InfoRow label="User ID" value={user.id} mono />
        </Stack>
      </CardContent>
    </Card>
    {can('OmnitronBackend.status') && <BackendRuntimeCard />}
    </Stack>
  );
}

// =============================================================================
// Security Tab
// =============================================================================

function SecuritySection({ active }: { active: boolean }) {
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showOld, setShowOld] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Keep a pending request and its result, never the hidden password draft.
  useEffect(() => {
    if (active) return;
    setOldPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setShowOld(false);
    setShowNew(false);
  }, [active]);
  if (!active) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccess(false);
    if (!oldPassword || !newPassword) { setError('All fields are required.'); return; }
    if (newPassword !== confirmPassword) { setError('New passwords do not match.'); return; }
    const passwordError = consolePasswordError(newPassword);
    if (passwordError) { setError(passwordError); return; }

    setSubmitting(true);
    try {
      await auth.changePassword({ oldPassword, newPassword });
      setSuccess(true);
      setOldPassword('');
      setNewPassword('');
      setConfirmPassword('');
    } catch (err: any) {
      setError(err?.message ?? 'Failed to change password');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card variant="outlined" sx={{ ...cardSx, maxWidth: 480 }}>
      <CardHeader slotProps={{ title: { variant: 'subtitle1', fontWeight: 700 }, subheader: { variant: 'caption' } }} title="Change Password" subheader="Update your account credentials" />
      <CardContent sx={{ ...cardContentSx, pt: 0 }}>
        {success && <Alert closable severity="success" variant="outlined" sx={{ mb: 2 }} onClose={() => setSuccess(false)}>Password changed successfully.</Alert>}
        {error && <FormAlert sx={{ mb: 2 }} onClose={() => setError(null)}>{error}</FormAlert>}
        <form onSubmit={handleSubmit} noValidate>
          <Stack spacing={2}>
            <TextField size="small" label="Current Password" type={showOld ? 'text' : 'password'} value={oldPassword} onChange={(e) => setOldPassword(e.target.value)} autoComplete="current-password" fullWidth
              slotProps={{ input: { endAdornment: <InputAdornment position="end">
                <IconButton size="small" aria-label={showOld ? 'Hide current password' : 'Show current password'}
                  aria-pressed={showOld} onClick={() => setShowOld(!showOld)} edge="end">
                  <EyeIcon open={showOld} sx={{ fontSize: 18 }} />
                </IconButton>
              </InputAdornment> } }} />
            <TextField size="small" label="New Password" type={showNew ? 'text' : 'password'} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} autoComplete="new-password" fullWidth
              slotProps={{ input: { endAdornment: <InputAdornment position="end">
                <IconButton size="small" aria-label={showNew ? 'Hide new passwords' : 'Show new passwords'}
                  aria-pressed={showNew} onClick={() => setShowNew(!showNew)} edge="end">
                  <EyeIcon open={showNew} sx={{ fontSize: 18 }} />
                </IconButton>
              </InputAdornment> } }} />
            <TextField size="small" label="Confirm New Password" type={showNew ? 'text' : 'password'} value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} autoComplete="new-password" fullWidth />
            <Button type="submit" variant="contained" size="small" disabled={submitting} startIcon={submitting ? <CircularProgress size={16} color="inherit" /> : undefined} sx={{ alignSelf: 'flex-start' }}>
              {submitting ? 'Changing...' : 'Change Password'}
            </Button>
          </Stack>
        </form>
      </CardContent>
    </Card>
  );
}

// =============================================================================
// Sessions Tab
// =============================================================================

function SessionsSection({ active }: { active: boolean }) {
  const { can } = useAccess();
  const canRevoke = can('OmnitronAuth.signOut');
  const [error, setError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState(false);
  // Reconcile with the server after revocation, or on the next visit if the tab is hidden.
  const list = usePolledResource(async () => {
    const data = await auth.getActiveSessions();
    if (!Array.isArray(data)) throw new Error('Invalid session list.');
    return data;
  }, { intervalMs: null, enabled: active && !revoking });
  if (!active) return null;

  const sessions = list.data ?? [];
  const others = sessions.filter(session => !session.current);
  const loading = list.loading || revoking;

  const revoke = async (targets: OmnitronActiveSession[]) => {
    setError(null);
    setRevoking(true);
    let failures = 0;
    for (const session of targets) {
      try { await auth.signOut({ sessionId: session.id }); } catch { failures++; }
    }
    if (failures) setError(targets.length === 1 ? 'Could not revoke the session.' : `Could not revoke ${failures} of ${targets.length} sessions.`);
    setRevoking(false);
  };

  const sessionColumns: TableColumn<OmnitronActiveSession>[] = [
    {
      id: 'id',
      label: 'Session',
      render: (session) => (
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          <Typography variant="body2" sx={{ fontFamily: 'monospace', fontSize: 12 }}>
            {session.id.slice(0, 8)}...
          </Typography>
          {session.current && (
            <Chip
              label="current"
              size="small"
              color="primary"
              variant="outlined"
              sx={{ height: 20, fontSize: 10 }}
            />
          )}
        </Stack>
      ),
    },
    {
      id: 'ipAddress',
      label: 'IP Address',
      render: (session) => (
        <Typography variant="body2" sx={{ fontFamily: 'monospace', fontSize: 12 }}>
          {session.ipAddress ?? '--'}
        </Typography>
      ),
    },
    {
      id: 'createdAt',
      label: 'Created',
      render: (session) => (
        <Typography variant="caption" sx={{ color: 'text.secondary' }}>
          {timeAgo(session.createdAt)}
        </Typography>
      ),
    },
    {
      id: 'expiresAt',
      label: 'Expires',
      render: (session) => (
        <Typography variant="caption" sx={{ color: 'text.secondary' }}>
          {formatDateShort(session.expiresAt)}
        </Typography>
      ),
    },
    {
      id: 'actions',
      label: 'Actions',
      align: 'center',
      render: (session) =>
        session.current || !canRevoke ? null : (
          <IconButton
            size="small"
            color="error"
            disabled={revoking}
            onClick={() => revoke([session])}
            aria-label={`Revoke session ${session.id.slice(0, 8)}`}
            title="Revoke session"
          >
            <DeleteIcon sx={{ fontSize: 18 }} />
          </IconButton>
        ),
    },
  ];

  return (
    <Card variant="outlined" sx={cardSx}>
      <CardHeader slotProps={{ subheader: { variant: 'caption' }, title: { variant: 'subtitle1', fontWeight: 700 } }}
        title="Active Sessions"
        subheader={revoking ? 'Revoking…' : loading ? 'Loading…' : list.error ? 'Session list unavailable' : `${sessions.length} active session${sessions.length !== 1 ? 's' : ''}`}
        action={canRevoke && others.length > 1 ? <Button size="small" color="error" variant="text" onClick={() => revoke(others)} sx={{ fontSize: '0.7rem' }}>Revoke All Others</Button> : undefined}
      />
      {error && <FormAlert sx={{ mx: 2, mb: 1 }} onClose={() => setError(null)}>{error}</FormAlert>}
      {list.error ? <FormAlert sx={{ mx: 2, mb: 1 }}>{list.error}</FormAlert> : <Table<OmnitronActiveSession>
        scrollLabel="Active sessions"
        sx={{ minWidth: 560 }}
        columns={sessionColumns}
        data={sessions}
        rowKey={(session) => session.id}
        loading={loading}
        loadingRows={2}
        dense
        containerSx={{ border: 'none', borderRadius: 0 }}
        emptyContent={
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>
            No active sessions found.
          </Typography>
        }
      />}
    </Card>
  );
}

// =============================================================================
// Notifications Tab
// =============================================================================

function NotificationsSection() {
  const [desktopNotifications, setDesktopNotifications] = useState(() => readLocalBool(LS_DESKTOP_NOTIFICATIONS, false));
  const [soundAlerts, setSoundAlerts] = useState(() => readLocalBool(LS_SOUND_ALERTS, true));
  const [alertSeverity, setAlertSeverity] = useState<string>(() => readMinSeverity());
  const [permissionState, setPermissionState] = useState<NotificationPermission | 'unsupported'>(() => typeof Notification !== 'undefined' ? Notification.permission : 'unsupported');

  const handleDesktopToggle = async (_: React.ChangeEvent<HTMLInputElement>, checked: boolean) => {
    if (checked && typeof Notification !== 'undefined' && Notification.permission === 'default') {
      const permission = await Notification.requestPermission();
      setPermissionState(permission);
      if (permission !== 'granted') { setDesktopNotifications(false); writeLocalBool(LS_DESKTOP_NOTIFICATIONS, false); return; }
    }
    setDesktopNotifications(checked);
    writeLocalBool(LS_DESKTOP_NOTIFICATIONS, checked);
  };

  return (
    <Card variant="outlined" sx={{ ...cardSx, maxWidth: 480 }}>
      <CardHeader slotProps={{ subheader: { variant: 'caption' }, title: { variant: 'subtitle1', fontWeight: 700 } }} title="Notifications" subheader="Configure alert delivery preferences" />
      <CardContent sx={{ ...cardContentSx, pt: 0 }}>
        <Stack spacing={3}>
          <FormControlLabel
            control={<Switch size="small" checked={desktopNotifications && permissionState === 'granted'} onChange={handleDesktopToggle} disabled={permissionState === 'denied' || permissionState === 'unsupported'} />}
            label={<Box><Typography variant="body2" sx={{
              fontWeight: 600
            }}>Desktop notifications</Typography><Typography variant="caption" sx={{
              color: "text.secondary"
            }}>{permissionState === 'denied' ? 'Blocked by browser — enable in site settings' : permissionState === 'unsupported' ? 'Not supported' : 'Show browser notifications for alerts'}</Typography></Box>}
            sx={{ alignItems: 'flex-start', ml: 0 }}
          />
          <FormControlLabel
            control={<Switch size="small" checked={soundAlerts} onChange={(_, c) => { setSoundAlerts(c); writeLocalBool(LS_SOUND_ALERTS, c); }} />}
            label={<Box><Typography variant="body2" sx={{
              fontWeight: 600
            }}>Sound alerts</Typography><Typography variant="caption" sx={{
              color: "text.secondary"
            }}>Play a tone when an alert fires at or above the minimum severity</Typography></Box>}
            sx={{ alignItems: 'flex-start', ml: 0 }}
          />
          <Divider />
          <Box>
            <Typography
              variant="body2"
              sx={{
                fontWeight: 600,
                mb: 1
              }}>Minimum alert severity</Typography>
            <Typography
              variant="caption"
              sx={{
                color: "text.secondary",
                mb: 1.5,
                display: 'block'
              }}>Only receive notifications at or above this level</Typography>
            <FormControl size="small" fullWidth>
              <Select inputProps={{ 'aria-label': 'Minimum alert severity' }} value={alertSeverity} onChange={(e) => { setAlertSeverity(e.target.value); writeStored(LS_ALERT_SEVERITY, e.target.value); }}>
                {ALERT_SEVERITIES.map((s) => (
                  <MenuItem key={s} value={s} sx={{ textTransform: 'capitalize' }}>
                    {s}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
          </Box>
        </Stack>
      </CardContent>
    </Card>
  );
}

export default function SettingsPage() {
  const user = useAuthStore(s => s.user);
  const { can } = useAccess();
  const [requested, setTab] = usePageTab('general');
  if (!user) return null;

  const canChangePassword = can('OmnitronAuth.changePassword');
  const canReadSessions = can('OmnitronAuth.getActiveSessions');
  const tab = requested === 'notifications' || (requested === 'security' && canChangePassword)
    || (requested === 'sessions' && canReadSessions) ? requested : 'general';

  return (
    <Stack spacing={2}>
      <Breadcrumbs heading="Settings" />
      <Tabs key={user.id} value={tab} onChange={setTab} keepMounted compactBelow="sm" aria-label="Settings" variant="scrollable" scrollButtons="auto">
        <TabPanel value="general" label="General">
          {tab === 'general' && <GeneralSection user={user} />}
        </TabPanel>
        {canChangePassword && <TabPanel value="security" label="Security">
          <SecuritySection active={tab === 'security'} />
        </TabPanel>}
        {canReadSessions && <TabPanel value="sessions" label="Sessions">
          <SessionsSection active={tab === 'sessions'} />
        </TabPanel>}
        <TabPanel value="notifications" label="Notifications">
          {tab === 'notifications' && <NotificationsSection />}
        </TabPanel>
      </Tabs>
    </Stack>
  );
}
