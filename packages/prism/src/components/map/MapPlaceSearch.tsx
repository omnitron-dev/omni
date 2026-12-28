'use client';

import { useCallback, useRef, useState } from 'react';
import useEnhancedEffect from '@mui/utils/useEnhancedEffect';
import { Alert, Autocomplete, Box, Button, CircularProgress, TextField } from '@mui/material';
import { isMapPoint } from './coordinates.js';
import type { MapPointPickerValue } from './coordinates.js';

export interface MapPlace {
  /** Provider-stable identifier, qualified with the provider name. */
  id: string;
  label: string;
  point: MapPointPickerValue;
}
export interface MapPlaceSearchLabels {
  label: string;
  search: string;
  clear: string;
  loading: string;
  empty: string;
  hint: string;
  error: string;
}
const defaults: MapPlaceSearchLabels = {
  label: 'Find a place',
  search: 'Search',
  clear: 'Clear',
  loading: 'Searching…',
  empty: 'No places found',
  hint: 'Enter a place and search',
  error: 'Place search is unavailable. Try again.',
};
export interface MapPlaceSearchProps<T extends MapPlace = MapPlace> {
  /** Supply a Netron/API adapter. Prism makes no requests to a provider itself. */
  search: (query: string, options: { signal: AbortSignal; limit: number }) => Promise<readonly T[]>;
  /**
   * Stable identifier for the provider, locale and access scope. Change it to
   * invalidate suggestions while preserving the text. A new search function
   * alone does not invalidate a request or restart the debounce.
   */
  searchKey?: string | number;
  /** Controlled draft. The owner should update this value in onInputChange. */
  inputValue?: string;
  /** Editing or clearing draft text does not revoke a previously accepted place. */
  onInputChange?: (value: string, reason: 'input' | 'clear' | 'selectOption') => void;
  /**
   * Request removal of a selected result via Clear or Escape with the list closed.
   * Editing the draft, closing the list and changing searchKey never invoke this.
   */
  onClearSelection?: (place: T) => void;
  onSelect: (place: T) => void;
  /** Explicit submission works with every geocoder; autocomplete must be provider-supported. */
  mode?: 'submit' | 'autocomplete';
  debounceMs?: number;
  minLength?: number;
  limit?: number;
  disabled?: boolean;
  labels?: Partial<MapPlaceSearchLabels>;
}
export function MapPlaceSearch<T extends MapPlace>({
  search,
  searchKey,
  inputValue,
  onInputChange,
  onClearSelection,
  onSelect,
  mode = 'submit',
  debounceMs = 300,
  minLength = 2,
  limit = 8,
  disabled = false,
  labels,
}: MapPlaceSearchProps<T>) {
  const copy = { ...defaults, ...labels };
  const [draft, setDraft] = useState('');
  const query = inputValue ?? draft;
  const [engaged, setEngaged] = useState(false);
  const [composing, setComposing] = useState(false);
  const [results, setResults] = useState<T[]>([]);
  const [selected, setSelected] = useState<T | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [searched, setSearched] = useState(false);
  const [open, setOpen] = useState(false);
  const generation = useRef(0),
    active = useRef<AbortController | null>(null);
  const highlighted = useRef<T | null>(null);
  const provider = useRef(search);
  const debounce = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEnhancedEffect(() => {
    provider.current = search;
  }, [search]);
  const validQuery = query.trim().length >= minLength && query.length <= 200;
  const cancel = useCallback(() => {
    generation.current++;
    clearTimeout(debounce.current);
    debounce.current = undefined;
    active.current?.abort();
    active.current = null;
    highlighted.current = null;
  }, []);
  const reset = useCallback(() => {
    cancel();
    setResults((previous) => (previous.length ? [] : previous));
    setLoading(false);
    setError(false);
    setSearched(false);
  }, [cancel]);
  // Revoke before paint even if the user returns to the same key and text.
  useEnhancedEffect(() => {
    reset();
    setOpen(false);
    if (disabled) {
      setComposing(false);
      setEngaged(false);
    }
    return cancel;
  }, [searchKey, mode, disabled, minLength, limit, reset, cancel]);
  useEnhancedEffect(() => {
    setSelected(null);
  }, [searchKey]);
  useEnhancedEffect(() => {
    reset();
    setSelected((place) => (place?.label === query ? place : null));
  }, [query, reset]);
  const run = useCallback(async () => {
    if (!validQuery || disabled || composing || active.current) return;
    cancel();
    const id = generation.current;
    const controller = new AbortController();
    active.current = controller;
    setResults([]);
    setLoading(true);
    setError(false);
    setSearched(true);
    setOpen(true);
    try {
      const values = await provider.current(query.trim(), { signal: controller.signal, limit });
      if (id !== generation.current || controller.signal.aborted) return;
      if (!Array.isArray(values) || values.some((v) => !v || !v.id || !v.label || !v.point || !isMapPoint(v.point)))
        throw new Error('Invalid geocoder response');
      const ids = new Set<string>();
      setResults(
        values
          .filter((v) => {
            if (ids.has(v.id)) return false;
            ids.add(v.id);
            return true;
          })
          .slice(0, limit)
      );
    } catch {
      if (id === generation.current && !controller.signal.aborted) {
        setError(true);
        setResults([]);
        setOpen(false);
      }
    } finally {
      if (id === generation.current) {
        active.current = null;
        setLoading(false);
      }
    }
  }, [cancel, validQuery, disabled, composing, query, limit]);
  useEnhancedEffect(() => {
    if (mode !== 'autocomplete' || !engaged || !validQuery || disabled || composing || selected) return undefined;
    debounce.current = setTimeout(() => void run(), debounceMs);
    return () => clearTimeout(debounce.current);
  }, [run, validQuery, minLength, mode, debounceMs, disabled, composing, selected, searchKey, engaged]);
  function updateText(value: string, reason: 'input' | 'clear' | 'selectOption') {
    if (inputValue === undefined) setDraft(value);
    onInputChange?.(value, reason);
  }
  return (
    <Box sx={{ display: 'grid', gap: 1 }}>
      <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1 }}>
        <Autocomplete<T, false, false, false>
          sx={{ flex: 1, minWidth: 0 }}
          disabled={disabled}
          options={results}
          value={selected}
          inputValue={query}
          open={open}
          onFocus={() => setEngaged(true)}
          onBlur={() => {
            // MUI skips onClose when the list was already closed (e.g. on a scope change).
            setEngaged(false);
            if (mode === 'autocomplete') reset();
          }}
          onOpen={() => setOpen(true)}
          onClose={(_, reason) => {
            highlighted.current = null;
            setOpen(false);
            if (reason === 'escape') reset();
          }}
          clearOnEscape={selected ? Boolean(onClearSelection) : Boolean(onInputChange)}
          onCompositionStart={() => {
            reset();
            setComposing(true);
          }}
          onCompositionEnd={() => setComposing(false)}
          onInputChange={(_, value, reason) => {
            if (reason !== 'input' && reason !== 'clear') return;
            if (reason === 'input') setEngaged(true);
            reset();
            setSelected(null);
            updateText(value, reason);
            if (reason === 'clear' && selected) onClearSelection?.(selected);
          }}
          onChange={(_, place) => {
            if (place && !disabled && results.includes(place)) {
              reset();
              setSelected(place);
              updateText(place.label, 'selectOption');
              setOpen(false);
              onSelect(place);
            }
          }}
          onHighlightChange={(_, option) => {
            highlighted.current = option;
          }}
          onKeyDown={(event) => {
            if (
              disabled ||
              composing ||
              event.nativeEvent.isComposing ||
              event.keyCode === 229 ||
              event.nativeEvent.which === 229
            ) {
              (event as typeof event & { defaultMuiPrevented: boolean }).defaultMuiPrevented = true;
              return;
            }
            if (event.key !== 'Enter') return;
            event.preventDefault();
            if (!open || !highlighted.current) {
              (event as typeof event & { defaultMuiPrevented: boolean }).defaultMuiPrevented = true;
              void run();
            }
          }}
          getOptionLabel={(place) => place.label}
          getOptionKey={(place) => place.id}
          isOptionEqualToValue={(a, b) => a.id === b.id}
          filterOptions={(options) => options}
          loading={loading}
          loadingText={copy.loading}
          clearText={copy.clear}
          noOptionsText={searched ? copy.empty : copy.hint}
          forcePopupIcon={false}
          renderInput={(params) => (
            <TextField
              {...params}
              label={copy.label}
              slotProps={{
                ...params.slotProps,
                htmlInput: { ...params.slotProps.htmlInput, maxLength: 200 },
                input: {
                  ...params.slotProps.input,
                  endAdornment: (
                    <>
                      {loading && <CircularProgress aria-hidden="true" color="inherit" size={18} />}
                      {params.slotProps.input.endAdornment}
                    </>
                  ),
                },
              }}
            />
          )}
        />
        {mode === 'submit' && (
          <Button
            type="button"
            variant="outlined"
            disabled={disabled || loading || composing || !validQuery}
            onClick={() => void run()}
            sx={{ minHeight: 40 }}
          >
            {copy.search}
          </Button>
        )}
      </Box>
      {error && <Alert severity="warning">{copy.error}</Alert>}
    </Box>
  );
}
