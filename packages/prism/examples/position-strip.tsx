// Use '@omnitron-dev/prism/ui' in an application. The fixture tests the same entry before packaging.
import { Box, Typography } from '../src/ui/index.js';

type PositionStripProps = {
  count: number;
  /** One-based. Omit this when no item is open. */
  current?: number;
  locale?: 'ru' | 'en';
};

export function PositionStrip({ count, current, locale = 'ru' }: PositionStripProps) {
  if (!Number.isSafeInteger(count) || count < 1) return null;
  const position =
    current !== undefined && Number.isInteger(current) && current >= 1 && current <= count ? current : undefined;
  const label =
    position === undefined
      ? locale === 'ru'
        ? `Всего ${count}`
        : `Total ${count}`
      : locale === 'ru'
        ? `${position} из ${count}`
        : `${position} of ${count}`;

  return (
    <Box lang={locale} data-testid="position-strip" sx={{ minWidth: 0, textAlign: 'center' }}>
      <Typography component="span" variant="body2" data-testid="position-label" sx={{ overflowWrap: 'anywhere' }}>
        {label}
      </Typography>
      {count <= 24 && (
        <Box
          aria-hidden="true"
          data-testid="position-track"
          sx={{
            display: 'grid',
            gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))`,
            placeItems: 'center',
            height: 8,
            maxWidth: count * 14,
            marginInline: 'auto',
            '& > span': {
              width: 4,
              maxWidth: '80%',
              height: 4,
              borderRadius: '50%',
              bgcolor: 'text.secondary',
              '@media (forced-colors: active)': { forcedColorAdjust: 'none', bgcolor: 'CanvasText' },
            },
            '& > [data-current]': {
              width: 8,
              height: 8,
              bgcolor: 'primary.main',
              '@media (forced-colors: active)': { bgcolor: 'Highlight' },
            },
          }}
        >
          {Array.from({ length: count }, (_, index) => (
            <span key={index} data-current={index + 1 === position || undefined} />
          ))}
        </Box>
      )}
    </Box>
  );
}
