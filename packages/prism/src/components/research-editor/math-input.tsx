'use client';

import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import TextField from '@mui/material/TextField';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import { KeyboardIcon as KeyboardOutlined } from '../../icons/controls.js';
import { CheckIcon as Check } from '../../icons/controls.js';
import GlobalStyles from '@mui/material/GlobalStyles';
import { useTheme } from '@mui/material/styles';
import type { MathfieldElement, MathfieldOptions, MoveOutEvent } from 'mathlive';
import { sanitizeMathMarkup } from './math-markup.js';

export const defaultMathInputLabels = {
  field: 'Equation',
  source: 'LaTeX source',
  keyboard: 'Math keyboard',
  done: 'Return to document',
  loading: 'Loading equation editor…',
  unavailable: 'Visual input unavailable. LaTeX editing is available.',
  syntax: 'Check the LaTeX syntax. The source is retained.',
  limit: 'Equation exceeds the configured limit.',
};
export type MathInputLabels = typeof defaultMathInputLabels;
export type MathExit = MoveOutEvent['direction'];
export interface MathInputProps {
  value: string;
  /** Synchronous admission: return false to reject an edit and restore the accepted value. */
  onChange: (latex: string) => boolean | void;
  onExit?: (direction: MathExit) => void;
  onHistory?: (redo: boolean) => void;
  readOnly?: boolean;
  locale?: string;
  autoFocus?: boolean;
  entry?: 'start' | 'end';
  display?: boolean;
  maxLength?: number;
  labels?: Partial<MathInputLabels>;
  /** Initial host-owned input configuration (remount to replace); expressions never supply executable options. */
  options?: Partial<Pick<MathfieldOptions, 'macros' | 'inlineShortcuts' | 'keybindings' | 'mathVirtualKeyboardPolicy'>>;
}
let runtime: Promise<typeof import('mathlive')> | undefined;
// MathLive has one document-wide keyboard; only its current owner may close it.
let keyboardOwner: MathfieldElement | undefined;
function loadMathLive() {
  return (runtime ??= import('mathlive')
    .then((module) => {
      // Fonts are packaged by the host bundler. Never contact a CDN or load sounds.
      module.MathfieldElement.createHTML = sanitizeMathMarkup;
      module.MathfieldElement.fontsDirectory = null;
      module.MathfieldElement.soundsDirectory = null;
      return module;
    })
    .catch((error: unknown) => {
      runtime = undefined;
      throw error;
    }));
}

/** Controlled, local-only scientific input. Does not evaluate or certify mathematics. */
export function MathInput(props: MathInputProps) {
  return <MathInputSurface {...props} />;
}

/** Internal dialog controls. Read the live field before a deferred input event
 * and keep template insertion in whichever surface the author last used. */
export interface FormulaControl {
  read(): string;
  insert(before: string, seed: string, after: string): void;
}
export function MathInputSurface(props: MathInputProps & { control?: Ref<FormulaControl> }) {
  const labels = { ...defaultMathInputLabels, ...props.labels };
  const theme = useTheme();
  const host = useRef<HTMLSpanElement>(null),
    field = useRef<MathfieldElement | undefined>(undefined);
  const observedValue = useRef('');
  const editingSource = useRef(false);
  const sourceActive = useRef(false);
  const sourceElement = useRef<HTMLTextAreaElement>(null);
  const pending = useRef<[number, number] | undefined>(undefined);
  const latest = useRef(props);
  latest.current = props;
  const [ready, setReady] = useState(false),
    [failed, setFailed] = useState(false);
  const [source, setSource] = useState(false),
    [issue, setIssue] = useState<'syntax' | 'limit'>();
  function accept(value: string) {
    const p = latest.current;
    if (p.readOnly || value.length > (p.maxLength ?? 65536) || p.onChange(value) === false) {
      if (!p.readOnly) setIssue('limit');
      return false;
    }
    return true;
  }
  const publishField = useCallback(() => {
    const mf = field.current;
    if (!mf) return;
    const value = mf.value;
    if (value === observedValue.current) return;
    observedValue.current = value;
    if (accept(value)) setIssue(mf.errors.length ? 'syntax' : undefined);
    else {
      mf.setValue(latest.current.value, { silenceNotifications: true });
      observedValue.current = mf.value;
    }
  }, []);
  useImperativeHandle(
    props.control,
    () => ({
      read() {
        const mf = field.current;
        return mf && !sourceActive.current && mf.value !== observedValue.current ? mf.value : latest.current.value;
      },
      insert(before, seed, after) {
        if (latest.current.readOnly) return;
        const mf = field.current;
        if (mf && !sourceActive.current) {
          const chosen = seed && !mf.selectionIsCollapsed ? mf.getValue(mf.selection) : seed;
          mf.insert(before + chosen + after, { format: 'latex', focus: true, selectionMode: 'after' });
          publishField();
          return;
        }
        const text = sourceElement.current;
        if (!text) return;
        const { selectionStart: a, selectionEnd: b, value } = text;
        const chosen = seed && b > a ? value.slice(a, b) : seed;
        const input = value.slice(0, a) + before + chosen + after + value.slice(b);
        if (input === value || !accept(input)) return;
        editingSource.current = true;
        setIssue(undefined);
        const start = a + before.length;
        pending.current = [start, start + chosen.length];
      },
    }),
    [publishField]
  );
  useLayoutEffect(() => {
    if (!pending.current || !sourceElement.current) return;
    sourceElement.current.focus();
    sourceElement.current.setSelectionRange(...pending.current);
    pending.current = undefined;
  }, [props.value]);
  const leave = useCallback(
    (direction: MathExit) => {
      // MathLive schedules its input notification and can be unmounted before it fires.
      publishField();
      latest.current.onExit?.(direction);
    },
    [publishField]
  );
  useEffect(() => {
    let cancelled = false;
    let dispose: (() => void) | undefined;
    void loadMathLive()
      .then(({ MathfieldElement }) => {
        if (cancelled || !host.current) return;
        const p = latest.current;
        if (p.locale) MathfieldElement.locale = p.locale;
        const mf = new MathfieldElement({
          defaultMode: p.display ? 'math' : 'inline-math',
          mathVirtualKeyboardPolicy: 'manual',
          ...p.options,
        });
        field.current = mf;
        mf.smartFence = false;
        mf.removeExtraneousParentheses = false;
        mf.readOnly = !!p.readOnly;
        mf.setAttribute('aria-label', p.labels?.field ?? defaultMathInputLabels.field);
        mf.setValue(p.value, { silenceNotifications: true });
        const claimKeyboard = () => {
          if (latest.current.control) sourceActive.current = false;
          keyboardOwner = mf;
        };
        mf.addEventListener('focusin', claimKeyboard, true);
        const input = (event: Event) => {
          event.stopPropagation();
          publishField();
        };
        const move = (event: CustomEvent<MoveOutEvent>) => {
          if (!latest.current.onExit) return;
          event.preventDefault();
          leave(event.detail.direction);
        };
        const key = (event: KeyboardEvent) => {
          if (event.isComposing) return;
          const currentProps = latest.current;
          if (
            currentProps.onHistory &&
            (event.metaKey || event.ctrlKey) &&
            ['z', 'y'].includes(event.key.toLowerCase())
          ) {
            event.preventDefault();
            event.stopImmediatePropagation();
            publishField();
            currentProps.onHistory(event.shiftKey || event.key.toLowerCase() === 'y');
          } else if (currentProps.onExit && (event.key === 'Escape' || (event.key === 'Enter' && !event.shiftKey))) {
            // Let MathLive complete a command or navigate a matrix with Enter first.
            if (event.key === 'Enter' && mf.mode === 'latex') return;
            event.preventDefault();
            event.stopImmediatePropagation();
            leave('forward');
          }
        };
        const stop = (event: Event) => {
          event.stopPropagation();
          if (event.type === 'keyup' && !(event as KeyboardEvent).isComposing) publishField();
          if (event.type === 'beforeinput' && latest.current.onHistory) {
            const type = (event as InputEvent).inputType;
            if (type === 'historyUndo' || type === 'historyRedo') {
              event.preventDefault();
              publishField();
              latest.current.onHistory(type === 'historyRedo');
            }
          }
        };
        for (const name of ['keydown', 'keyup', 'keypress', 'beforeinput', 'paste', 'cut', 'copy'])
          mf.addEventListener(name, stop);
        mf.addEventListener('input', input);
        mf.addEventListener('focusout', publishField);
        mf.addEventListener('move-out', move);
        mf.addEventListener('keydown', key, true);
        dispose = () => {
          if (keyboardOwner === mf) {
            window.mathVirtualKeyboard.hide({ animate: false });
            keyboardOwner = undefined;
          }
          mf.removeEventListener('focusin', claimKeyboard, true);
          for (const name of ['keydown', 'keyup', 'keypress', 'beforeinput', 'paste', 'cut', 'copy'])
            mf.removeEventListener(name, stop);
          mf.removeEventListener('input', input);
          mf.removeEventListener('focusout', publishField);
          mf.removeEventListener('move-out', move);
          mf.removeEventListener('keydown', key, true);
          mf.remove();
          field.current = undefined;
        };
        host.current.replaceChildren(mf);
        // Preserve the host's exact TeX when MathLive normalizes it on mount.
        observedValue.current = mf.value;
        mf.menuItems = [];
        setReady(true);
        if (mf.errors.length) {
          setIssue('syntax');
          editingSource.current = true;
          setSource(true);
        } else if (p.autoFocus && !p.readOnly && !editingSource.current) {
          keyboardOwner = mf;
          mf.focus();
          mf.position = p.entry === 'start' ? 0 : -1;
        }
      })
      .catch(() => {
        dispose?.();
        if (!cancelled) {
          setFailed(true);
          setSource(true);
        }
      });
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, [leave, publishField]);
  useEffect(() => {
    const mf = field.current;
    if (!mf) return;
    mf.readOnly = !!props.readOnly;
    mf.setAttribute('aria-label', labels.field);
  }, [props.readOnly, labels.field]);
  useEffect(() => {
    const mf = field.current;
    if (!mf || props.value === observedValue.current) return;
    if (mf.value !== props.value) mf.setValue(props.value, { silenceNotifications: true });
    observedValue.current = mf.value;
  }, [props.value]);
  useEffect(() => {
    if (props.locale && ready)
      void loadMathLive().then(({ MathfieldElement }) => {
        MathfieldElement.locale = props.locale!;
      });
  }, [props.locale, ready]);
  return (
    <Box
      component="span"
      className="prism-math-input"
      sx={{
        color: 'text.primary',
        bgcolor: 'background.paper',
        borderColor: 'divider',
        '--prism-editor-accent': theme.palette.primary.main,
        '--prism-editor-radius': `${theme.shape.borderRadius}px`,
      }}
    >
      <GlobalStyles
        styles={{
          '.ML__keyboard': {
            '--keyboard-background': theme.palette.background.default,
            '--keycap-background': theme.palette.background.paper,
            '--keycap-text': theme.palette.text.primary,
            '--keycap-background-hover': theme.palette.action.hover,
            '--keycap-text-hover': theme.palette.text.primary,
            '--keyboard-accent-color': theme.palette.primary.main,
            '--keyboard-toolbar-background': theme.palette.background.paper,
            '--keyboard-toolbar-text': theme.palette.text.secondary,
            '--keyboard-toolbar-text-active': theme.palette.primary.main,
            '--keycap-primary-background': theme.palette.primary.main,
            '--keycap-primary-text': theme.palette.primary.contrastText,
            '--keycap-secondary-background': theme.palette.action.hover,
            '--keycap-secondary-text': theme.palette.text.primary,
            '--keycap-border': `1px solid ${theme.palette.divider}`,
            '--keycap-secondary-border': `1px solid ${theme.palette.divider}`,
            '--keyboard-zindex': theme.zIndex.modal + 1,
          },
        }}
      />
      {!ready && (
        <Box component="span" role="status" sx={{ typography: 'caption' }}>
          {failed ? labels.unavailable : labels.loading}
        </Box>
      )}
      <span ref={host} className="prism-math-input__field" />
      <Box component="span" className="prism-math-input__tools">
        {!props.control && (
          <Button
            type="button"
            size="small"
            aria-pressed={source}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setSource(!source)}
          >
            LaTeX
          </Button>
        )}
        <Tooltip title={labels.keyboard}>
          <span>
            <IconButton
              aria-label={labels.keyboard}
              type="button"
              size="small"
              disabled={!ready || props.readOnly}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                keyboardOwner = field.current;
                field.current?.focus();
                field.current?.executeCommand('toggleVirtualKeyboard');
              }}
            >
              <KeyboardOutlined fontSize="small" />
            </IconButton>
          </span>
        </Tooltip>
        {props.onExit && (
          <Tooltip title={labels.done}>
            <IconButton type="button" size="small" aria-label={labels.done} onClick={() => leave('forward')}>
              <Check fontSize="small" />
            </IconButton>
          </Tooltip>
        )}
      </Box>
      {(source || !ready || !!props.control) && (
        <TextField
          inputRef={sourceElement}
          onFocus={() => {
            if (props.control) sourceActive.current = true;
          }}
          fullWidth
          autoFocus={!ready && props.autoFocus}
          size="small"
          multiline
          maxRows={8}
          label={labels.source}
          value={props.value}
          onChange={(event) => {
            editingSource.current = true;
            setSource(true);
            if (accept(event.target.value)) setIssue(undefined);
          }}
          slotProps={{ input: { readOnly: props.readOnly }, htmlInput: { spellCheck: false } }}
          onKeyDown={(event) => {
            if (props.onExit && event.key === 'Escape') {
              event.stopPropagation();
              leave('forward');
            }
            if (props.onHistory && (event.ctrlKey || event.metaKey) && ['z', 'y'].includes(event.key.toLowerCase())) {
              event.preventDefault();
              event.stopPropagation();
              props.onHistory(event.shiftKey || event.key.toLowerCase() === 'y');
            }
          }}
          sx={{ flexBasis: '100%', mt: 1, '& textarea': { fontFamily: 'monospace' } }}
        />
      )}
      {issue && (
        <Box component="span" role="status" sx={{ typography: 'caption', color: 'text.secondary', flexBasis: '100%' }}>
          {labels[issue]}
        </Box>
      )}
    </Box>
  );
}
