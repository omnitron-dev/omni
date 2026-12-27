# @omnitron-dev/prism

Prism provides UI components and composition tools for React applications. It builds on MUI and supplies a shared theme for navigation, forms, data displays and research documents.

## Capabilities

- Theme primitives, application layouts, forms and navigation.
- Tables, charts, maps, calendars and editors through dedicated component entries.
- Research Markdown rendering, validated widgets, diagrams and source-preserving editing.
- Shared providers and styles for applications using the Omni frontend packages.

`ProviderStack` checks each provider's required props and preserves mounted children when its props change. The handlers from `useDataGridBlock` can be passed directly to `DataGridBlock`. Store factories accept a second type argument for the persisted projection when a store saves selected fields with `partialize`.

## Quick start

```sh
pnpm add @omnitron-dev/prism react react-dom
```

```tsx
'use client';

import { Button, PrismThemeProvider, TextField } from '@omnitron-dev/prism/ui';
import { createPrismTheme } from '@omnitron-dev/prism/theme';

const theme = createPrismTheme({ mode: 'light' });

export function App() {
  return (
    <PrismThemeProvider theme={theme} defaultMode="light">
      <TextField label="Title" size="small" />
      <Button variant="contained">Save</Button>
    </PrismThemeProvider>
  );
}
```

`PrismThemeProvider` suits applications that own appearance preferences. `PrismProvider` also supplies settings and localization. Configure control appearance through the shared theme and preserve visible keyboard focus.

Keep native fragment navigation immediate and respect reduced-motion preferences when adding animation. Breadcrumb links use the secondary text color. The current page uses the primary text color. Both follow the provider’s palette in static markup and after a theme change.

For an embedded reader, pass a stable callback such as a React state setter to
`DocLayout mainRef`. Use the resulting main element as `ScrollSpyProvider root`
with the article's heading IDs. Set a bounded height and `overflowY: 'auto'` on
the main element through the layout's `sx` prop. Scrolling in the article
updates its outline even inside a dialog. Keyboard input in a sibling toolbar
leaves a selected end-of-article anchor in place.

For a server-rendered site, use `PrismProvider modeStorageKey="site-theme"` and `PrismThemeScript` from `@omnitron-dev/prism/core` with the same key. Both use `defaultMode="system"` unless specified. Lumen places the resolved script in the document head automatically. With another renderer, put it ahead of blocking styles and visible content. If it runs outside the provider, specify the selector in `attribute`. MUI owns persistence and operating-system changes. Both palettes are emitted before React loads, with a CSS system fallback when JavaScript or storage is unavailable. A controlled `mode` and `onModeChange` keep ownership in the parent and cannot be combined with `modeStorageKey`. Without either, the provider uses Prism's settings store.

`defaultSettings` supplies initial application preferences for the settings-store mode. Saved values take precedence, including an explicit light theme. With the built-in synchronous storage, MUI receives missing defaults before the browser paints the mounted application. A remount preserves the current selection. Controlled and MUI-persisted modes keep their own mode authority.

Use the optional `appearance` prop to preview a preset, primary color, contrast or font size while editing. Omitted fields follow the saved settings, and a `null` primary color selects the preset color. Supply `mode` for a mode preview. Removing the preview restores the saved appearance. To apply a confirmed selection, the owner can call `useSettingsStore.getState().updateSettings(selection)` once.

Use `theme.vars` and `theme.applyStyles()` for mode-dependent component CSS. Application `themeOverrides` callbacks compile both palettes; their typography and component definitions should not change with the callback's mode. SSR and the initial client tree share the same provider configuration.

Native persisted selection requires CSS variables. An application that explicitly disables them can still use controlled or settings-store modes; its system mode resolves in JavaScript and cannot promise a system-matched first paint on the server.

The CSS baseline styles Shiki's dual-theme tokens for static and interactive code. `syntaxHighlightStyles(theme)` from the theme entry provides the same rules for a standalone code component. Keep the shared styles; sites do not need separate light/dark syntax selectors.

Public component subpaths provide lazy-loading boundaries. Import the documented CSS entry for components that need it. Unused editor, map and chart modules can be removed from production bundles. UI entries declare a React client boundary; `@omnitron-dev/prism/http` is also available to server code.

## Shared application controls

Use `ThemeModeIcon` from `@omnitron-dev/prism/icons` for the selected `light`, `dark` or `system` preference. The semantic `themeLight`, `themeDark` and `themeSystem` slots can be customized through `PrismIconProvider`. Give the surrounding button an accessible action label and use Prism settings to persist the preference.

`LoadingScreen` accepts a branded progress indicator through `slots.progress`. Its existing layout and motion behavior allow applications to share the loading component while supplying their own identity. Use `EmptyContent` for an empty result with a title, description and optional action.

`Tabs` accepts a `tabs` array or `TabPanel` children. An uncontrolled strip starts on the first enabled tab or the supplied `defaultValue`. If its selected tab disappears or becomes disabled, the strip selects an available panel. Pass `value` and `onChange` when the surrounding application owns selection.

The active panel is a keyboard tab stop by default, so readers can reach static text with Tab. For panels that start with a link or control, set `panelTabIndex={-1}` on `Tabs` to move directly to that control. Override this per panel with `TabItem.panelTabIndex` or `<TabPanel tabIndex={0}>`. Each tab with content keeps its `aria-controls` target while hidden. Set `keepMounted` to preserve the contents and their state across switches. Omit `content` for a navigation strip with externally rendered content.

The map entry includes its matching MapLibre worker. Consumers can use `@omnitron-dev/prism/components/map` without configuring a separate worker asset. An explicit `workerUrl` selects a consumer-managed worker when deployment policy requires one.

The documentation catalog pairs rendered examples with their checked-in TypeScript modules. Examples use the public package entries and cover forms, navigation, tables, charts, maps, editors and research documents.

`CursorPagination` in `@omnitron-dev/prism/components/table` provides controlled first, previous and next actions for opaque server cursors. The application supplies available actions, pending state, localized labels and observed item counts. Keyboard focus survives a pending request and the final page. Applications can use the same control for page replacement or appending results.

## Application updates

Use one monitor per application, above the router. The reader interprets your
server's status contract and returns `null` when it cannot establish a state.
The following example expects an explicit `holding` boolean and an immutable
build ID from a same-origin endpoint.

```tsx
import { createUpdateMonitor, UpdateNotice, useUpdateMonitor } from '@omnitron-dev/prism/components/alert';

const updates = createUpdateMonitor<void>({
  intervalMs: 30_000,
  async read(signal) {
    const res = await fetch('/service-status', { signal, cache: 'no-store' });
    if (!res.ok || res.redirected) return null;
    const value = await res.json();
    if (value?.holding === true) return { kind: 'holding', data: undefined };
    const current = document.querySelector<HTMLMetaElement>('meta[name="build"]')?.content;
    if (value?.holding !== false || !current || typeof value.build !== 'string' || !value.build) return null;
    return { kind: value.build === current ? 'current' : 'available', data: undefined };
  },
});

export function UpdateStatus() {
  const { kind } = useUpdateMonitor(updates);
  if (kind === 'current') return null;
  if (kind === 'holding' || kind === 'unconfirmed') {
    return (
      <UpdateNotice kind={kind} title={kind === 'holding' ? 'Update in progress' : 'Checking service status'}
        action={<button onClick={() => void updates.refresh()}>Check again</button>}>
        Keep this tab open. Check pending operations when service returns.
      </UpdateNotice>
    );
  }
  return (
    <UpdateNotice kind={kind} action={<button onClick={() => window.location.reload()}>Reload</button>}>
      {kind === 'available' ? 'A new version is available.' : 'A resource failed to load.'} Save your edits first.
    </UpdateNotice>
  );
}
```

Use `scheduled` with an optional `checkAt` in local epoch milliseconds for
announcements. The deadline triggers a read. Only an affirmative response or
an explicit `updates.hold(data)` from an authenticated maintenance refusal
opens the blocking dialog. Pass operator messages as plain text and keep the
form mounted behind it. A transport error alone cannot establish or clear a
hold. The observer suspends while hidden or offline and verifies status on
return. It never reloads the page or replays an application request. The
application owns the reload action and the wording for each localised state.

## Navigation and focus

For a native anchor marked `aria-current="page"`, call
`preventCurrentPageNavigation(event)` from
`@omnitron-dev/prism/components/doc-layout` in the anchor's own click
handler. It returns true when it cancelled a repeat selection of the
current document. The optional `{ trailingSlash: 'ignore' }` treats one
final slash as an alias. Explicit query and fragment links, downloads,
non-self targets, modified clicks and section links remain native.
The helper never writes history, moves focus or scrolls the document.

`DocSidebar` applies this rule to current links in both compact and full
layouts, treating a single final slash as an alias. Pass
`onCurrentPageClick` to dismiss a mobile panel after a repeat selection.
An explicit `onItemClick` owns routing and takes precedence. Ordinary
Prism buttons and links keep their native behavior.

The `Menu` component accepts `aria-label` or `aria-labelledby` for the menu list. A temporary `Drawer` can receive a `returnFocusRef` to its trigger and a `fallbackFocusRef` to a visible alternative if a layout change hides or removes that trigger. Focus returns after the exit transition without scrolling the page.

For server-rendered links, import `useDocSidebarScroll` from `@omnitron-dev/prism/components/doc-layout`. Call `useDocSidebarScroll(rootRef, { title, firstItem, activeId })` with a ref to the inner navigation, a stable first item ID and the active document ID. Mark the current link with `aria-current="page"` and place the navigation inside its scrolling region. Set `enabled: false` to suspend restoration.

## Rich text fields

`@omnitron-dev/prism/components/editor` uses `value` as the current HTML or stringified TipTap JSON document. A changed external value replaces the document, including clearing it. Echo the value returned by `onChange` to retain the current selection and undo history. External replacements do not emit `onChange`. Changing `editable` updates the live editor, so an inherited read-only field can become editable without remounting it.

## Research documents and authoring

`KnowledgeGraph` in `@omnitron-dev/prism/components/knowledge-graph` shares the selection between the map and its searchable index. Import `@omnitron-dev/prism/components/knowledge-graph/styles.css` once. The expanded dialog uses the visible graph title as its accessible name. Escape and the close button return keyboard focus to the expand button. Translate these controls with `labels.title`, `labels.expand` and `labels.collapse`.

For private messages, import `Markdown` from `@omnitron-dev/prism/components/content-renderer` and select `embeddedMedia="text"`. Prism renders image descriptions and keeps ordinary links available for the reader to open. Markdown and HTML message bodies follow the same sanitized rendering path. The default `inline` mode displays images for authored content. Import `@omnitron-dev/prism/components/content-renderer/styles.css` once for syntax highlighting.

`@omnitron-dev/prism/components/research` exports `ResearchDocument`, `parseResearchMarkdown` and validated widget definitions. Import `@omnitron-dev/prism/components/research/styles.css` once. The renderer supports GFM, heading anchors, admonitions, tabs, KaTeX and strict Mermaid diagrams.

Diagrams are centered at up to their natural width. On narrow screens they shrink to 75% of that width, then scroll horizontally within a keyboard-focusable container. Custom renderers can import `diagramMediaStyle(viewBox, fit)` from `@omnitron-dev/prism/components/doc-layout` for the same sizing. Pass `true` for a full overview that can shrink further. An invalid viewBox returns `undefined`. For inline diagrams measured with web fonts, include the value of `useDiagramFontRevision(fontFamily)` in the render effect dependencies to remeasure when a matching font loads.

Documents cannot import code or grant permissions. Host applications register widgets and validate their versioned props. Raw HTML and unsupported constructs remain inert with diagnostics. Mermaid output is sanitized and displayed as an isolated SVG image. Labels admit text formatting before measurement; measured XHTML wrappers retain a limited set of text-layout styles, without links, resources, events or arbitrary CSS. Quoted labels and Mermaid entity codes therefore render as text without injecting SVG into the host document. Source-size limits do not impose a browser execution-time limit.

`@omnitron-dev/prism/components/research-editor` accepts the original document through `initialSource`. Save the resulting snapshot's `getSource()` through the host's revision and authorization checks. An unchanged snapshot preserves the original source bytes. A projected or cleaned Markdown export is not a lossless replacement for that source.

In the research editor, press the arrow key toward an adjacent inline equation to edit it from that side. Escape commits the latest formula edit and returns the caret to the text following the equation. Opening and closing a formula without an edit preserves its original TeX spelling. Editable previews use the rendered symbols in their accessible names and expose the original TeX as their accessible descriptions.

## Documentation

[Public API](src/index.ts) · [Package exports and styles](package.json) · [Omni](../../README.md)

## License

[MIT](../../LICENSE).

### Reusing themes in a static build

Create a `createPrismSsrThemeScope()` component from `@omnitron-dev/prism/core` once per build and wrap each page's `PrismProvider` in it. The scope keeps up to eight compiled themes. The inputs must be immutable and override functions must depend only on their arguments. Keep object and callback references stable across pages. Emotion insertions, provider state and request data remain separate. Discard the component at the end of the build. Lumen handles this lifecycle with `cacheSsrThemes: true`.
