import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import TextField from '@mui/material/TextField';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { PrismProvider } from '@omnitron-dev/prism/core';
import { mobileDialogSheetSx } from '@omnitron-dev/prism/components/confirm-dialog';
import { Tabs } from '@omnitron-dev/prism/components/tabs';
import { Chip, multilineChipSx, SvgIcon } from '@omnitron-dev/prism/ui';
import { OmnitronBrand, OmnitronMark, OmnitronSplash, omnitronTheme } from '@omnitron-dev/prism/identity';
import SignInPage from '../../src/pages/auth/sign-in';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';

const params = new URLSearchParams(location.search);
const mode = params.get('mode') === 'light' ? 'light' : 'dark';

function Sections() {
  const [selection, select] = useState('edit');
  return <Box data-testid="sections" sx={{ width: 481, maxWidth: '100%' }}>
    <Tabs aria-label="Sections" compactBelow={480} value={selection} onChange={select} tabs={[
      { value: 'list', label: 'List', panelId: 'list' },
      { value: 'edit', label: 'Review pending updates and edit notification preferences', panelId: 'edit' },
    ]} />
    <section id="list" aria-label="List" hidden={selection !== 'list'}>Items</section>
    <section id="edit" aria-label="Editor" hidden={selection !== 'edit'}><input aria-label="Draft" /></section>
  </Box>;
}

function Chips() {
  const [removed, setRemoved] = useState(false);
  const name = 'ProductionEuropeNorthCustomerNotificationDeliveryService';
  return <Stack spacing={2} sx={{ p: 2, alignItems: 'flex-start' }}>
    {removed ? <Button onClick={() => setRemoved(false)}>Restore</Button> : (
      <Chip size="small" variant="outlined" label={name} sx={multilineChipSx}
        icon={<SvgIcon><circle cx="12" cy="12" r="8" /></SvgIcon>}
        aria-keyshortcuts="Delete Backspace" onDelete={() => setRemoved(true)} />
    )}
    <Chip data-testid="single-line" size="small" label={name} />
  </Stack>;
}

function FormDialog() {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return <>
    <Button onClick={() => setOpen(true)}>Edit form</Button>
    <Dialog open={open} onClose={close} scroll="paper" sx={mobileDialogSheetSx}>
      <DialogTitle>Form fields</DialogTitle>
      <DialogContent dividers>
        <Stack spacing={2}>
          {Array.from({ length: 8 }, (_, i) => <TextField key={i} label={'Field ' + (i + 1)} autoFocus={i === 0} />)}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={close}>Cancel</Button>
        <Button onClick={close}>Apply</Button>
      </DialogActions>
    </Dialog>
  </>;
}

createRoot(document.getElementById('root')!).render(
  <PrismProvider mode={mode} themeOverrides={omnitronTheme} defaultSettings={{ preset: 'minimal' }}>
    <MemoryRouter>
      {params.has('sections') ? <Sections /> : params.has('chips') ? <Chips /> : params.has('sheet') ? <FormDialog /> : <Box sx={{ p: { xs: 2, sm: 4 }, maxWidth: 1200, mx: 'auto' }}>
        <OmnitronBrand size={36} />
        <Typography variant="h3" sx={{ mt: 4, mb: 1 }}>Operational clarity.</Typography>
        <Typography color="text.secondary" sx={{ mb: 4 }}>One visual language for infrastructure and its documentation.</Typography>
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' }, gap: 3 }}>
          <Card><CardContent><SignInPage /></CardContent></Card>
          <Stack spacing={3}>
            <Card><OmnitronSplash message="Checking your session…" /></Card>
            <Card><OmnitronSplash progress={37} message="Uploading archive" /></Card>
          </Stack>
          <Card><OmnitronSplash state="success" message="Workspace ready" /></Card>
          <Card><OmnitronSplash state="error" message="Connection lost" action={<Button variant="outlined">Retry connection</Button>} /></Card>
        </Box>
        <Stack direction="row" spacing={2} sx={{ mt: 4, alignItems: 'center' }}>
          {[16, 24, 32, 48].map(size => <OmnitronMark key={size} size={size} />)}
        </Stack>
      </Box>}
    </MemoryRouter>
  </PrismProvider>,
);
