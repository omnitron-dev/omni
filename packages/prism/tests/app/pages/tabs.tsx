/**
 * Tabs Test Page
 *
 * Renders Prism Tabs component for E2E and accessibility testing.
 */

import { useState } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import MuiTabs from '@mui/material/Tabs';
import Tab from '@mui/material/Tab';
import Button from '@mui/material/Button';
import { ThemeProvider, useTheme } from '@mui/material/styles';
import { TabPanel, Tabs } from '../../../src/components/tabs';

export function TabsTestPage() {
  const [verticalValue, setVerticalValue] = useState(0);

  const handleVerticalChange = (_event: React.SyntheticEvent, newValue: number) => {
    setVerticalValue(newValue);
  };

  if (new URLSearchParams(window.location.search).has('scroll')) return <ScrollingTabsCase />;

  return (
    <Box sx={{ p: 3 }}>
      <Typography variant="h4" gutterBottom>
        Tabs Test Page
      </Typography>

      {/* Horizontal Tabs */}
      <Typography variant="h6" sx={{ mt: 2, mb: 1 }}>
        Horizontal Tabs
      </Typography>
      <Box sx={{ width: '100%', border: 1, borderColor: 'divider', borderRadius: 1 }}>
        <Tabs aria-label="Demo tabs" data-testid="horizontal-tabs">
          <TabPanel value="overview" label="Overview">
            <Typography data-testid="content-overview">Overview content</Typography>
          </TabPanel>
          <TabPanel value="item details" label="Details">
            <Typography data-testid="content-details">Details content</Typography>
          </TabPanel>
          <TabPanel value="settings" label="Settings" tabIndex={-1}>
            <Button data-testid="content-settings">Edit preferences</Button>
          </TabPanel>
          <TabPanel value="history" label="History">
            <Typography data-testid="content-history">History content</Typography>
          </TabPanel>
        </Tabs>
      </Box>

      {/* Vertical Tabs */}
      <Typography variant="h6" sx={{ mt: 4, mb: 1 }}>
        Vertical Tabs
      </Typography>
      <Box
        sx={{
          display: 'flex',
          height: 224,
          border: 1,
          borderColor: 'divider',
          borderRadius: 1,
        }}
      >
        <MuiTabs
          orientation="vertical"
          variant="scrollable"
          value={verticalValue}
          onChange={handleVerticalChange}
          aria-label="Vertical tabs"
          sx={{ borderRight: 1, borderColor: 'divider' }}
          data-testid="vertical-tabs"
        >
          <Tab label="Item One" data-testid="vtab-1" />
          <Tab label="Item Two" data-testid="vtab-2" />
          <Tab label="Item Three" data-testid="vtab-3" />
        </MuiTabs>
        <Box sx={{ flex: 1, p: 2 }}>
          {verticalValue === 0 && <Typography data-testid="vcontent-1">Content for Item One</Typography>}
          {verticalValue === 1 && <Typography data-testid="vcontent-2">Content for Item Two</Typography>}
          {verticalValue === 2 && <Typography data-testid="vcontent-3">Content for Item Three</Typography>}
        </Box>
      </Box>

      {/* Disabled Tab */}
      <Typography variant="h6" sx={{ mt: 4, mb: 1 }}>
        Tabs with Disabled
      </Typography>
      <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1 }}>
        <MuiTabs value={0} aria-label="Tabs with disabled" data-testid="tabs-with-disabled">
          <Tab label="Active" data-testid="tab-active" />
          <Tab label="Disabled" disabled data-testid="tab-disabled" />
          <Tab label="Also Active" data-testid="tab-also-active" />
        </MuiTabs>
      </Box>
    </Box>
  );
}

/** Long labels exercise the real scroll owner without application-specific layout. */
function ScrollingTabsCase() {
  const theme = useTheme();
  const params = new URLSearchParams(window.location.search);
  const vertical = params.get('orientation') === 'vertical';
  const [selected, setSelected] = useState(0);
  const [mounted, setMounted] = useState(true);
  const [reduceMotion, setReduceMotion] = useState(false);
  const labels = ['Overview', 'Pending reviews', 'Access rules', 'Preferences', 'Activity log'];
  return (
    <ThemeProvider
      theme={{
        ...theme,
        motion: { ...theme.motion, reducedMotion: reduceMotion ? 'always' : 'never' },
      }}
    >
      <Box sx={{ p: 1 }}>
        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, mb: 2 }}>
          <Button onClick={() => setSelected(labels.length - 1)}>Select last</Button>
          <Button onClick={() => setSelected(0)}>Select first</Button>
          <Button
            onClick={() => {
              setReduceMotion(true);
              setSelected(0);
            }}
          >
            Reduce motion and select first
          </Button>
          <Button onClick={() => setMounted(false)}>Unmount tabs</Button>
        </Box>
        {mounted && (
          <MuiTabs
            value={selected}
            onChange={(_, next: number) => setSelected(next)}
            orientation={vertical ? 'vertical' : 'horizontal'}
            variant="scrollable"
            scrollButtons="auto"
            allowScrollButtonsMobile
            aria-label="Scrollable workspace sections"
            sx={{ maxWidth: 320, ...(vertical && { height: 160 }), border: 1, borderColor: 'divider' }}
          >
            {labels.map((label, index) => (
              <Tab key={label} value={index} label={label} />
            ))}
          </MuiTabs>
        )}
      </Box>
    </ThemeProvider>
  );
}
