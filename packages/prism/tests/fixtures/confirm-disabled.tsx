import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ThemeProvider } from '@mui/material/styles';
import { createPrismTheme } from '../../src/theme/create-theme.js';
import { ConfirmDialog } from '../../src/components/confirm-dialog/confirm-dialog.js';

function Review() {
  const [open, setOpen] = useState(false);
  const [disabled, setDisabled] = useState(false);
  const [loading, setLoading] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Review</button>
      <ConfirmDialog open={open} mobileSheet title="Remove?" content="This action is permanent."
        disabled={disabled} loading={loading}
        onClose={() => setOpen(false)}
        onConfirm={() => { document.title = 'confirmed'; }} />
      <button id="revoke" onClick={() => setDisabled(true)}>Revoke</button>
      <button id="loading" onClick={() => setLoading(previous => !previous)}>Toggle loading</button>
    </>
  );
}

createRoot(document.querySelector('main')!).render(<ThemeProvider theme={createPrismTheme()}><Review /></ThemeProvider>);
