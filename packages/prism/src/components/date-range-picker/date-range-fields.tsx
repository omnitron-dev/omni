'use client';

import type { Theme } from '@mui/material/styles';
import { DatePicker } from '@mui/x-date-pickers/DatePicker';
import { DateCalendar } from '@mui/x-date-pickers/DateCalendar';
import type { UseDateRangePickerReturn } from './use-date-range-picker.js';

type DateRangeFieldsProps = Pick<
  UseDateRangePickerReturn,
  'startDate' | 'endDate' | 'onChangeStartDate' | 'onChangeEndDate'
> & {
  isCalendarView: boolean;
  startLabel: string;
  endLabel: string;
};

const calendarSx = (theme: Theme) => ({
  borderRadius: 2,
  border: `dashed 1px ${theme.palette.divider}`,
});

export function DateRangeFields({
  isCalendarView,
  startDate,
  endDate,
  onChangeStartDate,
  onChangeEndDate,
  startLabel,
  endLabel,
}: DateRangeFieldsProps) {
  return isCalendarView ? (
    <>
      <DateCalendar value={startDate} onChange={onChangeStartDate} sx={calendarSx} />
      <DateCalendar value={endDate} onChange={onChangeEndDate} sx={calendarSx} />
    </>
  ) : (
    <>
      <DatePicker label={startLabel} value={startDate} onChange={onChangeStartDate} />
      <DatePicker label={endLabel} value={endDate} onChange={onChangeEndDate} />
    </>
  );
}
