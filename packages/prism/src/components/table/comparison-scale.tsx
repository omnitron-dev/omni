'use client';

import Box from '@mui/material/Box';

const markers = {
  circle: <circle cx="6" cy="6" r="6" />,
  square: <rect x="1" y="1" width="10" height="10" />,
  diamond: <path d="M6 0 12 6 6 12 0 6Z" />,
  triangle: <path d="M6 0 12 11 0 11Z" />,
};

export interface ComparisonScaleRow {
  /** Stable and unique across the table. */
  id: string;
  label: string;
  /** Null means missing. Zero is a measured value. */
  value: number | null;
  /** Assigned by the caller so reordering never changes a series marker. */
  shape: keyof typeof markers;
}

export interface ComparisonScaleProps {
  caption: string;
  min: number;
  max: number;
  unit: string;
  rows: readonly ComparisonScaleRow[];
  /** Format both endpoints and each measured value, without the common unit. */
  formatValue?: (value: number) => string;
  missingLabel?: string;
}

/**
 * Compact dot plot and its text alternative in one native table. The
 * increasing, finite range is shared by every row. Reject invalid data
 * instead of silently moving an outlier to a misleading endpoint.
 */
export function ComparisonScale({
  caption,
  min,
  max,
  unit,
  rows,
  formatValue = String,
  missingLabel = '—',
}: ComparisonScaleProps) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    throw new RangeError('ComparisonScale requires finite numeric endpoints');
  }
  const span = max - min;
  if (!Number.isFinite(span) || span <= 0) throw new RangeError('ComparisonScale requires a finite increasing range');
  const ids = new Set<string>();
  for (const { id, value, shape } of rows) {
    if (typeof id !== 'string' || ids.has(id)) throw new RangeError('ComparisonScale requires unique string row ids');
    ids.add(id);
    if (typeof shape !== 'string' || !Object.hasOwn(markers, shape)) {
      throw new RangeError('ComparisonScale requires a supported marker shape');
    }
    if (value !== null && (!Number.isFinite(value) || value < min || value > max)) {
      throw new RangeError('ComparisonScale values must be null or within the range');
    }
  }

  return (
    <Box
      component="table"
      sx={{
        width: '100%',
        tableLayout: 'fixed',
        borderCollapse: 'collapse',
        color: 'text.primary',
        typography: 'body2',
        fontVariantNumeric: 'tabular-nums',
        overflowWrap: 'anywhere',
        '& caption': { textAlign: 'start', typography: 'subtitle2', pb: 0.5 },
        '& caption span': { color: 'text.secondary', fontWeight: 'normal' },
        '& th, & td': { p: 0, py: 0.5, verticalAlign: 'middle' },
        '& th': { width: '35%', fontWeight: 'normal', textAlign: 'start' },
        '& td > span': {
          display: 'grid',
          gridTemplateColumns: 'minmax(0, 1fr) 30%',
          alignItems: 'center',
          textAlign: 'end',
          gap: '12px',
          paddingInlineStart: '12px',
        },
        '& [data-prism-scale-track]': {
          position: 'relative',
          height: '12px',
          color: 'text.primary',
          '&::before': {
            content: '""',
            position: 'absolute',
            inset: '5px 0 auto',
            borderTop: '2px solid currentColor',
            opacity: 0.25,
          },
        },
        '& [data-prism-scale-marker]': {
          position: 'absolute',
          top: 0,
          transform: 'translateX(-50%)',
          color: 'primary.main',
          fill: 'currentColor',
          '@media (forced-colors: active)': { color: 'CanvasText' },
        },
      }}
    >
      <caption>
        {caption} <span>({formatValue(min)}–{formatValue(max)} {unit})</span>
      </caption>
      <tbody>
        {rows.map(({ id, label, value, shape }) => (
          <tr key={id}>
            <th scope="row">{label}</th>
            <td>
              <span>
                <span aria-hidden="true" data-prism-scale-track="">
                  {value !== null && (
                    <svg
                      data-prism-scale-marker={shape}
                      width="12"
                      height="12"
                      viewBox="0 0 12 12"
                      focusable="false"
                      style={{ left: `${((value - min) / span) * 100}%` }}
                    >
                      {markers[shape]}
                    </svg>
                  )}
                </span>
                <bdi>{value === null ? missingLabel : formatValue(value)}</bdi>
              </span>
            </td>
          </tr>
        ))}
      </tbody>
    </Box>
  );
}
