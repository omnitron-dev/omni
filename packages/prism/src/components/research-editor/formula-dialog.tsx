'use client';

import { useRef, useState, useCallback } from 'react';
import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, Typography } from '@mui/material';
import katex from 'katex';
import { MathInputSurface, type FormulaControl } from './math-input.js';
import type { ResearchMathOptions } from './math-node.js';
import type { FormulaTarget } from './formula-transaction.js';
import type { DraftStatus } from './draft-journal.js';

export const formulaLabels = {
  displayMath: 'Display equation',
  insertFormula: 'Insert equation',
  editFormula: 'Edit equation',
  previewFormula: 'Equation preview',
  formulaTemplates: 'Templates',
  formulaSymbols: 'Symbols',
  formulaEmpty: 'Enter a formula or choose a template.',
  formulaInvalid: 'Check the LaTeX syntax and fill in all placeholders.',
  formulaInline: 'An inline equation needs a single line.',
  formulaLarge: 'The formula exceeds the configured input limit.',
  formulaBoundary:
    'The formula cannot be placed here without changing adjacent content. Try a different position or expression.',
  formulaShortcut: 'Ctrl/⌘ + Enter applies the equation. Escape cancels.',
  formulaWaiting: 'Waiting for the article editor. Your draft will stay open.',
  formulaWriting: 'Saving the equation draft on this device…',
  formulaSaved: 'Equation draft saved on this device.',
  formulaStorageError: 'This device could not save the latest equation. Copy your input before closing.',
  formulaFraction: 'Fraction',
  formulaRoot: 'Square root',
  formulaPower: 'Power',
  formulaIndex: 'Subscript',
  formulaSum: 'Sum',
  formulaProduct: 'Product',
  formulaIntegral: 'Integral',
  formulaLimit: 'Limit',
  formulaMatrix: 'Matrix',
  formulaCases: 'Cases',
  formulaPi: 'Pi',
  formulaAlpha: 'Alpha',
  formulaBeta: 'Beta',
  formulaTheta: 'Theta',
  formulaLambda: 'Lambda',
  formulaDelta: 'Delta',
  formulaInfinity: 'Infinity',
  formulaPartial: 'Partial derivative',
  formulaPlusMinus: 'Plus or minus',
  formulaTimes: 'Times',
  formulaNotEqual: 'Not equal',
  formulaLessEqual: 'Less than or equal',
  formulaGreaterEqual: 'Greater than or equal',
  formulaEquivalent: 'Equivalent',
  formulaMember: 'Element of',
  formulaReal: 'Real numbers',
};
type Labels = typeof formulaLabels & { apply: string; cancel: string; inlineMath: string; stale: string };
type Token = [keyof typeof formulaLabels, string, string, string?, string?];
const templates: Token[] = [
  ['formulaFraction', 'a⁄b', '\\frac{', 'a', '}{b}'],
  ['formulaRoot', '√x', '\\sqrt{', 'x', '}'],
  ['formulaPower', 'x²', '{', 'x', '}^{2}'],
  ['formulaIndex', 'xᵢ', '{', 'x', '}_{i}'],
  ['formulaSum', '∑', '\\sum_{i=1}^{n} ', 'a_i'],
  ['formulaProduct', '∏', '\\prod_{i=1}^{n} ', 'a_i'],
  ['formulaIntegral', '∫', '\\int_{0}^{1} ', 'f(x)', '\\,dx'],
  ['formulaLimit', 'lim', '\\lim_{x\\to 0} ', 'f(x)'],
  ['formulaMatrix', '(aᵢⱼ)', '\\begin{pmatrix}', 'a', '&b\\\\c&d\\end{pmatrix}'],
  ['formulaCases', '{…', '\\begin{cases}', 'x', '&x\\ge 0\\\\-x&x<0\\end{cases}'],
];
const symbols: Token[] = [
  ['formulaPi', 'π', '\\pi{}'],
  ['formulaAlpha', 'α', '\\alpha{}'],
  ['formulaBeta', 'β', '\\beta{}'],
  ['formulaTheta', 'θ', '\\theta{}'],
  ['formulaLambda', 'λ', '\\lambda{}'],
  ['formulaDelta', 'Δ', '\\Delta{}'],
  ['formulaInfinity', '∞', '\\infty{}'],
  ['formulaPartial', '∂', '\\partial{}'],
  ['formulaPlusMinus', '±', '\\pm{}'],
  ['formulaTimes', '×', '\\times{}'],
  ['formulaNotEqual', '≠', '\\ne{}'],
  ['formulaLessEqual', '≤', '\\le{}'],
  ['formulaGreaterEqual', '≥', '\\ge{}'],
  ['formulaEquivalent', '≡', '\\equiv{}'],
  ['formulaMember', '∈', '\\in{}'],
  ['formulaReal', 'ℝ', '\\mathbb{R}'],
];

function validate(tex: string, display: boolean, max: number, element?: HTMLElement) {
  if (!tex.trim()) return 'formulaEmpty';
  if (tex.length > max) return 'formulaLarge';
  if (!display && /[\r\n]/.test(tex)) return 'formulaInline';
  if (/\\placeholder\b|\0/.test(tex)) return 'formulaInvalid';
  let rejected = false;
  const options = {
    displayMode: display,
    trust: () => {
      rejected = true;
      return false;
    },
    strict: 'error' as const,
    throwOnError: true,
    maxExpand: 1000,
    maxSize: 20,
  };
  try {
    if (element) katex.render(tex, element, options);
    else katex.renderToString(tex, options);
    if (rejected) {
      element?.replaceChildren();
      return 'formulaInvalid';
    }
    return undefined;
  } catch {
    return 'formulaInvalid';
  }
}

export function FormulaDialog({
  target,
  value,
  onChange,
  storage,
  math,
  labels,
  stale,
  pending = false,
  onCancel,
  onApply,
}: {
  target: FormulaTarget;
  value: string;
  onChange: (value: string) => boolean;
  storage?: DraftStatus;
  math?: ResearchMathOptions;
  labels: Labels;
  stale: boolean;
  pending?: boolean;
  onCancel: () => void;
  onApply: (value: string) => boolean;
}) {
  const [error, setError] = useState<ReturnType<typeof validate>>();
  const [rejected, setRejected] = useState(false);
  const control = useRef<FormulaControl>(null);
  const limit = math?.maxLength ?? 65536;
  const { display } = target;
  const preview = useCallback(
    (root: HTMLDivElement | null) => {
      if (!root) return;
      root.replaceChildren();
      setError(validate(value, display, limit, root));
    },
    [value, display, limit]
  );
  function apply() {
    if (stale || pending) return;
    const current = control.current?.read() ?? value;
    const problem = validate(current, display, limit);
    if (current !== value && !onChange(current)) return;
    if (problem) {
      setError(problem);
      return;
    }
    if (!onApply(current)) setRejected(true);
  }
  function group(title: string, tokens: Token[]) {
    return (
      <Stack
        role="toolbar"
        aria-label={title}
        direction="row"
        useFlexGap
        sx={{ gap: 0.5, flexWrap: 'wrap' }}
        onKeyDown={(event) => {
          const controls = Array.from(event.currentTarget.querySelectorAll('button'));
          const at = controls.indexOf(event.target as HTMLButtonElement);
          if (at < 0) return;
          const destination =
            event.key === 'ArrowLeft'
              ? at - 1
              : event.key === 'ArrowRight'
                ? at + 1
                : event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? controls.length - 1
                    : undefined;
          if (destination === undefined) return;
          event.preventDefault();
          controls[(destination + controls.length) % controls.length]!.focus();
        }}
      >
        {tokens.map(([key, symbol, before, seed = '', after = ''], index) => (
          <Button
            key={key}
            tabIndex={index === 0 ? 0 : -1}
            title={labels[key]}
            aria-label={labels[key]}
            type="button"
            size="small"
            disabled={stale}
            variant="outlined"
            sx={{
              px: 0.8,
              minWidth: 36,
              minHeight: 36,
              fontSize: '1rem',
              fontFamily: 'serif',
              textTransform: 'none',
              color: 'text.primary',
              borderColor: 'divider',
            }}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => control.current?.insert(before, seed, after)}
          >
            {symbol}
          </Button>
        ))}
      </Stack>
    );
  }
  return (
    <Dialog
      open
      fullWidth
      maxWidth="sm"
      onClose={(_, reason) => {
        if (reason === 'escapeKeyDown') onCancel();
      }}
      onKeyDownCapture={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          event.stopPropagation();
          apply();
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <DialogTitle>{target.editing ? labels.editFormula : labels.insertFormula}</DialogTitle>
      <DialogContent>
        <Stack spacing={1.25}>
          <Typography variant="subtitle2">{display ? labels.displayMath : labels.inlineMath}</Typography>
          {group(labels.formulaTemplates, templates)}
          {group(labels.formulaSymbols, symbols)}
          <MathInputSurface
            {...math}
            autoFocus
            value={value}
            display={display}
            readOnly={stale}
            control={control}
            onChange={(text) => {
              if (!onChange(text)) return false;
              setRejected(false);
              return true;
            }}
          />
          <Typography variant="caption">{labels.previewFormula}</Typography>
          <Box
            role="math"
            aria-label={labels.previewFormula}
            ref={preview}
            sx={{
              minHeight: 56,
              p: 1.5,
              textAlign: 'center',
              overflowX: 'auto',
              bgcolor: 'action.hover',
              borderRadius: 1,
              '& .katex-display': { m: 0 },
            }}
          />
          {stale ? (
            <Typography color="error" role="alert">
              {labels.stale}
            </Typography>
          ) : pending ? (
            <Typography role="status">{labels.formulaWaiting}</Typography>
          ) : rejected ? (
            <Typography color="error" role="alert">
              {labels.formulaBoundary}
            </Typography>
          ) : (
            error && (
              <Typography
                role={error === 'formulaEmpty' ? 'status' : 'alert'}
                color={error === 'formulaEmpty' ? 'text.secondary' : 'error'}
              >
                {labels[error]}
              </Typography>
            )
          )}
          <Typography variant="caption" color="text.secondary">
            {labels.formulaShortcut}
          </Typography>
          {storage === 'error' ? (
            <Typography variant="caption" color="error" role="alert">
              {labels.formulaStorageError}
            </Typography>
          ) : (
            (storage === 'writing' || storage === 'saved') && (
              <Typography variant="caption" color="text.secondary">
                {storage === 'writing' ? labels.formulaWriting : labels.formulaSaved}
              </Typography>
            )
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button type="button" onClick={onCancel}>
          {labels.cancel}
        </Button>
        <Button type="button" variant="contained" disabled={stale || pending || !!error || rejected} onClick={apply}>
          {labels.apply}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
