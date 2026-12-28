'use client';

import { useId, useState } from 'react';
import { iconFocusRingProps } from '@omnitron-dev/prism/theme';
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Box,
  ButtonBase,
  SvgIcon,
  Typography,
} from '@omnitron-dev/prism/ui';

const topics = [
  { en: 'Play', ru: 'Игры', path: 'M5 6h14l2 13-5-4H8l-5 4zM7 10h4m-2-2v4m6-1h.1m2-2h.1' },
  { en: 'Study', ru: 'Язык', path: 'M12 6Q8 3 3 5v14q5-2 9 1 4-3 9-1V5q-5-2-9 1v14' },
  { en: 'City', ru: 'Город', path: 'M4 20V4h10v16m0-12h6v12H4M8 8h2m-2 4h2m-2 4h2' },
  { en: 'Sport', ru: 'Спорт', path: 'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0m9-9v18M3 12h18M6 6q6 6 0 12M18 6q-6 6 0 12' },
  { en: 'Trips', ru: 'Туры', path: 'M3 7h18v13H3zM9 7V4h6v3M7 7v13M17 7v13' },
  { en: 'Art', ru: 'Арт', path: 'M4 16 17 3l4 4L8 20l-5 1zM14 6l4 4M4 16l4 4' },
] as const;

const fontFamily = 'Manrope, system-ui, sans-serif';
const { sx: focusRing, ...focusEvents } = iconFocusRingProps();

function FocusIcon({ path, testId }: { path: string; testId: string }) {
  return (
    <Box
      component="span"
      aria-hidden="true"
      data-prism-focus-icon
      data-testid={testId}
      sx={{ display: 'grid', placeItems: 'center', width: 24, height: 24, flexShrink: 0 }}
    >
      <SvgIcon sx={{ fontSize: 20 }}>
        <path
          d={path}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.8}
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      </SvgIcon>
    </Box>
  );
}

export function CompactControls({ locale = 'ru' }: { locale?: 'en' | 'ru' }) {
  const id = useId();
  const [selected, setSelected] = useState<string[]>([]);
  const title = locale === 'ru' ? 'Темы' : 'Topics';

  return (
    <Box lang={locale} sx={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 1, fontFamily }}>
      <Accordion>
        <AccordionSummary
          id={`${id}-heading`}
          aria-controls={`${id}-details`}
          data-testid="compact-summary"
          expandIcon={<FocusIcon path="m6 9 6 6 6-6" testId="compact-summary-icon" />}
          {...focusEvents}
          sx={[focusRing, { fontFamily }]}
        >
          {title}
        </AccordionSummary>
        <AccordionDetails>
          {locale === 'ru' ? 'Выберите одну или несколько тем.' : 'Choose one or more topics.'}
        </AccordionDetails>
      </Accordion>
      <Box
        role="group"
        aria-label={title}
        data-testid="compact-actions"
        sx={{ display: 'grid', gridTemplateColumns: 'repeat(6, minmax(0, 1fr))' }}
      >
        {topics.map((topic, index) => (
          <ButtonBase
            key={topic.en}
            type="button"
            data-testid={`compact-action-${index}`}
            aria-pressed={selected.includes(topic.en)}
            onClick={() =>
              setSelected((keys) =>
                keys.includes(topic.en) ? keys.filter((item) => item !== topic.en) : [...keys, topic.en]
              )
            }
            {...focusEvents}
            sx={[
              focusRing,
              {
                flexDirection: 'column',
                minWidth: 0,
                paddingBlock: '6px',
                gap: '4px',
                '&[aria-pressed="true"]': {
                  bgcolor: 'action.selected',
                  '&::after': {
                    content: '""',
                    position: 'absolute',
                    insetInline: '8px',
                    bottom: 2,
                    borderBottom: '2px solid currentColor',
                  },
                },
              },
            ]}
          >
            <FocusIcon path={topic.path} testId={`compact-icon-${index}`} />
            <Typography
              component="span"
              variant="caption"
              noWrap
              data-testid={`compact-label-${index}`}
              sx={{
                fontFamily,
                fontSize: '0.6875rem',
                lineHeight: 1.5,
                paddingInline: '1px',
                width: '100%',
                minWidth: 0,
                boxSizing: 'border-box',
              }}
            >
              {topic[locale]}
            </Typography>
          </ButtonBase>
        ))}
      </Box>
    </Box>
  );
}
