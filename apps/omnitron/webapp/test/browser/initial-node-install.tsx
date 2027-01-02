import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PrismProvider } from '@omnitron-dev/prism/core';
import { omnitronTheme } from '@omnitron-dev/prism/identity';
import { Button } from '@omnitron-dev/prism/ui';
import type { INodeWithStatus } from '@omnitron-dev/omnitron/dto/services';
import { InitialInstallDialog } from '../../src/components/initial-node-install';
import { PlatformUpdates } from '../../src/components/platform-updates';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';

const node: INodeWithStatus = {
  name: 'Example Linux staging node', id: '083fe2c5-80c3-45ce-aeaf-fd55ecc69751', host: 'staging-01.example.invalid',
  sshAuthMethod: 'key', sshUser: 'admin', sshPort: 22, daemonPort: 9700, status: null, isLocal: false, tags: [],
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', runtime: 'node',
};
function Fixture() {
  const [open, setOpen] = useState(false);
  if (location.hash === '#update') return <PlatformUpdates operator="operator" canUpdate nodes={[node]} />;
  return <>
    <Button onClick={() => setOpen(true)}>Open installation</Button>
    {open && <InitialInstallDialog node={node} available operator="operator" onClose={() => setOpen(false)} onVerified={() => {}} />}
  </>;
}
createRoot(document.querySelector('main')!).render(
  <PrismProvider mode="dark" themeOverrides={omnitronTheme} defaultSettings={{ preset: 'minimal' }}>
    <Fixture />
  </PrismProvider>
);
