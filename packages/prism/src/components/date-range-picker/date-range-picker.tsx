'use client';

/**
 * DateRangePicker — Dialog-based date range selector.
 *
 * Responsive: shows calendar view on desktop, input fields on mobile.
 * Based on @mui/x-date-pickers DatePicker and DateCalendar.
 */

import type { DialogProps } from '@mui/material/Dialog';
import type { Theme } from '@mui/material/styles';
import type { PaperProps } from '@mui/material/Paper';
import type { UseDateRangePickerReturn } from './use-date-range-picker.js';

import { useCallback, useState } from 'react';
import useEnhancedEffect from '@mui/utils/useEnhancedEffect';

import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import useMediaQuery from '@mui/material/useMediaQuery';
import FormHelperText from '@mui/material/FormHelperText';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Translatable strings rendered inside the picker dialog.
 *
 * Prism components stay framework-agnostic: we don't depend on
 * react-i18next here. Consumers pass already-translated strings via
 * this prop. Every key is optional so callers can override only the
 * ones they need; missing keys fall back to English.
 */
export interface DateRangePickerTranslations {
  /** Dialog title — "Select date range" */
  title?: string;
  /** Start-date input label (mobile/input variant) — "Start date" */
  startDate?: string;
  /** End-date input label (mobile/input variant) — "End date" */
  endDate?: string;
  /** Helper text when end < start — "End date cannot be earlier than start date" */
  errorRange?: string;
  /** Cancel button — "Cancel" */
  cancel?: string;
  /** Apply button — "Apply" */
  apply?: string;
  /** Loading status while the date controls are fetched. */
  loading?: string;
  /** The date controls could not be loaded. */
  loadError?: string;
  /** Retry the failed module load. */
  retry?: string;
}

export type DateRangePickerProps = DialogProps &
  UseDateRangePickerReturn & {
    onSubmit?: () => void;
    variant?: 'calendar' | 'input';
    /** @deprecated Use `translations.title` instead. */
    title?: string;
    translations?: DateRangePickerTranslations;
  };

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function DateRangePicker({
  open,
  error,
  onClose,
  onSubmit,
  startDate,
  endDate,
  onChangeStartDate,
  onChangeEndDate,
  slotProps,
  variant = 'input',
  title,
  translations,
  // Exclude hook props that shouldn't go to Dialog
  selected: _selected,
  label: _label,
  shortLabel: _shortLabel,
  onOpen: _onOpen,
  onReset: _onReset,
  setStartDate: _setStartDate,
  setEndDate: _setEndDate,
  ...other
}: DateRangePickerProps) {
  // Precedence: explicit translations > legacy `title` prop > English default.
  const txTitle = translations?.title ?? title ?? 'Select date range';
  const txStart = translations?.startDate ?? 'Start date';
  const txEnd = translations?.endDate ?? 'End date';
  // "Later than" overstates the rule: the guard is `isAfter`, so an equal
  // pair is a valid one-day range and the label formats it as a single date.
  const txErrorRange = translations?.errorRange ?? 'End date cannot be earlier than start date';
  const txCancel = translations?.cancel ?? 'Cancel';
  const txApply = translations?.apply ?? 'Apply';
  const mdUp = useMediaQuery((theme: Theme) => theme.breakpoints.up('md'));
  const isCalendarView = mdUp && variant === 'calendar';

  // Both MUI picker variants import DateCalendar. Keep the dialog shell and
  // its cancellation controls available while loading that graph on demand.
  const [fields, setFields] = useState<typeof import('./date-range-fields.js') | 'failed'>();
  const Fields = fields && fields !== 'failed' ? fields.DateRangeFields : undefined;
  useEnhancedEffect(() => {
    if (!open) {
      if (fields === 'failed') setFields(undefined);
      return undefined;
    }
    if (fields) return undefined;
    let current = true;
    void import('./date-range-fields.js').then(
      (loaded) => {
        if (current) setFields(loaded);
      },
      () => {
        if (current) setFields('failed');
      }
    );
    return () => {
      current = false;
    };
  }, [open, fields]);

  const handleSubmit = useCallback(() => {
    onClose({}, 'backdropClick');
    onSubmit?.();
  }, [onClose, onSubmit]);

  const handleClose = useCallback(() => {
    onClose({}, 'backdropClick');
  }, [onClose]);

  const dialogPaperSx = (slotProps?.paper as PaperProps)?.sx;

  return (
    <Dialog
      fullWidth
      open={open}
      onClose={onClose}
      maxWidth={isCalendarView ? false : 'xs'}
      slotProps={{
        ...slotProps,
        paper: {
          ...slotProps?.paper,
          sx: [
            { ...(isCalendarView && { maxWidth: 720 }) },
            ...(Array.isArray(dialogPaperSx) ? dialogPaperSx : dialogPaperSx ? [dialogPaperSx] : []),
          ],
        },
      }}
      {...other}
    >
      <DialogTitle>{txTitle}</DialogTitle>

      <DialogContent
        sx={{
          gap: 3,
          display: 'flex',
          overflow: 'unset',
          flexDirection: isCalendarView ? 'row' : 'column',
          ...(!Fields && { minHeight: isCalendarView ? 360 : 156, alignItems: 'center', justifyContent: 'center' }),
        }}
      >
        {Fields ? (
          <Fields
            isCalendarView={isCalendarView}
            startDate={startDate}
            endDate={endDate}
            onChangeStartDate={onChangeStartDate}
            onChangeEndDate={onChangeEndDate}
            startLabel={txStart}
            endLabel={txEnd}
          />
        ) : fields === 'failed' ? (
          <>
            <span role="alert">{translations?.loadError ?? 'Could not load dates.'}</span>
            <Button onClick={() => setFields(undefined)}>{translations?.retry ?? 'Retry'}</Button>
          </>
        ) : (
          open && <span role="status">{translations?.loading ?? 'Loading dates…'}</span>
        )}

        {error && (
          <FormHelperText error sx={{ px: 2 }}>
            {txErrorRange}
          </FormHelperText>
        )}
      </DialogContent>

      <DialogActions>
        <Button variant="outlined" color="inherit" onClick={handleClose}>
          {txCancel}
        </Button>
        <Button disabled={!Fields || error} variant="contained" onClick={handleSubmit}>
          {txApply}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
