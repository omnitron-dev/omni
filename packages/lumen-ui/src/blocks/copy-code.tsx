import React from 'react';
import { useCopyToClipboard, useIsClient } from '@omnitron-dev/prism/core';
import { CheckIcon, CopyIcon, ErrorIcon } from '@omnitron-dev/prism/icons';
import { Box, IconButton, Tooltip } from '@omnitron-dev/prism/ui';
import { useLumenLocale } from '../hydration/context.js';

export interface CodeCopyLabels {
  copy?: string;
  copied?: string;
  copyFailed?: string;
}

const messages: Record<string, Required<CodeCopyLabels>> = {
  en: { copy: 'Copy code', copied: 'Code copied',
    copyFailed: 'Copy failed. Select the code and copy it manually.' },
  ru: { copy: 'Скопировать код', copied: 'Код скопирован',
    copyFailed: 'Не удалось скопировать код. Выделите его и скопируйте вручную.' },
  uk: { copy: 'Скопіювати код', copied: 'Код скопійовано',
    copyFailed: 'Не вдалося скопіювати код. Виділіть його та скопіюйте вручну.' },
  de: { copy: 'Code kopieren', copied: 'Code kopiert',
    copyFailed: 'Kopieren fehlgeschlagen. Markieren Sie den Code und kopieren Sie ihn manuell.' },
  es: { copy: 'Copiar código', copied: 'Código copiado',
    copyFailed: 'No se pudo copiar el código. Selecciónalo y cópialo manualmente.' },
  fr: { copy: 'Copier le code', copied: 'Code copié',
    copyFailed: 'Impossible de copier le code. Sélectionnez-le et copiez-le manuellement.' },
  ja: { copy: 'コードをコピー', copied: 'コードをコピーしました',
    copyFailed: 'コピーできませんでした。コードを選択して手動でコピーしてください。' },
  zh: { copy: '复制代码', copied: '代码已复制',
    copyFailed: '复制失败。请选中代码并手动复制。' },
};

export function getCodeCopyLabels(locale: string, overrides?: CodeCopyLabels): Required<CodeCopyLabels> {
  const language = new Intl.Locale(locale).language;
  const defaults = Object.hasOwn(messages, language) ? messages[language] : messages.en;
  return {
    copy: overrides?.copy ?? defaults.copy,
    copied: overrides?.copied ?? defaults.copied,
    copyFailed: overrides?.copyFailed ?? defaults.copyFailed,
  };
}

const hiddenStatus = {
  position: 'absolute', width: '1px', height: '1px', p: 0, m: '-1px',
  overflow: 'hidden', clip: 'rect(0, 0, 0, 0)', whiteSpace: 'nowrap', border: 0,
} as const;

export interface CopyCodeProps {
  code: string;
  labels?: CodeCopyLabels;
  locale?: string;
  /** A static layout can leave this control to the page's LumenShell. */
  staticSlot?: boolean;
}

/** Copy the original source independently of syntax highlighting and selection. */
export function CopyCode({ code, labels, locale, staticSlot }: CopyCodeProps): React.JSX.Element | null {
  const interactive = useIsClient();
  const text = getCodeCopyLabels(useLumenLocale(locale), labels);
  const { state, copy, reset } = useCopyToClipboard();
  React.useEffect(reset, [code, reset]);
  if (!code) return null;
  if (!interactive) return staticSlot
    ? <span key="static" data-lumen-copy-slot="" data-locale={locale} data-copy={labels?.copy}
      data-copied={labels?.copied} data-failed={labels?.copyFailed} />
    : null;

  const message = state === 'success' ? text.copied : state === 'error' ? text.copyFailed : '';
  const Icon = state === 'success' ? CheckIcon : state === 'error' ? ErrorIcon : CopyIcon;
  return <span className="lumen-code-copy" data-state={state} data-pagefind-ignore=""
    style={{ display: 'inline-flex', flexShrink: 0, verticalAlign: 'middle', userSelect: 'none' }}>
    <Tooltip title={message || text.copy}>
      <IconButton type="button" size="small" aria-label={text.copy} onClick={() => { void copy(code); }}
        color={state === 'error' ? 'error' : state === 'success' ? 'success' : 'default'}
        sx={theme => ({ width: 32, height: 32, displayPrint: 'none',
          ...(state === 'idle' && { color: `var(--lumen-muted, ${(theme.vars ?? theme).palette.action.active})` }),
          '&.Mui-focusVisible, &:focus-visible': { outline: '2px solid currentColor', outlineOffset: 2 } })}>
        {/* The button owns hover across icon swaps, including after Escape. */}
        <Icon sx={{ fontSize: 18, pointerEvents: 'none' }} />
      </IconButton>
    </Tooltip>
    <Box component="span" role="status" aria-live="polite" aria-atomic="true" sx={hiddenStatus}>{message}</Box>
  </span>;
}
