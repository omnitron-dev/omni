import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PrismProvider } from '@omnitron-dev/prism/core';
import { Button } from '@omnitron-dev/prism/ui';
import { LumenSearchDialog, type NetronSearchClient } from '@omnitron-dev/lumen-ui';

const client: NetronSearchClient = { search: async query => {
  const response = await fetch(`/search-fixture?q=${encodeURIComponent(query)}`);
  if (!response.ok) throw new Error('Search service unavailable');
  return response.json();
} };

function SearchFixture() {
  const [open, setOpen] = useState(false);
  const trigger = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    const openSearch = (event: KeyboardEvent) => {
      if (event.key === 'k' && event.ctrlKey) {
        event.preventDefault();
        setOpen(true);
      }
    };
    document.addEventListener('keydown', openSearch);
    return () => document.removeEventListener('keydown', openSearch);
  }, []);
  const locale = new URLSearchParams(location.search).get('locale') ?? 'en';
  return <PrismProvider mode={matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'}>
    <Button ref={trigger} onClick={() => setOpen(true)}>Search documentation</Button>
    <LumenSearchDialog open={open} onClose={() => setOpen(false)} defaultTab="semantic" rpcClient={client}
      locale={locale} pagefindLanguage="en" returnFocusRef={trigger} />
    <p id="guide">Documentation</p>
  </PrismProvider>;
}
createRoot(document.getElementById('root')!).render(<SearchFixture />);
