'use client';

/**
 * DurationPicker — Compact duration selector with presets and custom input.
 *
 * Designed for moderation actions (ban/mute) in dialogs or menus.
 * Value is in seconds; `null` represents permanent/indefinite duration.
 */

import { useId, useLayoutEffect, useRef, useState } from 'react';

import Box from '@mui/material/Box';
import MenuItem from '@mui/material/MenuItem';
import { Select } from '../../ui/select.js';
import TextField from '@mui/material/TextField';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Typography from '@mui/material/Typography';
import { alpha, useTheme } from '@mui/material/styles';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const HOUR = 3600;
const DAY = 86400;
const WEEK = 604800;

type TimeUnit = 'hours' | 'days' | 'weeks';

interface Preset {
  label: string;
  value: number | null; // seconds, null = permanent
  key: '1h' | '6h' | '1d' | '7d' | '30d' | 'permanent';
}

const PRESETS: Preset[] = [
  { label: '1h', value: HOUR, key: '1h' },
  { label: '6h', value: 6 * HOUR, key: '6h' },
  { label: '1d', value: DAY, key: '1d' },
  { label: '7d', value: 7 * DAY, key: '7d' },
  { label: '30d', value: 30 * DAY, key: '30d' },
  { label: '\u221E', value: null, key: 'permanent' },
];

const UNIT_SECONDS: Record<TimeUnit, number> = {
  hours: HOUR,
  days: DAY,
  weeks: WEEK,
};

const CUSTOM_KEY = 'custom';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DurationPickerLabels {
  /** Title label. @default 'Duration' */
  title?: string;
  /** Custom button label. @default 'Custom' */
  custom?: string;
  /** Preset captions keyed by duration, including the indefinite option. */
  presets?: Partial<Record<Preset['key'], string>>;
  /** Accessible names for the custom amount and time unit. */
  amount?: string;
  unit?: string;
  /** Visible error for an empty or invalid amount. */
  invalidAmount?: string;
  /** Time unit labels. */
  hours?: string;
  days?: string;
  weeks?: string;
}

export interface DurationPickerProps {
  /** Duration in seconds. `null` = permanent/indefinite. */
  value: number | null;
  /** Called when duration changes. */
  onChange: (seconds: number | null) => void;
  /** Disable confirmation while false. An invalid draft emits no duration, including on blur. */
  onValidityChange?: (valid: boolean) => void;
  /** Component size. @default 'small' */
  size?: 'small' | 'medium';
  /** Disable all interactions. */
  disabled?: boolean;
  /** Override default English labels for i18n. */
  labels?: DurationPickerLabels;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Find which preset key matches the current value, or 'custom' if none. */
function resolveActiveKey(value: number | null): string {
  const match = PRESETS.find((p) => p.value === value);
  return match ? match.key : CUSTOM_KEY;
}

/** Decompose seconds into a human-friendly { amount, unit } pair. */
function decomposeSeconds(seconds: number): { amount: number; unit: TimeUnit } {
  if (seconds > 0 && seconds % WEEK === 0) return { amount: seconds / WEEK, unit: 'weeks' };
  if (seconds > 0 && seconds % DAY === 0) return { amount: seconds / DAY, unit: 'days' };
  return { amount: seconds / HOUR, unit: 'hours' };
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

const MAX_AMOUNT = 9999;

function validAmount(text: string) {
  return /^\d+$/.test(text) && Number(text) >= 1 && Number(text) <= MAX_AMOUNT;
}

function initialDraft(value: number | null) {
  const custom = resolveActiveKey(value) === CUSTOM_KEY;
  const { amount, unit } = custom && value !== null ? decomposeSeconds(value) : { amount: 1, unit: 'hours' as const };
  return { custom, text: String(amount), unit };
}

export function DurationPicker({ value, onChange, onValidityChange, size = 'small', disabled = false, labels }: DurationPickerProps) {
  const theme = useTheme();
  const errorId = useId();
  const input = useRef<HTMLInputElement>(null);
  const published = useRef(value);
  const reported = useRef<boolean | undefined>(undefined);
  const [draft, setDraft] = useState(() => initialDraft(value));
  // Keep "24 hours" editable when the parent echoes the 1d preset. A new
  // value from outside the picker, however, replaces the whole draft.
  useLayoutEffect(() => {
    if (!Object.is(published.current, value)) {
      published.current = value;
      setDraft(initialDraft(value));
    }
  }, [value]);

  const activeKey = draft.custom ? CUSTOM_KEY : resolveActiveKey(value);
  const invalid = draft.custom && !validAmount(draft.text);
  const error = labels?.invalidAmount ?? 'Enter a whole number from 1 to 9999.';
  // Commit validity alongside the edit, before another key can submit the form.
  useLayoutEffect(() => {
    input.current?.setCustomValidity(invalid ? error : '');
    // A parent updating its form object may create a fresh callback on each render.
    if (!onValidityChange) reported.current = undefined;
    else if (reported.current !== !invalid) {
      reported.current = !invalid;
      onValidityChange(!invalid);
    }
  }, [invalid, error, onValidityChange]);

  function publish(seconds: number | null) {
    published.current = seconds;
    onChange(seconds);
  }

  function edit(text: string, unit: TimeUnit) {
    setDraft({ text, unit, custom: true });
    // Neither blur nor a unit change may revive a previously valid amount.
    if (validAmount(text)) publish(Number(text) * UNIT_SECONDS[unit]);
  }

  function handlePresetChange(_: React.MouseEvent<HTMLElement>, newKey: string | null) {
    if (newKey === CUSTOM_KEY) {
      edit(draft.text, draft.unit);
      return;
    }
    const preset = PRESETS.find((p) => p.key === newKey);
    if (preset) {
      setDraft({ ...draft, custom: false });
      publish(preset.value);
    }
  }

  // ------- Styles -------

  const toggleSx = {
    '& .MuiToggleButton-root': {
      maxWidth: '100%',
      overflowWrap: 'anywhere',
      px: size === 'small' ? 1.25 : 1.75,
      py: size === 'small' ? 0.5 : 0.75,
      fontSize: size === 'small' ? '0.8125rem' : '0.875rem',
      fontWeight: 600,
      lineHeight: 1.5,
      borderColor: alpha(theme.palette.divider, 0.2),
      color: theme.palette.text.secondary,
      textTransform: 'none' as const,
      '&.Mui-selected': {
        color: theme.palette.primary.main,
        bgcolor: alpha(theme.palette.primary.main, 0.08),
        borderColor: alpha(theme.palette.primary.main, 0.3),
        '&:hover': {
          bgcolor: alpha(theme.palette.primary.main, 0.16),
        },
      },
      '&.Mui-disabled': {
        color: theme.palette.text.disabled,
      },
    },
  };

  return (
    <Box sx={{ minWidth: 0 }}>
      <Typography
        variant="caption"
        sx={{
          mb: 0.75,
          display: 'block',
          fontWeight: 600,
          color: 'text.secondary',
        }}
      >
        {labels?.title ?? 'Duration'}
      </Typography>

      <ToggleButtonGroup
        aria-label={labels?.title ?? 'Duration'}
        exclusive
        value={activeKey}
        onChange={handlePresetChange}
        size={size}
        disabled={disabled}
        sx={{
          ...toggleSx,
          maxWidth: '100%',
          flexWrap: 'wrap',
          gap: 0.5,
          '& .MuiToggleButtonGroup-grouped': {
            border: '1px solid',
            borderRadius: '8px !important',
            borderColor: alpha(theme.palette.divider, 0.2),
            // Position-class selectors replace the deprecated
            // `:not(:first-of-type)` sibling pattern (MUI v9 tags
            // children with firstButton/middleButton/lastButton via
            // ToggleButtonGroupButtonContext). gap:0.5 above means
            // we want INDEPENDENT borders on every button (no
            // overlap/collapse), so restore left border + zero out
            // MUI's default `margin-left: -1px` on middle/last.
            '&.MuiToggleButtonGroup-middleButton, &.MuiToggleButtonGroup-lastButton': {
              borderLeft: '1px solid',
              borderColor: alpha(theme.palette.divider, 0.2),
              marginLeft: 0,
            },
          },
        }}
      >
        {PRESETS.map((preset) => (
          <ToggleButton key={preset.key} value={preset.key}>
            {labels?.presets?.[preset.key] ?? preset.label}
          </ToggleButton>
        ))}
        <ToggleButton value={CUSTOM_KEY}>{labels?.custom ?? 'Custom'}</ToggleButton>
      </ToggleButtonGroup>

      {/* Custom duration input row */}
      {draft.custom && (
        <Box
          sx={{
            mt: 1.25,
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 1,
          }}
        >
          <TextField
            type="number"
            value={draft.text}
            inputRef={input}
            required
            error={invalid}
            onChange={(event) => edit(event.target.value, draft.unit)}
            disabled={disabled}
            size={size}
            slotProps={{
              htmlInput: { min: 1, max: MAX_AMOUNT, step: 1, style: { textAlign: 'center' },
                'aria-label': labels?.amount ?? 'Amount', 'aria-describedby': invalid ? errorId : undefined },
            }}
            // Share a narrow row at 200% text while leaving room for four
            // digits and the stepper. Longer unit names can still wrap below.
            sx={{ width: 'min(6.5rem, max(4.25rem, 43%))', maxWidth: '100%' }}
          />
          <Select<TimeUnit>
            value={draft.unit}
            onChange={(event) => edit(draft.text, event.target.value as TimeUnit)}
            inputProps={{ 'aria-label': labels?.unit ?? 'Time unit' }}
            disabled={disabled}
            size={size}
            sx={{
              minWidth: 'min(100%, 6.25rem, max(4.5rem, 50%))',
              maxWidth: '100%',
              // Preserve the whole localized unit and the separate arrow gutter.
              '&& .MuiSelect-select': { whiteSpace: 'normal', overflowWrap: 'anywhere' },
            }}
          >
            <MenuItem value="hours">{labels?.hours ?? 'hours'}</MenuItem>
            <MenuItem value="days">{labels?.days ?? 'days'}</MenuItem>
            <MenuItem value="weeks">{labels?.weeks ?? 'weeks'}</MenuItem>
          </Select>
          {invalid && (
            <Typography id={errorId} role="alert" variant="caption" color="error" sx={{ width: '100%', overflowWrap: 'anywhere' }}>
              {error}
            </Typography>
          )}
        </Box>
      )}
    </Box>
  );
}
