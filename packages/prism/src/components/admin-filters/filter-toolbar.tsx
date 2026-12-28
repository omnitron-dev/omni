'use client';

import { FilterIcon } from '../../icons/controls.js';

/**
 * Filter Toolbar Component
 *
 * Declarative filter toolbar for admin sections. Renders filters based on
 * a configuration array, supporting search, select, multi-select, date ranges,
 * boolean toggles, and number ranges.
 *
 * @module components/admin-filters
 */

import type { ReactNode, ChangeEvent } from 'react';
import { useState, useCallback, useMemo, useRef, useEffect, useTransition } from 'react';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Chip from '@mui/material/Chip';
import MenuItem from '@mui/material/MenuItem';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Typography from '@mui/material/Typography';
import Badge from '@mui/material/Badge';
import { alpha } from '@mui/material/styles';
import type { SxProps, Theme } from '@mui/material/styles';

import { DateRangeInput, type DateRangeInputProps } from '../date-range-picker/date-range-input.js';
import { SearchInput } from '../search-input/search-input.js';

// =============================================================================
// TYPES
// =============================================================================

export type FilterType = 'search' | 'select' | 'multi-select' | 'date-range' | 'boolean' | 'number-range';

export interface FilterOption {
  value: string;
  label: string;
  color?: string;
}

export interface FilterConfig {
  /** Unique key used as the property name in FilterValues */
  key: string;
  /** Type of filter to render */
  type: FilterType;
  /** Display label */
  label: string;
  /** Placeholder for search or date range. Overrides the shared date range placeholder. */
  placeholder?: string;
  /** Options for select / multi-select filters */
  options?: FilterOption[];
  /** Width of the filter control */
  width?: number | string;
  /** Default value */
  defaultValue?: unknown;
}

export interface FilterValues {
  [key: string]: unknown;
  search?: string;
  dateFrom?: string;
  dateTo?: string;
}

export interface FilterToolbarProps {
  /** Filter configurations */
  filters: FilterConfig[];
  /** Current filter values */
  values: FilterValues;
  /** Called when any filter value changes */
  onChange: (values: FilterValues) => void;
  /** Called when the reset button is clicked */
  onReset?: () => void;
  /** Total count to display */
  total?: number;
  /** Debounce delay for search input in ms */
  searchDebounce?: number;
  /** Compact mode (single row) */
  compact?: boolean;
  /** Additional styles */
  sx?: SxProps<Theme>;
  /**
   * Localized label for the Reset button. Defaults to "Reset" so
   * existing call sites still work; pass `t('common.reset')` from
   * the host app to translate.
   */
  resetLabel?: string;
  /** Translated field text shared by all date ranges, including the clear button's accessible name. */
  dateRangeTranslations?: DateRangeInputProps['translations'];
  /** Translated labels and actions for the date range dialogs. */
  dateRangePickerTranslations?: DateRangeInputProps['pickerTranslations'];
  /**
   * Formatter for the "N results" counter below the toolbar.
   * Defaults to English pluralisation. Pass a function from the host
   * app's i18n to get plural-aware translation, e.g.
   *   (n) => t('common.resultsCount', { count: n })
   * Receives the already-formatted number string for direct use.
   */
  resultsLabel?: (count: number) => string;
}

// =============================================================================
// SEARCH ICON (inline SVG to avoid external dependency)
// =============================================================================

// =============================================================================
// HELPERS
// =============================================================================

function useDebounce(value: string, delay: number): string {
  const [debouncedValue, setDebouncedValue] = useState(value);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedValue(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);

  return debouncedValue;
}

function selections(value: unknown): string[] {
  // Select emits arrays. A restored URL or browser autofill can supply a string.
  const items: readonly unknown[] = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : [];
  return [...new Set(items.filter((item): item is string => typeof item === 'string' && item.length > 0))];
}

function isFilterActive(config: FilterConfig, values: FilterValues): boolean {
  if (config.type === 'date-range') return !!(values[`${config.key}From`] || values[`${config.key}To`]);
  if (config.type === 'number-range') {
    return ['Min', 'Max'].some((suffix) => {
      const end = values[`${config.key}${suffix}`];
      return end !== undefined && end !== null && end !== '';
    });
  }
  const value = values[config.key];
  if (config.type === 'multi-select') return selections(value).length > 0;
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value) && value.length === 0) return false;
  if (config.type === 'boolean' && value === false) return false;
  if (config.type === 'select' && value === '') return false;
  return true;
}

// =============================================================================
// COMPONENT
// =============================================================================

/**
 * FilterToolbar - Declarative filter toolbar for admin sections.
 *
 * Renders a row of filter controls based on a configuration array.
 * Supports search (debounced), select, multi-select, date-range,
 * boolean, and number-range filters.
 *
 * @example
 * ```tsx
 * const filters: FilterConfig[] = [
 *   { key: 'search', type: 'search', label: 'Search', placeholder: 'Search users...' },
 *   { key: 'status', type: 'select', label: 'Status', options: [
 *     { value: 'active', label: 'Active' },
 *     { value: 'blocked', label: 'Blocked' },
 *   ]},
 *   { key: 'verified', type: 'boolean', label: 'Verified' },
 * ];
 *
 * <FilterToolbar
 *   filters={filters}
 *   values={filterValues}
 *   onChange={setFilterValues}
 *   total={245}
 * />
 * ```
 */
export function FilterToolbar({
  filters,
  values,
  onChange,
  onReset,
  total,
  searchDebounce = 300,
  compact = false,
  sx,
  resetLabel = 'Reset',
  dateRangeTranslations,
  dateRangePickerTranslations,
  resultsLabel,
}: FilterToolbarProps): ReactNode {
  const [, startTransition] = useTransition();

  // Track local search text so the input feels responsive (debounce only propagates)
  const searchFilter = filters.find((f) => f.type === 'search');
  const [localSearch, setLocalSearch] = useState<string>((values[searchFilter?.key ?? 'search'] as string) ?? '');
  const debouncedSearch = useDebounce(localSearch, searchDebounce);
  const prevDebouncedRef = useRef(debouncedSearch);

  // Propagate debounced search to parent
  useEffect(() => {
    if (debouncedSearch !== prevDebouncedRef.current) {
      prevDebouncedRef.current = debouncedSearch;
      const key = searchFilter?.key ?? 'search';
      startTransition(() => {
        onChange({ ...values, [key]: debouncedSearch });
      });
    }
  }, [debouncedSearch, searchFilter?.key, onChange, values]);

  // Adopt an EXTERNAL change to the search value.
  //
  // The text box holds its own state so typing stays responsive, seeded from
  // `values` once at mount. Nothing re-seeded it, so a reset performed by the
  // parent — switching tabs, clearing filters programmatically, restoring a
  // saved view — left the box showing a term that was no longer filtering
  // anything. The operator reads a search that isn't applied.
  //
  // Only external changes are adopted: `prevDebouncedRef` holds the last
  // value this toolbar itself sent up, so a value echoed back from the parent
  // mid-typing does not overwrite what is being typed.
  const searchValue = (values[searchFilter?.key ?? 'search'] as string | undefined) ?? '';
  useEffect(() => {
    if (searchValue === prevDebouncedRef.current) return;
    prevDebouncedRef.current = searchValue;
    setLocalSearch(searchValue);
  }, [searchValue]);

  // Count active filters (excluding search)
  const activeCount = useMemo(
    () => filters.filter((f) => f.type !== 'search' && isFilterActive(f, values)).length,
    [filters, values]
  );

  const hasAnyActive = useMemo(
    () => filters.some((f) => isFilterActive(f, f.type === 'search' ? { [f.key]: localSearch } : values)),
    [filters, values, localSearch]
  );

  // Handlers
  const handleChange = useCallback(
    (key: string, value: unknown) => {
      startTransition(() => {
        onChange({ ...values, [key]: value });
      });
    },
    [onChange, values]
  );

  const handleReset = useCallback(() => {
    setLocalSearch('');
    if (onReset) {
      onReset();
    } else {
      const resetValues: FilterValues = {};
      for (const f of filters) {
        if (f.type === 'search') resetValues[f.key] = '';
        else if (f.type === 'multi-select') resetValues[f.key] = [];
        else if (f.type === 'boolean') resetValues[f.key] = false;
        else if (f.type === 'date-range') {
          resetValues[`${f.key}From`] = '';
          resetValues[`${f.key}To`] = '';
        } else if (f.type === 'number-range') {
          resetValues[`${f.key}Min`] = '';
          resetValues[`${f.key}Max`] = '';
        } else {
          resetValues[f.key] = '';
        }
      }
      onChange(resetValues);
    }
  }, [onReset, onChange, filters]);

  // Render individual filter
  const renderFilter = useCallback(
    (config: FilterConfig): ReactNode => {
      const { key, type, label, placeholder, options } = config;

      switch (type) {
        case 'search':
          return (
            <SearchInput
              key={key}
              value={localSearch}
              onChange={setLocalSearch}
              placeholder={placeholder ?? 'Search...'}
              aria-label={label}
              fullWidth
            />
          );

        case 'select':
          return (
            <TextField
              key={key}
              select
              size="small"
              value={(values[key] as string) ?? ''}
              onChange={(e: ChangeEvent<HTMLInputElement>) => handleChange(key, e.target.value)}
              // The visible "label" is rendered as the empty-value MenuItem so
              // the control reads as a placeholder — deliberate, and it leaves
              // the field with NO accessible name. A screen-reader user hears
              // "combo box" with no indication of what it filters. Name it
              // explicitly rather than adding a visual label the design does
              // not want.
              slotProps={{ select: { displayEmpty: true, 'aria-label': label } }}
              sx={{
                minWidth: 0,
                width: '100%',
                '& .MuiOutlinedInput-root': { borderRadius: 1 },
              }}
            >
              <MenuItem value="">
                <Typography
                  variant="body2"
                  sx={{
                    color: 'text.secondary',
                  }}
                >
                  {label}
                </Typography>
              </MenuItem>
              {options?.map((opt) => (
                <MenuItem key={opt.value} value={opt.value}>
                  {opt.label}
                </MenuItem>
              ))}
            </TextField>
          );

        case 'multi-select': {
          const selectedValues = selections(values[key]);
          return (
            <TextField
              key={key}
              select
              size="small"
              value={selectedValues}
              onChange={(e) => handleChange(key, selections(e.target.value))}
              slotProps={{
                select: {
                  multiple: true,
                  displayEmpty: true,
                  // Same reason as the single select above: the label lives in
                  // `renderValue` as placeholder text, leaving the control
                  // without an accessible name.
                  'aria-label': label,
                  renderValue: (selected: unknown) => {
                    const sel = selections(selected);
                    if (sel.length === 0) {
                      return (
                        <Typography
                          variant="body2"
                          sx={{
                            color: 'text.secondary',
                          }}
                        >
                          {label}
                        </Typography>
                      );
                    }
                    return (
                      <Stack direction="row" useFlexGap spacing={0.5} sx={{ flexWrap: 'wrap', minWidth: 0 }}>
                        {sel.map((val) => {
                          const opt = options?.find((o) => o.value === val);
                          return (
                            <Chip
                              key={val}
                              label={opt?.label ?? val}
                              size="small"
                              sx={{ height: 20, fontSize: '0.75rem', maxWidth: '100%' }}
                            />
                          );
                        })}
                      </Stack>
                    );
                  },
                },
              }}
              sx={{
                minWidth: 0,
                width: '100%',
                '& .MuiOutlinedInput-root': { borderRadius: 1 },
              }}
            >
              {options?.map((opt) => (
                <MenuItem key={opt.value} value={opt.value}>
                  {opt.label}
                </MenuItem>
              ))}
            </TextField>
          );
        }

        case 'date-range':
          return (
            <DateRangeInput
              key={key}
              label={label}
              translations={
                placeholder === undefined ? dateRangeTranslations : { ...dateRangeTranslations, placeholder }
              }
              pickerTranslations={dateRangePickerTranslations}
              startDate={(values[`${key}From`] as string) ?? ''}
              endDate={(values[`${key}To`] as string) ?? ''}
              onChange={(from, to) => {
                startTransition(() => onChange({ ...values, [`${key}From`]: from, [`${key}To`]: to }));
              }}
              width="100%"
              size="small"
            />
          );

        case 'boolean':
          return (
            <Chip
              key={key}
              label={label}
              variant={values[key] ? 'filled' : 'outlined'}
              color={values[key] ? 'primary' : 'default'}
              onClick={() => handleChange(key, !values[key])}
              size="small"
              sx={{
                borderRadius: 1,
                fontWeight: 500,
                height: 32,
                cursor: 'pointer',
                transition: (theme) =>
                  theme.transitions.create(['background-color', 'color', 'border-color'], {
                    duration: theme.transitions.duration.shorter,
                  }),
              }}
            />
          );

        case 'number-range':
          return (
            <Stack
              key={key}
              direction="row"
              spacing={1}
              sx={{
                alignItems: 'center',
              }}
            >
              <TextField
                type="number"
                size="small"
                label={`${label} min`}
                value={(values[`${key}Min`] as string) ?? ''}
                onChange={(e: ChangeEvent<HTMLInputElement>) => handleChange(`${key}Min`, e.target.value)}
                sx={{ flex: 1, minWidth: 0 }}
              />
              <Typography
                variant="body2"
                sx={{
                  color: 'text.disabled',
                  px: 0.5,
                }}
              >
                —
              </Typography>
              <TextField
                type="number"
                size="small"
                label={`${label} max`}
                value={(values[`${key}Max`] as string) ?? ''}
                onChange={(e: ChangeEvent<HTMLInputElement>) => handleChange(`${key}Max`, e.target.value)}
                sx={{ flex: 1, minWidth: 0 }}
              />
            </Stack>
          );

        default:
          return null;
      }
    },
    [localSearch, values, handleChange, onChange, dateRangeTranslations, dateRangePickerTranslations]
  );

  return (
    <Stack
      spacing={compact ? 0 : 1.5}
      sx={{
        p: 1.5,
        minWidth: 0,
        borderRadius: 1,
        border: (theme) => `1px solid ${theme.palette.divider}`,
        bgcolor: (theme) => alpha(theme.palette.background.default, 0.5),
        ...sx,
      }}
    >
      {/* Filter controls row */}
      <Stack
        direction="row"
        sx={{
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 1.5,
        }}
      >
        {filters.map((filter) => (
          <Box
            key={filter.key}
            sx={{
              flex: filter.type === 'search' ? '1 1 220px' : '0 1 auto',
              width: filter.width ?? (filter.type === 'number-range' ? 260 : filter.type === 'boolean' ? 'auto' : 180),
              minWidth: 0,
              maxWidth: '100%',
              '& > .MuiFormControl-root': { width: '100%', minWidth: 0 },
            }}
          >
            {renderFilter(filter)}
          </Box>
        ))}

        {/* Active filter count + reset */}
        <Stack
          direction="row"
          spacing={1}
          sx={{
            alignItems: 'center',
            ml: 'auto',
          }}
        >
          {activeCount > 0 && (
            <Badge badgeContent={activeCount} color="primary" sx={{ '& .MuiBadge-badge': { fontSize: '0.65rem' } }}>
              <Box sx={{ color: 'text.secondary', display: 'flex', alignItems: 'center' }}>
                <FilterIcon />
              </Box>
            </Badge>
          )}

          {hasAnyActive && (
            <Button
              size="small"
              onClick={handleReset}
              sx={{
                minWidth: 0,
                px: 1.5,
                fontSize: '0.75rem',
                fontWeight: 500,
                color: 'text.secondary',
                '&:hover': { color: 'text.primary' },
              }}
            >
              {resetLabel}
            </Button>
          )}
        </Stack>
      </Stack>
      {/* Results count */}
      {total !== undefined && !compact && (
        <Typography
          variant="caption"
          sx={{
            color: 'text.disabled',
            mt: 0.5,
          }}
        >
          {resultsLabel ? resultsLabel(total) : `${total.toLocaleString()} result${total !== 1 ? 's' : ''}`}
        </Typography>
      )}
    </Stack>
  );
}
