/**
 * Prism E2E Test Application
 *
 * A minimal Vite application for testing Prism components.
 * Each route renders a specific component scenario for E2E tests.
 */

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Routes, Route } from 'react-router-dom';
import { ThemeProvider } from '@mui/material/styles';
import CssBaseline from '@mui/material/CssBaseline';

import { createPrismTheme } from '../../src/theme';
import { PrismProvider } from '../../src/core/provider';
import { DialogTestPage } from './pages/dialog';
import { DashboardBlockTestPage } from './pages/dashboard-block';
import { FormTestPage } from './pages/form';
import { NavigationTestPage } from './pages/navigation';
import { MenuTestPage } from './pages/menu';
import { PopoverInteractionTestPage } from './pages/popover-interaction';
import { TabsTestPage } from './pages/tabs';
import { SnackbarTestPage } from './pages/snackbar';
import { ColorsTestPage } from './pages/colors';
import { AnimationsTestPage } from './pages/animations';
import { ButtonsTestPage } from './pages/buttons';
import { ResearchTestPage } from './pages/research';
import { HeaderLayoutTestPage } from './pages/header-layout';
import { KnowledgeGraphTestPage } from './pages/knowledge-graph';

function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/test/header-layout" element={<HeaderLayoutTestPage />} />
        <Route path="/test/dialog" element={<DialogTestPage />} />
        <Route path="/test/dashboard-block" element={<DashboardBlockTestPage />} />
        <Route path="/test/form" element={<FormTestPage />} />
        <Route path="/test/navigation" element={<NavigationTestPage />} />
        <Route path="/test/menu" element={<MenuTestPage />} />
        <Route path="/test/popover-interaction" element={<PopoverInteractionTestPage />} />
        <Route path="/test/tabs" element={<TabsTestPage />} />
        <Route path="/test/snackbar" element={<SnackbarTestPage />} />
        <Route path="/test/colors" element={<ColorsTestPage />} />
        <Route path="/test/animations" element={<AnimationsTestPage />} />
        <Route path="/test/buttons" element={<ButtonsTestPage />} />
        <Route path="/test/knowledge-graph" element={<KnowledgeGraphTestPage />} />
        <Route path="/test/research" element={<ResearchTestPage />} />
        <Route
          path="/"
          element={
            <div style={{ padding: 20 }}>
              <h1>Prism E2E Test Application</h1>
              <p>Navigate to a test route to view components.</p>
              <ul>
                <li>
                  <a href="/test/dialog">Dialog Tests</a>
                </li>
                <li>
                  <a href="/test/dashboard-block">Dashboard Block Tests</a>
                </li>
                <li>
                  <a href="/test/form">Form Tests</a>
                </li>
                <li>
                  <a href="/test/navigation">Navigation Tests</a>
                </li>
                <li>
                  <a href="/test/menu">Menu Tests</a>
                </li>
                <li>
                  <a href="/test/tabs">Tabs Tests</a>
                </li>
                <li>
                  <a href="/test/snackbar">Snackbar Tests</a>
                </li>
                <li>
                  <a href="/test/colors">Color Contrast Tests</a>
                </li>
                <li>
                  <a href="/test/animations">Animation Tests</a>
                </li>
                <li>
                  <a href="/test/buttons">Button Tests</a>
                </li>
              </ul>
            </div>
          }
        />
      </Routes>
    </BrowserRouter>
  );
}

function Root() {
  if (window.location.pathname === '/test/initial-settings') {
    const content = <main>Application ready</main>;
    return (
      <PrismProvider defaultSettings={{ mode: 'dark', preset: 'midnight' }}>
        {new URLSearchParams(window.location.search).has('nested') ? <PrismProvider>{content}</PrismProvider> : content}
      </PrismProvider>
    );
  }
  const params = new URLSearchParams(window.location.search);
  if (['/test/research', '/test/knowledge-graph'].includes(window.location.pathname)) {
    return (
      <StrictMode>
        <PrismProvider defaultSettings={{ mode: params.get('mode') === 'dark' ? 'dark' : 'light' }}>
          <App />
        </PrismProvider>
      </StrictMode>
    );
  }
  const theme = createPrismTheme({
    mode: params.get('mode') === 'dark' ? 'dark' : 'light',
    direction: params.get('dir') === 'rtl' ? 'rtl' : 'ltr',
  });

  return (
    <StrictMode>
      <ThemeProvider theme={theme}>
        <CssBaseline />
        <App />
      </ThemeProvider>
    </StrictMode>
  );
}

createRoot(document.getElementById('root')!).render(<Root />);
