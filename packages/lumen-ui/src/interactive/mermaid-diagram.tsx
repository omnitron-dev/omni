import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { renderDiagramSvg } from '@omnitron-dev/lumen-ast/diagrams';
import { diagramMediaStyle, useDiagramFontRevision } from '@omnitron-dev/prism/components/doc-layout';
import { Button } from '@omnitron-dev/prism/ui';
import { useTheme } from '@mui/material/styles';
import { CopyCode } from '../blocks/copy-code.js';
import { useLumen, useLumenLocale } from '../hydration/context.js';
import { getLumenDiagramMessages, type LumenDiagramMessages } from './diagram-messages.js';

export interface MermaidDiagramProps {
  code: string;
  locale?: string;
  messages?: Partial<LumenDiagramMessages>;
}

type DiagramState = { status: 'loading' } | { status: 'ready'; code: string; markup: { __html: string } } | { status: 'error'; message: string };

/** Uses the actual Mermaid engine; invalid diagrams retain their source and error. */
export function MermaidDiagram({ code, locale, messages }: MermaidDiagramProps): React.JSX.Element {
  const { theme } = useLumen();
  const text = getLumenDiagramMessages(useLumenLocale(locale), messages);
  const { palette, typography } = useTheme();
  const fontRevision = useDiagramFontRevision(typography.fontFamily ?? 'system-ui, sans-serif');
  const viewport = useRef<HTMLDivElement>(null);
  const rendering = useRef(0);
  const [fit, setFit] = useState(false);
  const [wide, setWide] = useState(false);
  const id = `lumen-mermaid-${useId().replace(/[^A-Za-z0-9_-]/g, '')}`;
  const [state, setState] = useState<DiagramState>({ status: 'loading' });
  useEffect(() => {
    const abort = new AbortController();
    // Keep the scrollport and focus while remeasuring the same diagram.
    // Mermaid removes any mounted SVG matching its render ID.
    setState(previous => previous.status === 'ready' && previous.code === code ? previous : { status: 'loading' });
    void renderDiagramSvg(code, `${id}-${++rendering.current}`, {
      theme: theme === 'dark' ? 'dark' : 'light', signal: abort.signal,
      colors: { surface: palette.background.paper, foreground: palette.text.primary, muted: palette.text.secondary, accent: palette.primary.main, border: palette.text.secondary },
      fontFamily: typography.fontFamily,
    })
      .then(svg => { if (!abort.signal.aborted) setState({ status: 'ready', code, markup: { __html: svg } }); })
      .catch(error => { if (!abort.signal.aborted) setState({ status: 'error', message: error instanceof Error ? error.message : '' }); });
    return () => abort.abort();
  }, [code, id, theme, palette, typography.fontFamily, fontRevision]);

  useLayoutEffect(() => {
    // Preserve Mermaid's coordinate origin and all nested viewports.
    const port = viewport.current;
    const svg = port?.querySelector<SVGSVGElement>(':scope > svg');
    if (!port || !svg) return undefined;
    const viewBox = svg.getAttribute('viewBox');
    const readable = diagramMediaStyle(viewBox);
    if (!readable) return undefined;
    const measure = () => {
      Object.assign(svg.style, readable);
      const overflow = port.scrollWidth > port.clientWidth;
      if (fit && overflow) Object.assign(svg.style, diagramMediaStyle(viewBox, true));
      setWide(overflow);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(port);
    return () => observer.disconnect();
  }, [state, fit]);

  return <>
    {state.status === 'loading' && <p role="status">{text.loading}</p>}
    {state.status === 'error' && <p role="alert">{text.unavailable}{state.message && ` — ${state.message}`}</p>}
    {state.status === 'ready' && wide && <Button type="button" className="lumen-diagram-fit" aria-controls={id}
      size="small" variant="outlined" sx={{ mb: 1, scrollMarginBlockStart: '1rem' }}
      onClick={() => setFit(value => !value)}>{fit ? text.readable : text.fit}</Button>}
    {state.status === 'ready' && <div ref={viewport} id={id} className="lumen-diagram-content" tabIndex={0} role="group"
      aria-label={text.diagram} style={{ overflowX: 'auto', minWidth: 0, maxWidth: '100%', scrollMarginBlockStart: '1rem' }}
      dangerouslySetInnerHTML={state.markup} />}
    <details open={state.status === 'error'} className="lumen-diagram-source" style={{ position: 'relative' }}>
      <summary style={{ minHeight: 40, boxSizing: 'border-box', paddingBlock: 8, paddingInlineEnd: 44 }}>{text.source}</summary>
      <span style={{ position: 'absolute', insetBlockStart: 4, insetInlineEnd: 4 }}>
        <CopyCode staticSlot code={code} locale={locale} />
      </span>
      <pre className="lumen-code-block" tabIndex={0}><code>{code}</code></pre>
    </details>
  </>;
}
