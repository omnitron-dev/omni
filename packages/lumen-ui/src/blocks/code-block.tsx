import React from 'react';
import clsx from 'clsx';
import { Box } from '@omnitron-dev/prism/ui';
import { syntaxHighlightStyles } from '@omnitron-dev/prism/theme';
import { useIntersectionObserver } from '@omnitron-dev/prism/hooks';
import type { HighlightedSource } from '@omnitron-dev/lumen-ast/highlight';
import { CopyCode, type CodeCopyLabels } from './copy-code.js';

export interface CodeBlockProps {
  code?: string;
  language?: string;
  locale?: string;
  /** Show the copy action after hydration for nonempty source. Defaults to true. */
  copyable?: boolean;
  className?: string;
  labels?: CodeCopyLabels & { highlightUnavailable?: string };
}

function renderSource(code: string, source?: HighlightedSource): React.ReactNode {
  if (!source?.highlighted) return code;
  // Shiki bounds its work on long inputs. Keep the remaining literal lines
  // in one text node, including the original UTF-16 units and line endings.
  let end = source.lines.length;
  let tail = code.length;
  while (end > 0) {
    const line = source.lines[end - 1]!;
    const token = line.tokens[0];
    if (!token || line.tokens.length !== 1 || (token.style && Object.keys(token.style).length)) break;
    tail -= token.content.length + line.ending.length;
    end--;
  }
  return <>{source.lines.slice(0, end).map((line, lineIndex) => <React.Fragment key={lineIndex}>
    {line.tokens.map((token, tokenIndex) => <span key={tokenIndex} style={token.style}>{token.content}</span>)}{line.ending}
  </React.Fragment>)}{code.slice(tail)}</>;
}

/** Literal SSR source, progressively highlighted with one lazily loaded grammar. */
export function CodeBlock({ code = '', language = 'ts', locale, copyable = true, className, labels }: CodeBlockProps): React.JSX.Element {
  const { ref, isIntersecting } = useIntersectionObserver({ triggerOnce: true });
  const [result, setResult] = React.useState<{
    code: string; language: string; source?: HighlightedSource; failed?: boolean;
  }>();
  React.useEffect(() => {
    if (!code || !isIntersecting) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    void import('@omnitron-dev/lumen-ast/highlight')
      .then(async ({ highlightCode }) => {
        if (signal.aborted) return;
        const source = await highlightCode(code, language, { signal });
        if (!signal.aborted) setResult({ code, language, source });
      })
      .catch(() => { if (!signal.aborted) setResult({ code, language, failed: true }); });
    return () => controller.abort();
  }, [code, language, isIntersecting]);
  const active = result?.code === code && result.language === language ? result : undefined;
  const source = active?.source;
  const highlighted = source?.highlighted;
  const content = React.useMemo(() => renderSource(code, source), [code, source]);
  return <Box className="lumen-code-frame" sx={{
    position: 'relative', minWidth: 0, maxWidth: '100%', border: 1, borderColor: 'divider', borderRadius: 1, bgcolor: 'background.neutral',
  }}>
    <Box sx={theme => ({ height: 40, display: 'flex', alignItems: 'center', pl: 2, pr: '4px', gap: 1,
      color: `var(--lumen-muted, ${(theme.vars ?? theme).palette.text.secondary})`,
      fontSize: '0.75rem', fontFamily: 'var(--lumen-font-mono, ui-monospace, monospace)' })}>
      <Box component="span" title={language} sx={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{language}</Box>
      {copyable && code && <CopyCode staticSlot code={code} labels={labels} locale={locale} />}
    </Box>
    <Box component="pre" ref={ref} tabIndex={code ? 0 : undefined}
      className={clsx(`lumen-code-block language-${language}`, className)}
      data-highlight={active?.failed ? 'error' : highlighted ? 'ready' : source || !code ? 'plain' : isIntersecting ? 'loading' : 'idle'}
      sx={theme => ({
        m: 0, boxSizing: 'border-box', maxWidth: '100%', overflow: 'auto',
        '&.lumen-code-block': { p: 2, border: 0, borderRadius: 'inherit' },
        fontFamily: 'var(--lumen-font-mono, ui-monospace, monospace)', fontSize: 'var(--lumen-code-font-size, 0.875rem)', lineHeight: 1.65,
        bgcolor: 'transparent',
        '& > code': { font: 'inherit', background: 'transparent', padding: 0, border: 0 },
        '& > code span[style]': syntaxHighlightStyles(theme),
      })}>
      <code className={clsx(highlighted && 'shiki', `language-${language}`)}>{content}</code>
    </Box>
    {active?.failed && <Box component="span" role="status" sx={theme => ({ display: 'block', fontSize: '0.75rem', mt: 0.5,
      color: `var(--lumen-muted, ${(theme.vars ?? theme).palette.text.secondary})` })}>
      {labels?.highlightUnavailable ?? 'Syntax highlighting is unavailable. The complete source is still shown.'}
    </Box>}
  </Box>;
}
