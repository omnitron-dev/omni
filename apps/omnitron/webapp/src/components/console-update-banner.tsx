import { useMemo } from 'react';
import Button from '@mui/material/Button';
import { createUpdateMonitor, UpdateNotice, useUpdateMonitor } from '@omnitron-dev/prism/components/alert';

const build = /^[a-f0-9]{64}$/;

function consoleUpdates() {
  return createUpdateMonitor<void>({
    async read(signal) {
      const current = document.querySelector<HTMLMetaElement>('meta[name="omnitron-console-build"]')?.content;
      if (!current || !build.test(current)) return null;
      const result = await fetch('/console-version.json', { cache: 'no-store', signal });
      if (!result.ok) return null;
      const data: unknown = await result.json();
      if (!data || typeof data !== 'object' || !('version' in data) ||
          typeof data.version !== 'string' || !build.test(data.version)) return null;
      return { kind: data.version === current ? 'current' : 'available', data: undefined };
    },
  });
}

/** Keep editors and terminal sessions mounted until the operator elects to reload. */
export function ConsoleUpdateBanner() {
  const { kind } = useUpdateMonitor(useMemo(consoleUpdates, []));
  if (kind !== 'available' && kind !== 'load-error') return null;
  return (
    <UpdateNotice kind={kind}
      action={<Button color="inherit" size="small" onClick={() => window.location.reload()}>Reload</Button>}>
      {kind === 'available' ? 'Console update available.' : 'This page could not load. Check your connection.'}
      {' Save open edits before reloading.'}
    </UpdateNotice>
  );
}
