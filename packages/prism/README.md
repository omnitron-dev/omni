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

For a fixed set of Material UI languages, import the locales by name. Pass the selected object to `PrismProvider` through `muiLocale` or use `createPrismThemeWithLocale` for a standalone theme.

```tsx
import { enUS, ruRU } from '@mui/material/locale';
import { PrismProvider } from '@omnitron-dev/prism/core';
import { createPrismThemeWithLocale } from '@omnitron-dev/prism/theme';

const locales = { en: enUS, ru: ruRU };
export const themeFor = (lang: keyof typeof locales) => createPrismThemeWithLocale(locales[lang], { mode: 'light' });

export function Page({ lang }: { lang: keyof typeof locales }) {
  return <PrismProvider muiLocale={locales[lang]}><main /></PrismProvider>;
}
```

Both provider entries default to `enUS`. Date pickers use their own `dateAdapterLocale` and `dateLocaleText`. Calling `createPrismTheme({ locale: 'deDE' })` anywhere in the same bundle retains the full Material UI locale registry for runtime lookup.

For file fields inside a React Hook Form provider, import `FieldUploadBox`, `FieldUpload` or `FieldUploadAvatar` from `@omnitron-dev/prism/components/field/upload`. This entry omits the date and time pickers in the full `Field` collection.

Use `ImageAction` for a single keyboard and touch target over an avatar or banner.
It owns the preview and centered camera. Your application chooses the action
and supplies a localized button name. Keep removal in a separate sibling button.

```tsx
import { ImageAction } from '@omnitron-dev/prism/components/image';

<ImageAction variant="avatar" src={photo} dimEmpty alt={displayName} fallback={initials} label="Change photo"
  onClick={() => fileInput.current?.click()} sx={{ width: 80 }} />
<ImageAction variant="banner" src={cover} label="Edit cover"
  onClick={openMenu} open={menuOpen} aria-haspopup="menu" aria-controls={menuOpen ? 'cover-menu' : undefined} />
<button type="button" onClick={removeCover}>Remove cover</button>
```

The camera rests at 0.55 opacity over a loaded image, including on touch screens.
An empty field defaults to full opacity. Add `dimEmpty` for the same 0.55 resting
opacity with no source. A failed image, an open menu, hover, keyboard focus,
press and high-contrast modes always use full opacity. Pass `alt` for the image
and `label` for the action. Keep `fallback` non-interactive.

For a drop target such as `FieldUploadBox` beneath the action, pass
`dragging={fileDragActive}` from the surrounding drag handler. Clear it
on drop, leave and cancellation. The frame passes pointer events through
only during that drag. The button ref stays available for focus restoration.

Keep native fragment navigation immediate and respect reduced-motion preferences when adding animation. Breadcrumb links use the secondary text color. The current page uses the primary text color. Both follow the provider’s palette in static markup and after a theme change.

For an embedded reader, pass a stable callback such as a React state setter to
`DocLayout mainRef`. Use the resulting main element as `ScrollSpyProvider root`
with the article's heading IDs. Set a bounded height and `overflowY: 'auto'` on
the main element through the layout's `sx` prop. Scrolling in the article
updates its outline even inside a dialog. Keyboard input in a sibling toolbar
leaves a selected end-of-article anchor in place.

For a left-to-right application without a direction switch, import `PrismProvider`, `PrismThemeScript`, `createPrismSsrThemeScope` and `usePrismContext` from `@omnitron-dev/prism/core/ltr` on both server and client. Keep the initial document direction LTR. This entry uses the same LTR Emotion cache, palettes, baseline and localization without importing the RTL transformer. Saved RTL, a direction default and `setDirection` cannot switch this provider to RTL. Reading a saved RTL preference leaves it intact. For bidirectional interfaces keep using the full provider. Importing the full provider elsewhere can bring the RTL dependency back into the bundle.

For a server-rendered site, use `PrismProvider modeStorageKey="site-theme"` and `PrismThemeScript` from `@omnitron-dev/prism/core` with the same key. Both use `defaultMode="system"` unless specified. Lumen places the resolved script in the document head automatically. With another renderer, put it ahead of blocking styles and visible content. If it runs outside the provider, specify the selector in `attribute`. MUI owns persistence and operating-system changes. Both palettes are emitted before React loads, with a CSS system fallback when JavaScript or storage is unavailable. A controlled `mode` and `onModeChange` keep ownership in the parent and cannot be combined with `modeStorageKey`. Without either, the provider uses Prism's settings store.

`defaultSettings` supplies initial application preferences for the settings-store mode. Saved values take precedence, including an explicit light theme. With the built-in synchronous storage, MUI receives missing defaults before the browser paints the mounted application. A remount preserves the current selection. Controlled and MUI-persisted modes keep their own mode authority.

Use the optional `appearance` prop to preview a preset, primary color, contrast or font size while editing. Omitted fields follow the saved settings, and a `null` primary color selects the preset color. Supply `mode` for a mode preview. Removing the preview restores the saved appearance. To apply a confirmed selection, the owner can call `useSettingsStore.getState().updateSettings(selection)` once.

Use `theme.vars` and `theme.applyStyles()` for mode-dependent component CSS. Application `themeOverrides` callbacks compile both palettes; their typography and component definitions should not change with the callback's mode. SSR and the initial client tree share the same provider configuration.

Native persisted selection requires CSS variables. An application that explicitly disables them can still use controlled or settings-store modes; its system mode resolves in JavaScript and cannot promise a system-matched first paint on the server.

The CSS baseline styles Shiki's dual-theme tokens for static and interactive code. `syntaxHighlightStyles(theme)` from the theme entry provides the same rules for a standalone code component. Keep the shared styles; sites do not need separate light/dark syntax selectors.

Public component subpaths provide lazy-loading boundaries. Import the documented CSS entry for components that need it. Unused editor, map and chart modules can be removed from production bundles. UI entries declare a React client boundary; `@omnitron-dev/prism/http` is also available to server code.

## Shared application controls

Inside a dialog, keep the options of `FieldAutocomplete` within the modal
accessibility tree. Import the field from `@omnitron-dev/prism/components`.
Pass `disablePortal` to render the list next to the field. If scrollable
content clips the list, use `slotProps={{ popper: { container: () => paperRef.current } }}`
with a ref to the dialog paper instead. These props belong to the field.
`textFieldProps` configures only the input.

Enable TeX in a private message with the same renderer and limits as
`ResearchDocument`. Include the research stylesheet once in your application.

```tsx
import { Markdown } from '@omnitron-dev/prism/components/content-renderer';
import '@omnitron-dev/prism/components/research/styles.css';

<Markdown compact embeddedMedia="text" math>{'Площадь $πr^2$'}</Markdown>
```

`MarkdownView` from `@omnitron-dev/prism/components/markdown-view` accepts
the same option without syntax highlighting. Use `$…$` or `\(…\)` inline,
`$$…$$` or `\[…\]` for display, or fenced `math`, `latex` and `tex` blocks.
Keep a literal dollar escaped as `\$`. Ordinary code stays code. Incomplete
expressions and invalid TeX remain readable. Copying a rendered expression
puts its TeX on the clipboard once. KaTeX loads on demand.

For long names or identifiers, opt into wrapping on individual chips. The
label can break inside an unspaced word, and the chip grows to fit its text
while keeping the icon and delete control at their normal size.

```tsx
import { Chip, multilineChipSx } from '@omnitron-dev/prism/ui';

<Chip size="small" label={name} onDelete={remove} sx={multilineChipSx} />
```

Keep the surrounding flex or grid item shrinkable with `minWidth: 0`.
Leave off the helper for single-line chips with an ellipsis.

In `DashboardLayout`, set `collapsible: true` on a navigation section with
a `subheader` to fold inactive groups. The sidebar and mobile drawer share
the expanded groups. A current section, a single link, and all icons in
the compact rail stay visible. A router can supply `current: 'page'` for
an exact destination, `'location'` for its parent or `false` to reject
a match. Omit `current` to keep the built-in path matching.

For short decisions on phones, import `ConfirmDialog` or `mobileDialogSheetSx`
from `@omnitron-dev/prism/components/confirm-dialog`. Set `mobileSheet` on a
`ConfirmDialog` or `DeleteDialog`. For a custom form, apply the same style
to the root of a Material UI dialog.

```tsx
<ConfirmDialog mobileSheet open={open} title="Discard changes?" onClose={cancel} onConfirm={discard} />

<Dialog open={open} onClose={cancel} scroll="paper" sx={mobileDialogSheetSx}>
  <DialogTitle>Edit question</DialogTitle>
  <DialogContent>{fields}</DialogContent>
  <DialogActions>{actions}</DialogActions>
</Dialog>
```

Replace mobile sizing and positioning in `slotProps.paper.sx` with the
root `sx={mobileDialogSheetSx}`. Keep other paper props, transitions and
focus handling. With existing root styles, use `sx={[mobileDialogSheetSx, styles]}`.
Below `sm` the sheet fits its contents up to 90% of the dynamic viewport,
accounts for safe areas and the keyboard inset, and scrolls the content
between the heading and actions. Desktop, `fullScreen` and `scroll="body"`
keep their existing layout.

Use `ReviewDialog` from `@omnitron-dev/prism/components/confirm-dialog`
when a decision depends on a long report or a document history. Put the
report in `children` and the final buttons in `actions`. The heading and
buttons stay in view while the report scrolls. For a form inside the
report, associate the submit button with the form's `id` through its
`form` attribute. Omit `onClose` while dismissal is unsafe and disable
any close button in the same state. Keep long identifiers in the body.

`NotificationCenter` from `@omnitron-dev/prism/components/alert` presents
a bell, unread count, filterable list and navigation. The host supplies
authorized items and handles read receipts separately from domain actions.
For a document workspace, [use the Netron adapter](src/components/research-editor/WORKFLOW.md#one-inbox-for-many-documents).

For client-only data that must disappear when the page is hidden, import `useNetronSensitiveQuery` and `type SensitiveQueryOptions` from `@omnitron-dev/prism/netron`. Pass the query's `signal` to the RPC and use `isSessionActive` to check current access. Rotate the provider's `cacheScope` or call `resetQueryScope()` when access changes.

Set `clearOnWindowBlur: true` for views that require focus. To isolate a new visit from an unfinished read, give its observers the same fresh `visitKey` at opening. Keep that ID stable throughout the visit. Readers sharing a cache, resource, policy and visit share one fresh read on return, even with `staleTime: Infinity`. See the [sensitive read lifecycle](../netron-react/README.md#reads-that-must-disappear-when-the-page-is-hidden).

Use `ThemePickerIcon` from `@omnitron-dev/prism/icons` on a button that opens
the appearance menu. Give the button an accessible action label. The
`themePicker` slot defaults to a palette and stays stable across modes.
Use `ThemeModeIcon` for the `light`, `dark` and `system` options in the menu.
Their slots remain `themeLight`, `themeDark` and `themeSystem`.

`PrismIconProvider` resolves overrides as components render, including on
the server. To validate a page's requested names and select the matching
overrides, use `selectPrismIcons(profile, names)` from the same entry point.
An unknown slot or an invalid component throws. Missing overrides inherit
parent or default artwork. Keep application navigation icons outside the
Prism slot list. Import only the artwork needed by a page to limit its
bundle size.

`LoadingScreen` accepts a branded progress indicator through `slots.progress`. Its existing layout and motion behavior allow applications to share the loading component while supplying their own identity. Use `EmptyContent` for an empty result with a title, description and optional action.

`Tabs` accepts a `tabs` array or `TabPanel` children. An uncontrolled strip starts on the first enabled tab or the supplied `defaultValue`. If its selected tab disappears or becomes disabled, the strip selects an available panel. Pass `value` and `onChange` when the surrounding application owns selection.

Use `<Tabs compactBelow="sm" aria-label="Settings" keepMounted>` to show a native select when the space left for the strip after `action` falls below the theme breakpoint. A number such as `compactBelow={480}` sets the threshold in pixels. Resizing preserves the panel, its focus and the current selection without calling `onChange`. In compact mode the active panel is a named region. Strips with close buttons keep their tabs at every width.

Import `Tabs` from `@omnitron-dev/prism/components/tabs`. With controlled selection, a missing or disabled value leaves every panel inactive until the caller selects an enabled value. For external panels, give each item a stable `panelId` matching its panel's DOM id, omit `content` and let the page set `hidden` on inactive panels. Name each region with a persistent heading or `aria-label` so it remains accessible when the tab strip changes to a picker.

The active panel is a keyboard tab stop by default, so readers can reach static text with Tab. For panels that start with a link or control, set `panelTabIndex={-1}` on `Tabs` to move directly to that control. Override this per panel with `TabItem.panelTabIndex` or `<TabPanel tabIndex={0}>`. Each tab with content keeps its `aria-controls` target while hidden. Set `keepMounted` to preserve the contents and their state across switches. Omit `content` for a navigation strip with externally rendered content.

The map entry includes its matching MapLibre worker. Consumers can use `@omnitron-dev/prism/components/map` without configuring a separate worker asset. An explicit `workerUrl` selects a consumer-managed worker when deployment policy requires one.

The documentation catalog pairs rendered examples with their checked-in TypeScript modules. Examples use the public package entries and cover forms, navigation, tables, charts, maps, editors and research documents.

`CursorPagination` in `@omnitron-dev/prism/components/table` provides controlled first, previous and next actions for opaque server cursors. The application supplies available actions, pending state, localized labels and observed item counts. Keyboard focus survives a pending request and the final page. Applications can use the same control for page replacement or appending results.

### Showing a position in a collection

For a read-only position such as “3 of 19”, compose `Box` and `Typography`.
Use `Stepper` for workflows with completion states and `Pagination` for
page changes.

```tsx
import { Box, Typography } from '@omnitron-dev/prism/ui';

function PositionStrip({ count, current }: { count: number; current?: number }) {
  if (!Number.isSafeInteger(count) || count < 1) return null;
  const active = current !== undefined && Number.isInteger(current) && current >= 1 && current <= count;
  return (
    <Box sx={{ minWidth: 0, textAlign: 'center' }}>
      <Typography variant="body2">{active ? `${current} of ${count}` : `Total ${count}`}</Typography>
      {count <= 24 && (
        <Box aria-hidden="true" sx={{ display: 'grid', placeItems: 'center', height: 8,
          gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}>
          {Array.from({ length: count }, (_, i) => (
            <Box key={i} component="span" sx={{ width: current === i + 1 ? 8 : 4,
              maxWidth: '80%', aspectRatio: '1', borderRadius: '50%', bgcolor: 'currentColor' }} />
          ))}
        </Box>
      )}
    </Box>
  );
}
```

`<PositionStrip count={19} current={3} />` marks the third item.
An omitted or out-of-range value shows the total
with no highlight. Assistive technology reads the text. The decorative
row marks only the current item by size, keeps earlier and later
items equal, and adds no tab stops. The example limits the row to 24
marks so they remain distinct at 320 CSS pixels. Longer collections use
the text alone. An empty collection renders nothing. The repository example
`packages/prism/examples/position-strip.tsx` adds localized labels and
system colors in forced colors mode.

### Comparing values on a shared scale

Use `ComparisonScale` to align values from different rows against the
same numeric range.

```tsx
import { ComparisonScale } from '@omnitron-dev/prism/components/table';

<ComparisonScale
  caption="Response time"
  min={0}
  max={24}
  unit="ms"
  missingLabel="No data"
  rows={[
    { id: 'local', label: 'Local', value: 0, shape: 'circle' },
    { id: 'remote', label: 'Remote', value: 18, shape: 'diamond' },
    { id: 'pending', label: 'Pending', value: null, shape: 'triangle' },
  ]}
/>
```

The table exposes row headings and values as text. Choose `circle`,
`square`, `diamond` or `triangle` for each marker. Zero has a marker at
the start of this scale. A `null` value shows `missingLabel` (default “—”)
without a marker. Use `formatValue` to localize numbers, including the
endpoints in the caption. Supply the common unit separately, once. Use unique
string IDs, a finite positive span and finite values within the inclusive
range. Invalid ranges, duplicate IDs, unsupported shapes and out-of-range
values throw `RangeError`.

## Choosing a narrow import

The root and component barrels expose a broad UI graph. For a route that only
reads content or formats values, import the module that owns the operation.
An ESM loader can visit re-exports before a production bundler removes unused code.

| Task | Import from `@omnitron-dev/prism/` plus | Named export |
|---|---|---|
| Monitor browser updates | `update-monitor` | `createUpdateMonitor` |
| Format wire amounts without a UI dependency | `utils/format-crypto` | `formatCoinAmount`, `getCoinWireDecimals` |
| Render a structured document | `components/tiptap-renderer` | `TipTapRenderer` |
| Display Markdown and HTML without syntax highlighting | `components/markdown-view` | `MarkdownView` |
| Change an avatar or cover | `components/image` | `ImageAction`, `ImageActionProps` |
| Display a badge without table controls | `components/admin-filters/status-chip` | `StatusChip` |
| Display a table without the filter toolbar | `components/admin-filters/admin-data-table` | `AdminDataTable` |

For mixed formats and highlighted code use `ContentRenderer` and its
`components/content-renderer/styles.css`. `MarkdownView` and `Markdown` both
sanitize before running additional rehype plugins. With their default components,
set `embeddedMedia="text"` on either Markdown component to replace images with
descriptions. Load the editor on demand in editing views.

After building Prism, run `pnpm run test:dist` in this package. It verifies
the published entry files and checks static JavaScript imports and byte
budgets before any application tree shaking. It excludes dependencies that
ship separately, compression and lazy imports.

## Adopting shared controls

Pin a published package that includes the required exports and update the
application lockfile. Verify the installed JavaScript, declarations and CSS
without aliases to Prism source. Use the same entry on the server and client.
For example, the [image action](#quick-start) renders its button and fallback
on the server. Its click handler belongs in a client component.

| Replace in the application | Prism API | Keep in the application |
|---|---|---|
| Camera overlay, image error state and keyboard target | `ImageAction` from `components/image` | Localized names, upload, validation, cropping and a separate remove action |
| Separate desktop tabs and mobile picker | `Tabs compactBelow` from `components/tabs` | Route selection and visibility of external panels linked by `panelId` |
| Mobile paper dimensions and positioning | `ConfirmDialog mobileSheet` or `mobileDialogSheetSx` from `components/confirm-dialog` | Form, submission policy and focus return. Use `ReviewDialog` for long reports |
| Measuring long chip labels | `multilineChipSx` from `ui` | Shrinkable parent and single-line labels in fixed-height rows |
| Custom focus handling for a list inside a modal | `FieldAutocomplete` from `components` with `disablePortal` or a dialog popper container | React Hook Form values, validation and loading options |
| Inline TeX parsing and copy interception | `MarkdownView math` from `components/markdown-view` | Accumulated source text, private media policy, custom link handling and `components/research/styles.css` |
| A separate diagram viewer for supported blocks | `ResearchDiagram` from `components/research` | Completed block boundaries, labels and an accessible source fallback. Use `embeddedMedia="text"` for private content |
| Bundler filters for a fixed language set | `PrismProvider muiLocale` from `core` or `core/ltr` | Named locale imports, application translations and date-picker settings |

Before deleting each local implementation, check the same production route
on a narrow screen and desktop. Compare initial and first-use JavaScript and
CSS sizes, including lazy resources. Check server markup, keyboard navigation,
touch, focus during resizing and the failure case for each replaced control.

### Reading a page with AdminDataTable

Import `AdminDataTable` from `@omnitron-dev/prism/components/admin-filters/admin-data-table`.
The caller owns the result and its scope. The table keeps no previous page.

| Read state | Props | What the reader sees |
|---|---|---|
| First read or a different query | `loading` | Skeleton rows and a loading message. The previous rows, errors, selection, actions and page count are hidden. |
| Same authorized page updating | `refreshing` with the last confirmed `data` and `total` | Visible result and refresh message. Row actions, selection, sorting and paging are unavailable until the read settles. |
| Confirmed zero | `data={[]}`, `total={0}` | `emptyMessage` with no range. |
| Empty page with a positive total | `data={[]}`, `total={count}` | A page-specific message. An empty page with `page > 0` offers a previous-page action. |
| Read failed | `loadError` with a localized reason | An empty table announces the failure without a range. Supplied rows stay visible with a partial-result warning. |

Both pending modes set `aria-busy` on the table and announce a status outside it.
Use `loadingLabel`, `refreshingLabel`, `loadErrorLabels`, and
`paginationLabels.emptyPage` and `paginationLabels.previousPage` for translations.
`loading` takes precedence when both flags are set.
If a refresh has no usable rows, only the pending state is shown until it
settles. A previous error or an unconfirmed zero cannot describe the new read.
Row controls rendered through React portals also ignore pointer, keyboard
activation and form submission while the result is busy. Escape and Tab remain
available for dismissal and navigation.

Only opt into `refreshing` for the same user, permissions, workspace, filters,
sort and page. On any change clear the previous result, selection, open actions
and error, start with `loading`, and discard late responses from older requests.
The application controls access and the lifecycle of custom menus outside the table.

## Application updates

Create the monitor in your browser bootstrap with `@omnitron-dev/prism/update-monitor`.
This entry has no React or MUI dependency. Call `start()` only in the browser.
Import the hook and notice from `@omnitron-dev/prism/components/alert` in the view.
The hook starts the monitor and releases its subscription on unmount. Both entries
expose the same factory, so transport and view can share one monitor.

Use one monitor per application, above the router. The reader interprets your
server's status contract and returns `null` when it cannot establish a state.
The following example expects an explicit `holding` boolean and an immutable
build ID from a same-origin endpoint.

```tsx
import { createUpdateMonitor } from '@omnitron-dev/prism/update-monitor';
import { UpdateNotice, useUpdateMonitor } from '@omnitron-dev/prism/components/alert';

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

The `Menu` component accepts `aria-label` or `aria-labelledby` for the menu list.

Give a temporary `Drawer` a visible `title` and translate its close button with
`closeLabel`. For an icon-only header, provide `PaperProps={{ 'aria-label': panelName }}`.
An explicit accessible name takes precedence over the title. When a decision removes
the opening row, pass the table's `viewportRef` as a fallback so the keyboard user
can continue from the updated results.

For a temporary `Drawer`, set `returnFocusRef` to the trigger and `fallbackFocusRef` to a single ref or an ordered list such as `[searchRef, resultsRef]`. Use `tabIndex={-1}` on a results heading if it needs to receive focus programmatically. After exit, `useOverlayFocusReturn` tries the visible trigger, previous focus and alternatives in order. It checks the current viewport, scroll containers and overlap before restoring focus without scrolling. If no visible target is usable, it preserves the original opener or previous focus when available. Focus that has moved to another control stays there. The drawer skips its slide animation when the user prefers reduced motion.

For server-rendered links, import `useDocSidebarScroll` from `@omnitron-dev/prism/components/doc-layout`. Call `useDocSidebarScroll(rootRef, { title, firstItem, activeId })` with a ref to the inner navigation, a stable first item ID and the active document ID. Mark the current link with `aria-current="page"` and place the navigation inside its scrolling region. Set `enabled: false` to suspend restoration.

### Keyboard focus on compact controls

Spread `iconFocusRingProps()` onto an
`AccordionSummary` or `ButtonBase`. Mark one visible square inside it with
`data-prism-focus-icon`. The control keeps its own accessible name, hit
area and keyboard behavior. The icon needs no `tabIndex`.

```tsx
import { iconFocusRingProps } from '@omnitron-dev/prism/theme';
import { Accordion, AccordionDetails, AccordionSummary, Box, SvgIcon } from '@omnitron-dev/prism/ui';

<Accordion>
  <AccordionSummary
    {...iconFocusRingProps()}
    id="topics-heading"
    aria-controls="topics-body"
    expandIcon={
      <Box component="span" data-prism-focus-icon aria-hidden="true"
        sx={{ display: 'grid', placeItems: 'center', width: 24, height: 24 }}>
        <SvgIcon><path d="m6 9 6 6 6-6z" /></SvgIcon>
      </Box>
    }
  >
    Topics
  </AccordionSummary>
  <AccordionDetails>Choose one or more topics.</AccordionDetails>
</Accordion>
```

The round outline is 2 px wide with a 2 px offset. Reserve at least
4 px around the icon inside the control. Keyboard focus uses
`:focus-visible` or `.Mui-focusVisible` and the system `Highlight` color in
forced colors. Keep the returned capture handlers when composing `sx`
or adding event handlers. They handle a tap on an already focused button
without blurring it. With no matching icon or no browser support for
`:has()`, the ordinary control outline remains available. If a breakpoint
hides the icon, remove its marker or omit the props. A hidden node still
matches `:has()`.

The repository example `packages/prism/examples/compact-controls.tsx` pairs
the accordion with six actions in English and Russian. Supply Manrope
in the host application to reproduce the typography. The grid uses
`repeat(6, minmax(0, 1fr))`. Each `noWrap` caption uses a line height of
1.5 and 1 px of inline padding for glyphs with descenders and overhangs.
Check the first and last buttons at 320, 360 and 390 CSS pixels with Tab,
then tap the same button and resume keyboard interaction.

### Country names and flags

`CountrySelect` accepts lowercase ISO codes and localized names from the
application. Pass `null` to clear the selection. Omitting `getFlagSrc`
shows a globe. The optional worldwide row uses its own value and label.

```tsx
import { useState } from 'react';
import { CountrySelect, FlagIcon } from '@omnitron-dev/prism';

const countries = [{ iso2: 'fi', en: 'Finland', ru: 'Финляндия' }];

function Region({ locale }: { locale: 'en' | 'ru' }) {
  const [code, setCode] = useState<string | null>('fi');
  return (
    <CountrySelect
      label={locale === 'ru' ? 'Страна' : 'Country'}
      value={code}
      onChange={setCode}
      options={countries}
      getOptionLabel={country => country[locale]}
      getFlagSrc={iso => `/flags/${iso}.svg`}
      worldwideValue="world"
      worldwideLabel={locale === 'ru' ? 'Весь мир' : 'Worldwide'}
    />
  );
}

// A standalone image keeps its name even when the file fails to load.
<FlagIcon code="fi" src="/flags/fi.svg" alt="Finland" />
```

In the picker, the field value and the visible option text supply the
country name. The list also displays the ISO code. Each flag and globe
has an `aria-hidden="true"` wrapper and each image has `alt=""`. Arrow keys
move the highlight, Enter selects it and Escape keeps the previous value.

For a standalone `FlagIcon`, set `alt` to a localized name. Omitting it
uses the uppercase code. An explicit `alt=""` keeps the icon decorative
even when a code is present. If the URL is missing or fails, a named
flag renders a `span` with `role="img"` and `aria-label`. Its SVG stays
hidden from assistive technology and out of the tab order. Changing the
URL starts a fresh image request.

### Displaying reactions without the picker

Import the renderer from its own entry and mount the picker on demand.
The original `components/emoji-picker` entry still exports both components
and loads its search data when the module is evaluated.

```tsx
import { lazy } from 'react';
import { Emoji } from '@omnitron-dev/prism/components/emoji';

const EmojiPicker = lazy(() =>
  import('@omnitron-dev/prism/components/emoji-picker').then(({ EmojiPicker }) => ({ default: EmojiPicker }))
);

<Emoji native="👍🏽" set="native" alt="Like" />
```

Render `EmojiPicker` inside a `Suspense` boundary only while the panel is
open. Native rendering uses the system font. The default Twitter mode
requests an SVG from jsDelivr and falls back to the native glyph on error.

## Map startup

Import `Map` from `@omnitron-dev/prism/components/map` and load
`@omnitron-dev/prism/components/map/styles.css` in the view. A mounted,
configured map loads the default MapLibre engine and registers PMTiles
before reading its style. When supplying your own `mapLib`, register
the protocols you use on that engine before mounting the map.

`MapMarker` is interactive by default. For a decorative label that overlaps
a selectable point, set `interactive={false}` on the marker itself. This lets
clicks and taps reach the point below it. It also removes the marker and
its children from keyboard navigation and the accessibility tree. Keep the
place name available on the interactive point or in a list. Switching to a
decorative label closes any open popup and disables the marker's `onClick`.

```tsx
import { MapMarker } from '@omnitron-dev/prism/components/map';

// Inside a configured Map
<MapMarker longitude={13.405} latitude={52.52} interactive={false}>
  <span>Berlin</span>
</MapMarker>
```

For custom labels, use `placeMapLabels` with measured rectangles in the same
CSS pixel coordinates as the map pointer. Include the text halo and any
required gap in each rectangle. List higher-priority features first and give
each one its preferred anchor followed by alternatives. The first visible
candidate for each ID takes priority. Rectangles may touch. Hits include the left and
top edges and exclude the right and bottom edges.

```ts
import { placeMapLabels } from '@omnitron-dev/prism/components/map';

const layout = placeMapLabels(
  [{ id: 'station', placements: [
    { anchor: 'left', bounds: { left: 300, top: 12, right: 376, bottom: 32 } },
    { anchor: 'right', bounds: { left: 216, top: 12, right: 292, bottom: 32 } },
  ] }],
  { left: 0, top: 0, right: 390, bottom: 480 },
  [{ left: 340, top: 0, right: 390, bottom: 90 }],
);
// The first rectangle overlaps a control. Only the second one is selectable.
const selected = layout.hitTest(250, 20)?.id;
```

With a mounted MapLibre map or Prism `MapRef`, `placeMapLabelsOnMap` measures
the canvas and the map's controls, including custom elements marked with
`data-prism-map-control` inside the map container. Supply projected bounds
in the CSS pixels returned by `map.project()`. Set each candidate's `opacity`
to its resolved text opacity for the frame. Zero or invalid opacity excludes
the label from placement and selection.

```ts
import { placeMapLabelsOnMap } from '@omnitron-dev/prism/components/map';

const frame = placeMapLabelsOnMap(candidates, map, {
  edgePadding: 8,
  controlPadding: 4,
  exclusions: [floatingPanelBounds],
});
const visible = labelFeatures.filter((feature) => frame.getPlacement(feature.id));
const selected = frame.hitTest(event.point.x, event.point.y)?.id;
```

Draw only `frame.placements` at their chosen anchors. Use the same frame for
hit testing. Recompute after a camera, size, controls, opacity or font change.
The helper leaves the base map style intact. If you draw your own symbol layer,
send only the filtered features to it. MapLibre can still return transparent
symbols from an unfiltered layer.

The optional browser regression runs on a WebGL-capable Chromium with no
network access. In this package run
`PRISM_MAP_BROWSER=1 pnpm exec vitest run src/components/map/map-labels-browser.test.ts`.
Set `PRISM_CHROMIUM_PATH` to use a local Chrome executable.

`MapPlaceSearch` accepts an optional string or numeric `searchKey`. Change it
when switching search providers, languages or access scopes. This cancels
pending work and discards previous suggestions while keeping the draft.
Forward `signal` to the search adapter. Late replies are ignored even if
the user returns to the same provider and text.

Use `inputValue` and `onInputChange(value, reason)` together to control the
draft. The reasons are `input`, `clear` and `selectOption`. Keep the chosen
place in your application via `onSelect`. Supply `onClearSelection(place)`
to remove an explicit selection on Clear or Escape with the list closed.
Editing the draft or changing the context does not call that callback.

## Date range controls

`DateRangeInput` and `FilterToolbar` load the MUI date controls when the
dialog first opens. Press Enter or Space on the field to open it. Escape
and Cancel remain available during loading. Apply becomes available when
the fields are ready and the range is valid. Provide `loading`, `loadError`
and `retry` in the picker translations to localize the loading and error
states. Retry requests the same module again. If a deployment removed
that module, the application may need to offer a page reload.

## Chart intervals and gaps

Import `Chart` and `type ChartSeries` from
`@omnitron-dev/prism/components/chart`. Use axis series for ranges and
missing observations. The top-level array for pie and donut charts
remains numeric.

```tsx
const intervals: ChartSeries = [{
  data: [{ x: 'Morning', y: [540, 585] }, { x: 'Evening', y: null }],
}];
const samples: ChartSeries = [{ data: [3, null, 5] }];
```

Pass `intervals` to a `rangeBar` or `rangeArea` chart. A line chart using
`samples` leaves a gap at the second observation and preserves actual zeros.

## Rich text fields

For forms that need code blocks without a syntax highlighter, import
`Editor` and `EditorProps` from `@omnitron-dev/prism/components/editor/plain`.
Use the same toolbar presets. This entry renders editable code blocks
without a language picker or bundled highlighting grammars. Continue using
the full entry for interactive language selection. For display only, use
`TipTapRenderer` or `MarkdownView` and avoid mounting an editor.

`@omnitron-dev/prism/components/editor` uses `value` as the current HTML or stringified TipTap JSON document. A changed external value replaces the document, including clearing it. Echo the value returned by `onChange` to retain the current selection and undo history. External replacements do not emit `onChange`. Changing `editable` updates the live editor, so an inherited read-only field can become editable without remounting it.

## Research documents and authoring

`KnowledgeGraph` in `@omnitron-dev/prism/components/knowledge-graph` shares the selection between the map and its searchable index. Import `@omnitron-dev/prism/components/knowledge-graph/styles.css` once. The expanded dialog uses the visible graph title as its accessible name. Escape and the close button return keyboard focus to the expand button. Translate these controls with `labels.title`, `labels.expand` and `labels.collapse`.

A graph fits its first measured projection, including edge labels. Use
`defaultViewport` to start at a saved position or control `viewport` and echo
`onViewportChange` for every accepted change. Drag to pan, use the wheel or
pinch to zoom, or focus the map and use arrows, +, − and 0 (fit). The zoom
buttons and keys use the same limits as gestures (`minZoom` 0.1, `maxZoom` 2).
Supply finite canvas offsets and a positive zoom. Each offset is in CSS
pixels from the canvas origin, added after scaling the layout coordinates.

For semantic zoom, let the host choose a projection and keep stable IDs
across levels. This example gives keyboard and gesture users the same
threshold for entering a more detailed graph.

```tsx
import { useState } from 'react';
import {
  KnowledgeGraph,
  type KnowledgeGraphData,
  type KnowledgeSelection,
  type KnowledgeViewport,
} from '@omnitron-dev/prism/components/knowledge-graph';

function MapLevels({ overview, detail }: { overview: KnowledgeGraphData; detail: KnowledgeGraphData }) {
  const [viewport, setViewport] = useState<KnowledgeViewport>({ x: 16, y: 16, zoom: 1 });
  const [selection, setSelection] = useState<KnowledgeSelection | null>(null);
  return (
    <KnowledgeGraph
      data={viewport.zoom >= 1.2 ? detail : overview}
      viewport={viewport}
      onViewportChange={setViewport}
      selection={selection}
      onSelect={(next) => setSelection(next ?? null)}
    />
  );
}
```

Store the viewport and typed selection with each history entry. An object
present in both layouts keeps its top-left point at the same canvas pixel
when selected. A layout change during a gesture can therefore emit a second
transform with adjusted offsets and the same zoom. Pass `viewportAnchor` to
pin another `{ type, id }`, or `null` to turn off this correction. A different
viewport restored by the host takes precedence. Missing anchors never
redirect to another object. An absent controlled selection stays hidden
until its ID returns, while an uncontrolled selection clears on removal.
Changing the visible neighbourhood, index mode or dialog keeps the view.
Use the fit button to reframe it explicitly.

For nested maps, spread `useKnowledgeNavigation` onto `KnowledgeGraph`.
Supply a provider that authorizes each request, respects `signal` and uses
`visibleBudget` to choose a neighbourhood. An entity or relation with a
`subgraph` destination offers **Open subgraph**. **Load neighbourhood**
requests a new projection around the selected object in the same graph.
Each visit records its graph ID, request focus, current selection and
viewport. Back and Forward fetch fresh data. Selecting, panning and zooming
within a loaded view stay local.

The map draws at most `visibleBudget` nodes and twice as many edges.
Each input or output counts separately, including repeated references to the
same entity. A relation that exceeds either limit is omitted as a whole.
Select it in the index to read every port in order. The input and output
lists each show up to 50 entries per page, or fewer when the node budget
is smaller.

```tsx
import {
  KnowledgeGraph,
  useKnowledgeNavigation,
  type KnowledgeGraphData,
  type KnowledgeNeighborhoodRequest,
} from '@omnitron-dev/prism/components/knowledge-graph';

const overview: KnowledgeGraphData = {
  entities: [{
    id: 'claim', kind: 'claim', label: 'Convergence',
    subgraph: { graphId: 'proof', focus: { type: 'relation', id: 'step' } },
  }],
  relations: [],
};

function ProofMap({ read }: { read: (request: KnowledgeNeighborhoodRequest) => Promise<KnowledgeGraphData> }) {
  const view = useKnowledgeNavigation({
    initial: { graphId: 'overview', focus: { type: 'entity', id: 'claim' } },
    visibleBudget: 80,
    loadNeighborhood: async (request) => request.graphId === 'overview' ? overview : read(request),
  });
  return <KnowledgeGraph {...view} />;
}
```

For a partially loaded joint relation, declare each missing endpoint once
in `entities`, for example
`{ id: 'p', kind: 'premise', label: 'Premise P', unresolved: true }`.
Use only IDs and labels the reader may see. Keep every ordered occurrence
in `inputs` and `outputs`. A reference with no corresponding entity remains
invalid. Unresolved entities count toward the budget. The details list keeps
all ports available even if the whole relation cannot fit on the map.
Activate an unresolved port to request that entity's neighbourhood.

Use the `open({ graphId, focus, viewport })`, `back()`, `forward()` and
`reload()` methods on `view.navigation` for external controls. The hook
aborts superseded loads and ignores late replies. Change `revision` when
the data or permissions change to hide the old view and fetch a fresh one.
Remount the hook owner with a new React key when switching sessions or
collections to clear history. The `initial` option seeds only the first visit.

For private messages, import `Markdown` from `@omnitron-dev/prism/components/content-renderer` and select `embeddedMedia="text"`. Prism renders image descriptions and keeps ordinary links available for the reader to open. Markdown and HTML message bodies follow the same sanitized rendering path. The default `inline` mode displays images for authored content. Import `@omnitron-dev/prism/components/content-renderer/styles.css` once for syntax highlighting.

`@omnitron-dev/prism/components/research` exports `ResearchDocument`, `parseResearchMarkdown` and validated widget definitions. Import `@omnitron-dev/prism/components/research/styles.css` once. The renderer supports GFM, heading anchors, admonitions, tabs, KaTeX and strict Mermaid diagrams.

For a single completed Mermaid block, pass its source without the fences
to the same isolated diagram renderer. Keep displaying plain text while a
message is arriving. Pintora and other unsupported engines display the
original source.

```tsx
import { ResearchDiagram, defaultResearchLabels } from '@omnitron-dev/prism/components/research';
import '@omnitron-dev/prism/components/research/styles.css';

<ResearchDiagram source={completeBlock} engine="mermaid" labels={defaultResearchLabels} embeddedMedia="text" />
```

For chat, `embeddedMedia="text"` admits simple `graph` and `flowchart`
diagrams such as `flowchart LR; A[Input] --> B[Output]`. Use alphanumeric
node IDs starting with a letter, plain bracketed labels and directed arrows.
Other syntax, including images, stays as code before the renderer loads.
The app must supply its own JavaScript chunks. This option does not make
the rest of an application offline.

Use `sourceProfile="docusaurus"` for explicit heading IDs, namespaced links
within a document and legacy callouts with a plain title after the directive
name. A closed callout such as the following renders its title as text.

```md
:::tip Check the units
Use **seconds** throughout the calculation.
:::
```

The profile recognizes `note`, `tip`, `info`, `warning`, `caution` and `danger`.
Titles may also be bracketed (`:::tip[Check the units]`), quoted after a space
(`:::tip "Check the units"`) or supplied as `:::tip{title="Check the units"}`.
For nested callouts, use more colons on the outer pair than on the inner pair.
An unmatched opening line stays visible. The depth limit applies before
flattening incomplete containers. Fences in code, formulas and raw HTML
remain literal. A callout may immediately follow a complete HTML comment or
a simple paired `div`. Separate complex HTML blocks with a blank line.
Only the body contributes selectable text inside a titled callout.
The default research profile retains its original directive grammar.

To map one rendered text node to Markdown, supply a trusted projector and a revision key unique to the document and edition. This example uses the optional Lumen AST adapter.

```tsx
import { useRef } from 'react';
import { projectTextRange } from '@omnitron-dev/lumen-ast';
import { ResearchDocument, type ResearchDocumentHandle, type ResearchSourceRange } from '@omnitron-dev/prism/components/research';

export function Reader({ source, revision }: { source: string; revision: string }) {
  const reader = useRef<ResearchDocumentHandle>(null);
  const saved = useRef<ResearchSourceRange | undefined>(undefined);
  function remember() {
    const selection = window.getSelection();
    saved.current = selection?.rangeCount === 1 ? reader.current?.toSourceRange(selection.getRangeAt(0)) : undefined;
  }
  return <>
    <ResearchDocument source={source} ref={reader} selection={{ revision, label: 'Article', projectTextRange }} />
    <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={remember}>
      Save selection
    </button>
    <button type="button" onClick={() => { if (saved.current) reader.current?.focusSourceRange(saved.current); }}>
      Return to selection
    </button>
  </>;
}
```

Ranges use absolute half-open UTF-16 offsets in the original source, including frontmatter. `toDomRange(saved)` creates a DOM range without moving focus. `focusSourceRange(saved)` restores the selection and keyboard focus to the named reader. The default reader has no selection wrappers. Opting in adds spans for mounted text leaves and keeps their bindings in memory. Both conversion methods return `undefined` on refusal, and the focus method returns `false`. Cross-leaf selections, formulas, stale revisions and text the projector cannot match are unavailable. Update the revision key with every source change.

Diagrams are centered at up to their natural width. On narrow screens they shrink to 75% of that width, then scroll horizontally within a keyboard-focusable container. Custom renderers can import `diagramMediaStyle(viewBox, fit)` from `@omnitron-dev/prism/components/doc-layout` for the same sizing. Pass `true` for a full overview that can shrink further. An invalid viewBox returns `undefined`. For inline diagrams measured with web fonts, include the value of `useDiagramFontRevision(fontFamily)` in the render effect dependencies to remeasure when a matching font loads.

Documents cannot import code or grant permissions. Host applications register widgets and validate their versioned props. Raw HTML and unsupported constructs remain inert with diagnostics. Mermaid output is sanitized and displayed as an isolated SVG image. Labels admit text formatting before measurement; measured XHTML wrappers retain a limited set of text-layout styles, without links, resources, events or arbitrary CSS. Quoted labels and Mermaid entity codes therefore render as text without injecting SVG into the host document. Source-size limits do not impose a browser execution-time limit.

`@omnitron-dev/prism/components/research-editor` accepts the original document through `initialSource`. Save the resulting snapshot's `getSource()` through the host's revision and authorization checks. An unchanged snapshot preserves the original source bytes. A projected or cleaned Markdown export is not a lossless replacement for that source.

In the research editor, press the arrow key toward an adjacent inline equation to edit it from that side. Escape commits the latest formula edit and returns the caret to the text following the equation. Opening and closing a formula without an edit preserves its original TeX spelling. Editable previews use the rendered symbols in their accessible names and expose the original TeX as their accessible descriptions.

### Reading and editing a long article

Give `createResearchArticleAsync` the Markdown the reader is authorized to see.
It indexes headings and page boundaries, then `ResearchArticle` mounts one page at
a time. Tables can span pages, with the original header repeated on each page.
The index retains the source string and uses absolute UTF-16 offsets throughout.

```tsx
import { createResearchArticleAsync, ResearchArticle } from '@omnitron-dev/prism/components/research';
import '@omnitron-dev/prism/components/research/styles.css';

export async function openArticle(source: string, signal: AbortSignal) {
  const article = await createResearchArticleAsync(source, {
    documentId: 'analysis', sourceProfile: 'docusaurus', signal,
  });
  return <ResearchArticle article={article} initialAnchor="#gaps" />;
}
```

Cancel obsolete requests and clear the index when the edition or audience
changes. The index accepts up to 8,388,608 UTF-16 units. Each parse still
has a 262,144-unit ceiling. An indivisible block over the limit fails explicitly.
See [article navigation and limits](src/components/research/ARTICLES.md) for
controlled pages, duplicate headings, link definitions and quote restoration.

For authors, `CollaborativeResearchEditor` automatically opens a bounded
TipTap window above the single-document limit. Choose a section from the
outline or move one page at a time. A section jump targets its source
position, including when two headings have the same title. Edits use the
original document's UTF-16 offsets. Use **Include next page** or **Include
previous page** to select across a break. Shift and the horizontal arrow
keys also extend a selection into the adjacent page. **Edit table** opens
the [table grid](src/components/research-editor/TABLES.md) for changing
headings, alignment, columns and rows. A continued table opens the grid
automatically. Use **Edit source** for cross-document link definitions.
See [visual editing windows](src/components/research-editor/WINDOWS.md)
for validation, navigation and delivery guarantees.

### Collaborative TipTap editing over Netron

`CollaborativeResearchEditor` opens in the visual editor. Authors can use
formatting, tables, equations, block controls, undo, Markdown source and
preview. A received edit maps through the current ProseMirror document without
remounting the editor. Remote transactions stay out of local undo history.
The durable version is the lossless Markdown source.

Use **Inline equation** or **Display equation** for [visual math input](src/components/research-editor/FORMULAS.md).
With an authorized draft store, unfinished equations can survive a page reload.
Select text and open **Comments** to [discuss a passage](src/components/research-editor/DISCUSSIONS.md).
Each discussion follows the selected occurrence across revisions, including
when identical passages appear on other pages.
Choose **Review** to [propose edits, accept or reject changes](src/components/research-editor/REVIEWS.md).
Use **@** in a discussion to select a coauthor. **Notifications** opens
your private inbox across documents. With editorial roles enabled, open
the status button to [submit, review or publish a revision](src/components/research-editor/WORKFLOW.md).
Use [Design review route](src/components/research-editor/WORKFLOW.md#design-a-review-route)
to save a sequence of stages, set a quorum for each group and choose when
an overdue stage should notify its owners. Assigned reviewers can
[delegate a pending review](src/components/research-editor/WORKFLOW.md#delegate-a-review)
when the host enables delegation.
Open **History** to view, compare or restore saved revisions. The
[revision and conflict guide](src/components/research-editor/HISTORY.md)
covers individual overlap decisions, partial reviews and recovery.

Enable Titan Lumen authoring and run `lumenAuthoringMigration`,
`lumenCollaborationMigration`, `lumenRevisionHistoryMigration`, `lumenDiscussionMigration`,
`lumenSuggestionMigration`, `lumenNotificationMigration`,
`lumenWorkflowMigration`, `lumenInboxMigration`, `lumenStageMigration`,
`lumenReminderMigration`, `lumenEscalationMigration`, `lumenRouteMigration`,
[`lumenReviewerLoadMigration`](../titan-lumen/REVIEWERS.md) and
[`lumenRebalanceMigration`](../titan-lumen/REBALANCING.md) in that
order through the application's normal migration
workflow. Follow [Titan Lumen authoring](../titan-lumen/README.md#authorization-and-editing)
to expose the service and configure revocation and delivery across hosts.
The workflow guide covers [conditional routes](src/components/research-editor/WORKFLOW.md#choose-between-two-paths),
[team selection](src/components/research-editor/WORKFLOW.md#assign-reviewers)
and [review analytics](src/components/research-editor/WORKFLOW.md#review-analytics)
for one document or the [entire workspace](src/components/research-editor/WORKFLOW.md#compare-all-documents).
Publishers can follow new decisions across documents through Netron,
filter by submission dates and approval route, and
[compare periods and open documents from a bar](src/components/research-editor/WORKFLOW.md#compare-periods-and-inspect-the-review-queue).
CSV and JSON include both time series while keeping document details private.

```tsx
import { WebSocketClient } from '@omnitron-dev/netron-browser/client/websocket';
import {
  CollaborativeResearchEditor, ResearchCollaboration, createNetronResearchTransport,
  openResearchDraft, type ResearchDraftScope,
} from '@omnitron-dev/prism/components/research-editor';
import '@omnitron-dev/prism/components/research/styles.css';
import '@omnitron-dev/prism/components/research-editor/styles.css';

export function workspace(url: string, authorize: (peer: WebSocketClient) => Promise<void>) {
  const socket = new WebSocketClient({ url, reconnect: true, enableServiceDiscovery: true });
  const transport = createNetronResearchTransport(socket, { authorize });

  return async function openPaper(scope: ResearchDraftScope, allowOffline: boolean) {
    const draftStore = allowOffline ? await openResearchDraft(scope) : undefined;
    const session = new ResearchCollaboration({ docId: scope.docId, transport, draftStore });
    return {
      editor: <CollaborativeResearchEditor session={session} />,
      onAccessRevoked: session.revoke,
      session, draftStore,
    };
  };
}
```

Create the transport once per authenticated socket in the host. Call
`openPaper` once per document tab, outside the render loop. Use the host's
authentication flow in `authorize` and reject on refusal. Netron reopens the
connection. The transport reauthorizes and renews subscriptions before
catching up from the durable cursor. The host owns closing the socket.
Keep `lumen:live-edit` and `lumen:live-inbox` available for Netron's shared
task listener. The service sends a wake-up without text or document paths.

- Idle views issue no recurring reads. A document notification triggers a
  cursor read. A discussion notification refreshes the open comment panel.
  Suggestions and inbox notifications refresh independently. Use
  `createNetronResearchTransport(socket, { workflow: false, inbox: false })`
  against a server at migration 006. Set `review: false` for a server at 004.
  Complete the server upgrade before enabling editorial roles. With
  [review templates](src/components/research-editor/WORKFLOW.md#assign-reviewers),
  the editor loads eligible reviewers on demand and shows each group's
  quorum, votes and deadline. The personal inbox keeps assignments,
  [scheduled reminders](../titan-lumen/INBOX.md#set-deadlines-and-deliver-a-reminder)
  and read status in sync across signed-in devices through Netron.
  A local edit schedules delivery within a 120 ms batching
  window while connected. Pass `autoSave={false}` for manual submission.
  A headless view can attach with `const detach = session.connect()`, call
  `session.synchronize()` to send edits, and call `detach()` when finished.
- Choose `initialMode="source"` or `initialMode="preview"` for a different
  opening view. Pass visual editor settings in `editor` and translations
  in `labels`. Use `articleLabels` for page controls and section search.
  Large documents support visual windows, full source and paged preview.
- Simultaneous insertions at the same position follow commit order. Disjoint
  edits rebase in source order. Overlaps require a human merge. A newer
  server revision requires another review. Stale block dialogs cannot
  overwrite a newly received document.
- Use IndexedDB only when the host permits an offline copy. It stores
  plaintext and pending operation IDs under the authenticated user, corpus,
  document and stable tab slot. Keep credentials out of the scope. Without
  a store, a reload loses unsent work. See [draft recovery](src/components/research-editor/DRAFTS.md)
  for slot ownership, quota failures, access changes and safe disposal.
- Wire access revocation, logout and principal changes to `session.revoke()`.
  This clears the draft and stops further sync immediately. A denied read or
  write also closes the session. Authorization is enforced on the server.
- Host editors can use `session.edit({ from, to, patch }, expectedSource)`
  with half-open UTF-16 ranges. Check its boolean return and the snapshot's
  `inputError`. The server advertises editing limits in UTF-8 bytes.
  Documents beyond the writing budget open read-only. Oversized edits are
  refused as a unit, even if the reader can display the entire article.
- Use the committed snapshot's `revisionId` for source selections when
  `pending === 0`. The optional `onCommit` callback receives an exact
  `mapQuote` for the adjacent revisions. Invalidate quotes if the committed
  chain breaks or the mapping returns `undefined`. Save only authorized
  content. A secure browser context is required for Web Crypto.

### Coauthor cursors and selections

The visual editor shares a caret while it has focus. Each active coauthor in
the current window has a color, a local number and a marker at the moving
end of the selection. The highlight preserves selection direction. Override
`editor.labels.authors` and `editor.labels.author` to localize the legend.
Labels identify a subscription in this view and are independent of account
names. Another tab of the same account is excluded.

The client uses the same WebSocket subscription when authors connect to
different Netron servers. On the server, enable `liveEdit.shareSelections`
and configure a common Titan Events bus or the Redis adapter for separate
processes. See [sharing selections in Titan Lumen](../titan-lumen/README.md#show-other-editors-selections).

The default Netron transport coalesces pointer movement over 50 ms and
keeps one request in flight. Losing focus, leaving visual mode or going
offline clears sharing. Unsaved edits stay private. After acknowledgement
the editor announces its current position on the confirmed revision.
Positions come from verified Markdown spans. Opaque syntax and transformed
text without an exact position are skipped. A remote decoration never
becomes part of the article, undo history or an offline draft.

For a custom editor use absolute UTF-16 offsets in the unmodified source.
The transport supplies the revision and hash. For a React view, subscribe
with `useSyncExternalStore(session.subscribePeerSelections, session.getPeerSelections)`.

```ts
const { source } = session.getSnapshot();
if (source !== undefined) session.updateSelection({ anchor, head }, source);
// On blur
session.updateSelection(null);
```

Route all participants editing one document to the same Netron service
instance. See [selection delivery and access](../titan-lumen/README.md#show-other-editors-selections)
for the server contract.

### Reviewing changes to a research document

Use `ResearchComparison` with the two source strings and the ordered edits
reported by your editor. Pass only the revisions a reader may view. Offsets
are half-open UTF-16 ranges in the original strings, including front matter
and line endings. Use a new React key for a new pair of revisions.

```tsx
import { ResearchComparison } from '@omnitron-dev/prism/components/research';

export function Review() {
  return (
    <ResearchComparison
      before="Assume x > 0."
      after="Assume x ≥ 1."
      changes={[{ fromA: 9, toA: 10, fromB: 9, toB: 10 }, { fromA: 11, toA: 12, fromB: 11, toB: 12 }]}
    />
  );
}
```

Previous and Next move between changes. Narrow panels stack the two
versions. Toggle Side by side to read insertions and deletions inline.
Large edits have separate paging controls. Source remains literal text,
including Markdown, TeX and HTML. Overlapping edits, incomplete coverage
and offsets inside CRLF or surrogate pairs produce an accessible alert.
The host supplies the change list, revision identity and access checks.

Set `initialChangeIndex` to open a particular edit on mount. For controlled
navigation, pass `changeIndex` and handle `onChangeIndexChange(index, change)`.
Indices start at zero. Integers outside the list select the nearest end,
and invalid indices select the first edit. Only a user request to move to
another change fires the callback. The parent can decline it without losing
the current page.

Use `renderChangeActions(change, index)` to place discussion or review controls
below the comparison. The callback receives the complete original change in
both layouts and on every page. No actions appear for an empty or invalid
comparison. Keep drafts in the parent, keyed by revision pair and edit, so
they survive switching changes.

To carry saved quotes to the next revision, use the original committed
operations from the editor. A visual diff can align a different occurrence
of repeated text. Preserve replacements even when the new text looks
identical. Build one mapper per consecutive pair of revisions.

```ts
import { createResearchQuoteMapper } from '@omnitron-dev/prism/components/research';

const map = createResearchQuoteMapper(
  { revision: 'paper:1', source: 'go go' },
  { revision: 'paper:2', source: 'go [go]' },
  [
    { fromA: 3, toA: 3, fromB: 3, toB: 4 },
    { fromA: 5, toA: 5, fromB: 6, toB: 7 },
  ],
);
const moved = map?.({ revision: 'paper:1', from: 3, to: 5 });
// { revision: 'paper:2', from: 4, to: 6 }
```

Invalid batches return `undefined`. The mapper accepts nonempty ranges from
the base revision. Insertions at the boundaries stay outside the quote.
Edits within it, deletions and stale ranges return `undefined` and require
review. Pass the result to `focusSourceRange` only in the new revision.
Discard the mapper when the document closes or access changes.

## Documentation

[Public API](src/index.ts) · [Package exports and styles](package.json) · [Omni](../../README.md)

## License

[MIT](../../LICENSE).

### Reusing themes in a static build

Create a `createPrismSsrThemeScope()` component from `@omnitron-dev/prism/core` once per build and wrap each page's `PrismProvider` in it. The scope keeps up to eight compiled themes. The inputs must be immutable and override functions must depend only on their arguments. Keep object and callback references stable across pages. Emotion insertions, provider state and request data remain separate. Discard the component at the end of the build. Lumen handles this lifecycle with `cacheSsrThemes: true`.
