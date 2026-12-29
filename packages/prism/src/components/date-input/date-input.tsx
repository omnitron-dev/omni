import { useCallback, useEffect, useRef, useState, type ReactNode, type SyntheticEvent } from 'react';
// Keep registration with the component that needs it, rather than its re-export
// barrel: production bundlers can skip barrels when following named exports.
import 'dayjs/locale/ru.js';
import { DatePicker } from '@mui/x-date-pickers/DatePicker';
import { TimePicker } from '@mui/x-date-pickers/TimePicker';
import { DateTimePicker } from '@mui/x-date-pickers/DateTimePicker';
import type { Dayjs } from 'dayjs';
import type { FieldRef, PickerChangeHandlerContext } from '@mui/x-date-pickers/models';
import type { SxProps, Theme } from '@mui/material/styles';
import { useOverlayFocusReturn } from '../../core/hooks/use-overlay-focus-return.js';
import { formatCalendarValue, parseCalendarValue, type CalendarValueKind, type CalendarPrecision } from './value.js';
export interface PrismCalendarInputProps {
  /** Calendar date, wall time, or local date-time; empty string means cleared. */
  value: string;
  onChange: (value: string) => void;
  label: ReactNode;
  /** Localized text for a partial, invalid, or out-of-range value. */
  invalidText: string;
  helperText?: ReactNode;
  name?: string;
  required?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  size?: 'small' | 'medium';
  fullWidth?: boolean;
  min?: string;
  max?: string;
  precision?: CalendarPrecision;
  onValidityChange?: (valid: boolean) => void;
  sx?: SxProps<Theme>;
}
/** MUI's segmented keyboard editing/calendar/clock, with an explicit wall-value
 * contract. Invalid drafts remain visible but cannot submit a previous value. */
function CalendarInput({
  kind,
  value,
  onChange,
  label,
  invalidText,
  helperText,
  name,
  required,
  disabled,
  readOnly,
  size = 'medium',
  fullWidth = true,
  min,
  max,
  precision = 'minute',
  onValidityChange,
  sx,
}: PrismCalendarInputProps & { kind: CalendarValueKind }) {
  const [draft, setDraft] = useState(() => parseCalendarValue(value, kind));
  const [invalid, setInvalid] = useState(false);
  const [partial, setPartial] = useState(false);
  // MUI reports validation changes from a child effect. Keep that verdict
  // with the draft so the parent effect never publishes a superseded render.
  const latest = useRef({ draft, invalid, partial });
  const reportInvalid = (failed: boolean) => {
    latest.current.invalid = failed;
    setInvalid(failed);
  };
  // MUI intentionally publishes null when one segment is deleted, while retaining
  // the other sections. Its public field API distinguishes that draft from clear.
  const captureField = useCallback((field: FieldRef<Dayjs | null> | null) => {
    if (!field) return;
    const sections = field.getSections();
    latest.current.partial = sections.some((section) => section.value !== '') && sections.some((section) => section.value === '');
    setPartial(latest.current.partial);
  }, []);
  const invalidDraft = invalid || partial;
  const published = useRef(value);
  const input = useRef<HTMLInputElement | null>(null);
  const [mobileOpen, setMobileOpen] = useState(false);
  const mobileClosing = useRef(false);
  const preventLateAction = (event: SyntheticEvent) => {
    if (!mobileClosing.current) return;
    event.preventDefault();
    event.stopPropagation();
  };
  const opener = useRef<HTMLButtonElement | null>(null);
  const fieldRoot = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const restoreFocus = useOverlayFocusReturn(mobileOpen, {
    returnFocusRef,
    fallbackFocusRef: opener,
    waitForExit: true,
  });
  useEffect(() => {
    if (published.current !== value) {
      published.current = value;
      latest.current.draft = parseCalendarValue(value, kind);
      setDraft(latest.current.draft);
    }
  }, [value, kind]);
  useEffect(() => {
    const current = latest.current;
    if (draft !== current.draft || invalidDraft !== (current.invalid || current.partial)) return;
    input.current?.setCustomValidity(invalidDraft ? invalidText : '');
    onValidityChange?.(!invalidDraft && (!required || draft !== null));
  }, [invalidDraft, invalidText, onValidityChange, required, draft]);
  const onValue = (next: Dayjs | null, context: PickerChangeHandlerContext<unknown>) => {
    // A clock drag started before dismissal can finish on document, outside
    // the dialog's capture handlers. Keep ordinary field edits independent.
    if (mobileClosing.current && context.source === 'view') return;
    const failed = context.validationError != null || (next !== null && !next.isValid());
    latest.current.draft = next;
    setDraft(next);
    reportInvalid(failed);
    const text = failed ? '' : formatCalendarValue(next, kind, precision);
    published.current = text;
    onChange(text);
  };
  const props = {
    label,
    value: draft,
    timezone: 'UTC',
    onOpen: () => {
      mobileClosing.current = false;
      const active = fieldRoot.current?.ownerDocument.activeElement;
      returnFocusRef.current =
        active instanceof HTMLElement && fieldRoot.current?.contains(active) ? active : opener.current;
    },
    onClose: () => {
      if (mobileOpen) mobileClosing.current = true;
      setMobileOpen(false);
    },
    onChange: onValue,
    onError: (error: unknown) => reportInvalid(error != null),
    inputRef: input,
    disabled,
    readOnly,
    sx,
    slotProps: {
      textField: {
        ref: fieldRoot,
        name,
        required,
        size,
        fullWidth,
        error: invalidDraft,
        helperText: invalidDraft ? invalidText : helperText,
      },
      field: { clearable: true, fieldRef: captureField },
      // FocusTrap restores as soon as open becomes false. The mobile dialog
      // still hides the page until its exit transition has completed. Restore
      // from the transition slot, after ModalManager has unhidden the page.
      openPickerButton: { ref: opener },
      dialog: {
        disableRestoreFocus: true,
        onTransitionEnter: () => setMobileOpen(true),
        onPointerDownCapture: preventLateAction,
        onMouseDownCapture: preventLateAction,
        onClickCapture: preventLateAction,
        onKeyDownCapture: preventLateAction,
        onKeyUpCapture: preventLateAction,
      },
      mobileTransition: {
        onExited: (node: HTMLElement) => {
          mobileClosing.current = false;
          restoreFocus(node);
        },
      },
      popper: {
        modifiers: [
          { name: 'flip', options: { rootBoundary: 'viewport', padding: 8 } },
          {
            name: 'preventOverflow',
            // For a top/bottom placement the alternate axis is vertical. A
            // calendar may fit the viewport but neither side of its anchor;
            // permit overlap with the anchor rather than hiding its actions.
            options: { rootBoundary: 'viewport', padding: 8, mainAxis: true, altAxis: true, tether: false },
          },
        ],
      },
      desktopPaper: {
        sx: { maxHeight: 'calc(100dvh - 16px)', maxWidth: 'calc(100vw - 16px)', overflow: 'auto' },
      },
      actionBar: { actions: ['clear', 'cancel', 'accept'] as ('clear' | 'cancel' | 'accept')[] },
    },
  };
  const lower = min ? (parseCalendarValue(min, kind) ?? undefined) : undefined;
  const upper = max ? (parseCalendarValue(max, kind) ?? undefined) : undefined;
  if (kind === 'date') return <DatePicker {...props} minDate={lower} maxDate={upper} />;
  const views = precision === 'second' ? (['hours', 'minutes', 'seconds'] as const) : (['hours', 'minutes'] as const);
  if (kind === 'time') return <TimePicker {...props} ampm={false} views={[...views]} minTime={lower} maxTime={upper} />;
  return (
    <DateTimePicker {...props} ampm={false} views={['year', 'day', ...views]} minDateTime={lower} maxDateTime={upper} />
  );
}
export function PrismDatePicker(props: PrismCalendarInputProps) {
  return <CalendarInput {...props} kind="date" />;
}
export function PrismTimePicker(props: PrismCalendarInputProps) {
  return <CalendarInput {...props} kind="time" />;
}
export function PrismDateTimePicker(props: PrismCalendarInputProps) {
  return <CalendarInput {...props} kind="datetime" />;
}
