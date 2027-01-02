'use client';

/**
 * Tabs Component
 *
 * Tabbed interface with panel support.
 *
 * @module components/tabs
 */

import type { ReactNode, ReactElement, SyntheticEvent, ComponentProps, KeyboardEvent, FocusEvent } from 'react';
import { useState, useCallback, Children, isValidElement, useMemo, useId, useRef, useLayoutEffect } from 'react';
import MuiTabs from '@mui/material/Tabs';
import MuiTab from '@mui/material/Tab';
import NativeSelect from '@mui/material/NativeSelect';
import { useTheme, type Breakpoint } from '@mui/material/styles';
import Box from '@mui/material/Box';
import IconButton from '@mui/material/IconButton';
import { CloseIcon } from '../../icons/controls.js';

/**
 * Tab item definition.
 */
export interface TabItem {
  /** Unique value for the tab */
  value: string;
  /** Tab label */
  label: string;
  /** Optional icon (must be a React element, not arbitrary ReactNode) */
  icon?: ReactElement;
  /** Tab content */
  content?: ReactNode;
  /** ID of an external panel controlled by this tab when content is omitted. */
  panelId?: string;
  /** Override Tabs.panelTabIndex for this panel. */
  panelTabIndex?: 0 | -1;
  /** Disabled state */
  disabled?: boolean;
  /** Show an individual close control. Requires Tabs.onClose. */
  closable?: boolean;
  /** Disable closing without disabling selection (e.g. during a save). */
  closeDisabled?: boolean;
  /** Localized accessible name for the close control. */
  closeLabel?: string;
}

/**
 * Props for Tabs component.
 */
// `action` clashes with MUI's imperative `action: Ref<TabsActions>` —
// we're not exposing the imperative ref API (it's almost never used
// in app code) and reclaim the name for the actions slot instead.
export interface TabsProps extends Omit<ComponentProps<typeof MuiTabs>, 'onChange' | 'value' | 'action'> {
  /** Tab items configuration */
  tabs?: TabItem[];
  /** Controlled value */
  value?: string;
  /** Default value (uncontrolled) */
  defaultValue?: string;
  /** Change handler */
  onChange?: (value: string) => void;
  /** Request closure. The caller owns confirmation, removal and controlled selection. */
  onClose?: (value: string) => void;
  /** Tab panel children (alternative to tabs prop) */
  children?: ReactNode;
  /** Keep the contents of hidden panels mounted. The panel elements always exist for aria-controls. */
  keepMounted?: boolean;
  /**
   * Show a native select when the space left for navigation (excluding action)
   * is narrower than this theme breakpoint or pixel width. Pass aria-label or
   * aria-labelledby for the picker. Closable tabs retain their close controls.
   */
  compactBelow?: Breakpoint | number;
  /** Active panel tab stop. Defaults to 0. Use -1 when the first content is already focusable. */
  panelTabIndex?: 0 | -1;
  /**
   * Optional actions area rendered to the right of the tab strip
   * (e.g. a primary "Create" button). Mirrors the action slot on
   * `Breadcrumbs`. When set, the tab strip's bottom border moves
   * onto the surrounding flex row so the divider runs full-width
   * past the action area without breaking.
   */
  action?: ReactNode;
}

// Observe only the flex slot. Measuring the labels themselves can oscillate
// between modes, and window width misses sidebars and adjacent actions.
function useCompactNavigation(below: TabsProps['compactBelow']) {
  const theme = useTheme();
  const threshold = typeof below === 'string' ? theme.breakpoints.values[below] : below;
  const slot = useRef<HTMLDivElement>(null);
  const transferFocus = useRef(false);
  const [narrow, setNarrow] = useState(false);
  const compact = Boolean(threshold && narrow);

  useLayoutEffect(() => {
    const node = slot.current;
    if (!node || !threshold) return undefined;
    const measure = (width: number) => {
      if (width <= 0) return; // hidden panel or non-layout environment
      transferFocus.current = node.contains(node.ownerDocument.activeElement);
      setNarrow(width < threshold);
    };
    measure(node.getBoundingClientRect().width);
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) measure(entry.contentRect.width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [threshold]);

  useLayoutEffect(() => {
    const node = slot.current;
    if (transferFocus.current && node && node.ownerDocument.activeElement === node.ownerDocument.body) {
      const target = node.querySelector<HTMLElement>('select, [role="tab"][aria-selected="true"]') ??
        node.querySelector<HTMLElement>('[role="tab"]:not(:disabled):not([aria-disabled="true"])');
      target?.focus({ preventScroll: true });
    }
    transferFocus.current = false;
  }, [compact]);

  return { compact, slot };
}

/**
 * Tabs - Tabbed interface component.
 *
 * @example
 * ```tsx
 * // Using tabs prop
 * <Tabs
 *   tabs={[
 *     { value: 'tab1', label: 'General', content: <GeneralSettings /> },
 *     { value: 'tab2', label: 'Security', content: <SecuritySettings /> },
 *     { value: 'tab3', label: 'Notifications', content: <NotificationSettings /> },
 *   ]}
 *   defaultValue="tab1"
 * />
 *
 * // Using children
 * <Tabs defaultValue="overview">
 *   <TabPanel value="overview" label="Overview">
 *     Overview content
 *   </TabPanel>
 *   <TabPanel value="details" label="Details">
 *     Details content
 *   </TabPanel>
 * </Tabs>
 * ```
 */
export function Tabs({
  tabs,
  value: controlledValue,
  defaultValue,
  onChange,
  onClose,
  children,
  keepMounted = false,
  compactBelow,
  panelTabIndex = 0,
  action,
  sx,
  ...muiProps
}: TabsProps): ReactNode {
  // Extract tab items from children if using TabPanel pattern
  const tabItems = useMemo(() => {
    if (tabs) return tabs;

    const items: TabItem[] = [];
    Children.forEach(children, (child) => {
      if (isValidElement(child) && child.type === TabPanel) {
        const props = child.props as TabPanelProps;
        items.push({
          value: props.value,
          label: props.label ?? props.value,
          icon: props.icon,
          content: props.children,
          panelTabIndex: props.tabIndex,
          disabled: props.disabled,
          closable: props.closable,
          closeDisabled: props.closeDisabled,
          closeLabel: props.closeLabel,
        });
      }
    });
    return items;
  }, [tabs, children]);

  const first = tabItems.find((item) => !item.disabled);
  const firstEnabled = first?.value;
  const [internalValue, setInternalValue] = useState(defaultValue ?? firstEnabled);
  const requested = controlledValue ?? internalValue;
  const active = tabItems.find((item) => item.value === requested && !item.disabled) ??
    (controlledValue === undefined ? first : undefined);
  const value = active?.value;
  const id = useId();
  // ARIA references are whitespace-separated. Preserve identity across reordering
  // even when values include spaces or repeat in a different Tabs instance.
  const tabId = (key: string) => `${id}-tab-${encodeURIComponent(key)}`;
  const panelId = (tab: TabItem) => tab.content === undefined
    ? tab.panelId || undefined
    : `${id}-panel-${encodeURIComponent(tab.value)}`;
  const tabRefs = useRef(new Map<string, HTMLElement>());
  const closing = useRef<{ value: string; next?: string; restoreFocus: boolean } | null>(null);

  const handleChange = useCallback(
    (_event: SyntheticEvent, newValue: string) => {
      if (controlledValue === undefined) setInternalValue(newValue);
      onChange?.(newValue);
    },
    [controlledValue, onChange]
  );

  const requestClose = (tab: TabItem) => {
    if (!onClose || !tab.closable || tab.disabled || tab.closeDisabled) return;
    const index = tabItems.indexOf(tab);
    const next =
      tabItems.slice(index + 1).find((item) => !item.disabled) ??
      tabItems
        .slice(0, index)
        .reverse()
        .find((item) => !item.disabled);
    const node = tabRefs.current.get(tab.value);
    const focused = node?.ownerDocument.activeElement;
    closing.current = {
      value: tab.value,
      next: next?.value,
      restoreFocus: !!node && (focused === node.ownerDocument.body || node.contains(focused ?? null)),
    };
    onClose(tab.value);
  };

  // A confirmation may defer or cancel closure. Move focus only after removal.
  useLayoutEffect(() => {
    const pending = closing.current;
    if (pending && !tabItems.some((tab) => tab.value === pending.value)) {
      closing.current = null;
      const next = tabItems.find((tab) => tab.value === pending.next && !tab.disabled)?.value ?? firstEnabled;
      const target = next === undefined ? undefined : tabRefs.current.get(next);
      if (pending.restoreFocus && target && target.ownerDocument.activeElement === target.ownerDocument.body) target.focus();
      if (controlledValue === undefined && internalValue === pending.value) {
        setInternalValue(next);
        if (next !== undefined) onChange?.(next);
        return;
      }
    }
    if (controlledValue === undefined && value !== undefined && value !== internalValue) setInternalValue(value);
  }, [tabItems, firstEnabled, controlledValue, internalValue, value, onChange]);

  // Flex wrapper exists only to host the optional action node to
  // the right of the tab strip — no bottom divider; MuiTabs keeps
  // its own active-tab indicator track and that's the only line
  // we want under the strip.
  const hasAction = action !== undefined && action !== null && action !== false;
  const { compact, slot } = useCompactNavigation(
    onClose && tabItems.some((tab) => tab.closable) ? undefined : compactBelow
  );

  // A native single-select otherwise silently shows the first option. A tab
  // value can be any string, including the empty string.
  let placeholder = id;
  if (compact && !active) {
    while (tabItems.some(tab => tab.value === placeholder)) placeholder += '-';
  }
  const navigation = compact ? (
    <NativeSelect
      fullWidth
      disabled={firstEnabled === undefined}
      value={value ?? placeholder}
      // The native picker remains the only control. Its closed text cannot
      // wrap, so let the selected label size the touch target.
      startAdornment={active && (
        <Box component="span" aria-hidden="true" sx={{
          minWidth: 0, overflowWrap: 'anywhere', whiteSpace: 'normal', py: 1, paddingInlineEnd: '32px',
        }}>{active.label}</Box>
      )}
      inputProps={{
        'aria-label': muiProps['aria-label'] ?? active?.label ?? 'Select tab',
        'aria-labelledby': muiProps['aria-labelledby'],
        'aria-controls': active && panelId(active),
        title: active?.label,
      }}
      onChange={(event) => {
        const selected = event.target.value;
        if (selected !== value && tabItems.some((tab) => !tab.disabled && tab.value === selected)) {
          handleChange(event, selected);
        }
      }}
      sx={{
        minWidth: 0, minHeight: 44,
        '& select': active
          ? { position: 'absolute', inset: 0, width: '100%', height: '100%', boxSizing: 'border-box', opacity: 0 }
          : { minWidth: 0 },
        '&:focus-within': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 },
      }}
    >
      {!active && <option disabled value={placeholder}>Select tab</option>}
      {tabItems.map((tab) => (
        <option key={tab.value} value={tab.value} disabled={tab.disabled}>
          {tab.label}
        </option>
      ))}
    </NativeSelect>
  ) : (
    <MuiTabs
      value={value ?? false}
      onChange={handleChange}
      {...muiProps}
      sx={[{ flex: 1, minWidth: 0 }, ...(Array.isArray(sx) ? sx : [sx])]}
    >
      {tabItems.map((tab) => {
        const closable = Boolean(tab.closable && onClose);
        return (
          <MuiTab
            key={tab.value}
            ref={(element: HTMLElement | null) => {
              if (element) tabRefs.current.set(tab.value, element);
              else tabRefs.current.delete(tab.value);
            }}
            component={closable ? 'div' : 'button'}
            id={tabId(tab.value)}
            aria-controls={panelId(tab)}
            aria-label={tab.label}
            aria-keyshortcuts={closable && !tab.closeDisabled ? 'Delete' : undefined}
            value={tab.value}
            label={
              closable ? (
                <Box
                  component="span"
                  sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, minWidth: 0, maxWidth: '100%' }}
                >
                  <Box component="span" sx={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {tab.label}
                  </Box>
                  <IconButton
                    component="button"
                    type="button"
                    size="small"
                    tabIndex={-1}
                    aria-label={tab.closeLabel ?? `Close ${tab.label}`}
                    title={tab.closeLabel ?? `Close ${tab.label}`}
                    disabled={tab.disabled || tab.closeDisabled}
                    sx={{ p: 0.25, flexShrink: 0, color: 'text.secondary' }}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                    }}
                    onClick={(event) => {
                      event.stopPropagation();
                      requestClose(tab);
                    }}
                    onKeyDown={(event) => event.stopPropagation()}
                  >
                    <CloseIcon sx={{ fontSize: 16 }} />
                  </IconButton>
                </Box>
              ) : (
                tab.label
              )
            }
            icon={tab.icon}
            iconPosition="start"
            disabled={tab.disabled}
            onBlurCapture={(event: FocusEvent<HTMLElement>) => {
              // A deferred close may outlive both the confirmation and the
              // user's next focus. Losing focus to removal itself is expected.
              const pending = closing.current;
              if (pending?.value === tab.value && tabRefs.current.has(tab.value) && !event.currentTarget.contains(event.relatedTarget)) {
                pending.restoreFocus = false;
              }
            }}
            onKeyDown={(event: KeyboardEvent<HTMLElement>) => {
              if (event.key === 'Delete' && closable && !tab.closeDisabled) {
                event.preventDefault();
                event.stopPropagation();
                requestClose(tab);
              }
            }}
          />
        );
      })}
    </MuiTabs>
  );

  return (
    <Box sx={{ width: '100%', minWidth: 0, flexShrink: 0 }}>
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 2,
          minWidth: 0,
        }}
      >
        {compactBelow === undefined ? navigation : (
          <Box ref={slot} sx={{ flex: 1, minWidth: 0 }}>
            {navigation}
          </Box>
        )}
        {hasAction && (
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              gap: 1,
              flexShrink: 0,
            }}
          >
            {action}
          </Box>
        )}
      </Box>
      {tabItems.map((tab) => {
        const isActive = tab.value === value;
        // Strip-only usage (`tabs` entries without `content`):
        // the page renders its own content below the tabs and
        // just needs the navigation strip. Skipping the panel
        // box keeps the layout flush.
        if (tab.content === undefined) return null;

        return (
          <Box
            key={tab.value}
            role={compact ? 'region' : 'tabpanel'}
            hidden={!isActive}
            id={panelId(tab)}
            aria-label={compact ? tab.label : undefined}
            aria-labelledby={compact ? undefined : tabId(tab.value)}
            tabIndex={isActive ? (tab.panelTabIndex ?? panelTabIndex) : -1}
            sx={{
              pt: 2,
              '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 },
            }}
          >
            {isActive || keepMounted ? tab.content : null}
          </Box>
        );
      })}
    </Box>
  );
}

/**
 * Props for TabPanel component.
 */
export interface TabPanelProps {
  /** Unique value (must match Tabs value) */
  value: string;
  /** Tab label */
  label?: string;
  /** Optional icon (must be a React element, not arbitrary ReactNode) */
  icon?: ReactElement;
  /** Panel content */
  children?: ReactNode;
  /** Override Tabs.panelTabIndex for this panel. */
  tabIndex?: 0 | -1;
  /** Disabled state */
  disabled?: boolean;
  closable?: boolean;
  closeDisabled?: boolean;
  closeLabel?: string;
}

/**
 * TabPanel - Individual tab panel for use with Tabs children pattern.
 *
 * @example
 * ```tsx
 * <Tabs defaultValue="tab1">
 *   <TabPanel value="tab1" label="First">
 *     First panel content
 *   </TabPanel>
 *   <TabPanel value="tab2" label="Second">
 *     Second panel content
 *   </TabPanel>
 * </Tabs>
 * ```
 */
export function TabPanel({ children }: TabPanelProps): ReactNode {
  // This component is only used for configuration extraction
  // The actual rendering happens in the Tabs component
  return <>{children}</>;
}

/**
 * Hook for managing tab state externally.
 */
export interface UseTabsOptions {
  /** Initial tab value */
  defaultValue?: string;
  /** Callback when tab changes */
  onChange?: (value: string) => void;
}

export interface UseTabsReturn {
  /** Current tab value */
  value: string;
  /** Set the active tab */
  setValue: (value: string) => void;
  /** Props to spread on Tabs component */
  tabsProps: {
    value: string;
    onChange: (value: string) => void;
  };
}

/**
 * useTabs - Hook for external tab state management.
 *
 * Uses proper memoization to prevent unnecessary re-renders.
 *
 * @example
 * ```tsx
 * const { tabsProps, value, setValue } = useTabs({ defaultValue: 'tab1' });
 *
 * return (
 *   <>
 *     <button onClick={() => setValue('tab2')}>Go to Tab 2</button>
 *     <Tabs {...tabsProps} tabs={tabs} />
 *   </>
 * );
 * ```
 */
export function useTabs({ defaultValue = '', onChange }: UseTabsOptions = {}): UseTabsReturn {
  const [value, setValueInternal] = useState(defaultValue);

  const setValue = useCallback(
    (newValue: string) => {
      setValueInternal(newValue);
      onChange?.(newValue);
    },
    [onChange]
  );

  // Memoize the return value to prevent unnecessary re-renders
  return useMemo(
    () => ({
      value,
      setValue,
      tabsProps: {
        value,
        onChange: setValue,
      },
    }),
    [value, setValue]
  );
}
