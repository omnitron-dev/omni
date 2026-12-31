'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useTheme } from '@mui/material/styles';
import { runExclusive } from '@omnitron-dev/common';
import type { ResearchLabels } from './document.js';
import { researchLimits } from './limits.js';
import { diagramImage, diagramLabelPolicy } from './diagram-image.js';

// A renderer can measure or fetch resources before returning its SVG.
// For private messages admit only text nodes and plain directed edges.
// Unknown syntax stays source, without importing or invoking Mermaid.
function textFlowchart(source: string) {
  const [header, ...statements] = source.split(/[;\r\n]/).map(part => part.trim()).filter(Boolean);
  if (!/^(?:graph|flowchart)[ \t]+(?:TB|TD|BT|RL|LR)$/.test(header ?? '') || !statements.length) return false;
  const node = /^[a-zA-Z][a-zA-Z0-9_]*(?:\[[\p{L}\p{M}\p{N} .,()_+\-]{1,256}\])?$/u;
  let count = 0;
  return statements.every(line => line.split('-->').every(part => ++count <= 256 && node.test(part.trim())));
}

export function diagramSourceAllowed(source: string, engine: string) {
  return (
    engine === 'mermaid' && source.length <= researchLimits.block && !/^\s*---/m.test(source) && !/%%\s*\{/.test(source)
  );
}

type DiagramProps = {
  source: string;
  engine: string;
  labels: ResearchLabels;
  /** Admit only simple text flowcharts before any renderer can measure the message. */
  embeddedMedia?: 'inline' | 'text';
};

const sourceBlock = (source: string) => (
  <pre tabIndex={0} style={{ maxWidth: '100%', overflowX: 'auto' }}>{source}</pre>
);

/** Pass one complete block without its Markdown fences. Only Mermaid has a renderer. */
export function ResearchDiagram(props: DiagramProps) {
  if (props.engine !== 'mermaid') return sourceBlock(props.source);
  if (props.embeddedMedia === 'text' &&
    (!diagramSourceAllowed(props.source, props.engine) || !textFlowchart(props.source))) return sourceBlock(props.source);
  // Discard the old picture in the same commit as the new source, before effects run.
  return <MermaidDiagram key={props.source} {...props} />;
}

function MermaidDiagram({ source, engine, labels }: DiagramProps) {
  const id = `diagram-${useId().replace(/[^\w-]/g, '')}`;
  const container = useRef<HTMLDivElement>(null);
  const [picture, setPicture] = useState<ReturnType<typeof diagramImage>>();
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const theme = useTheme(),
    mode = theme.palette.mode;
  useEffect(() => {
    let cancelled = false;
    setState('loading');
    setPicture(undefined);
    const target = container.current;
    const run = async () => {
      if (cancelled || !target) return;
      if (!diagramSourceAllowed(source, engine)) {
        setState('error');
        return;
      }
      let scratch: HTMLDivElement | undefined;
      try {
        const [{ default: mermaid }, { default: purify }] = await Promise.all([import('mermaid'), import('dompurify')]);
        await runExclusive(mermaid, async () => {
          if (cancelled) return;
          scratch = document.createElement('div');
          scratch.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;width:1000px';
          target.append(scratch);
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            htmlLabels: true,
            dompurifyConfig: diagramLabelPolicy,
            maxTextSize: researchLimits.block,
            maxEdges: 256,
            suppressErrorRendering: true,
            look: 'classic',
            theme: 'base',
            fontFamily: 'system-ui, sans-serif',
            // Measure with the same text metrics as the isolated SVG image.
            // Article typography must not resize labels inside the scratch DOM.
            themeCSS: `
              foreignObject p { font: inherit; line-height: inherit; margin: 0; }
              foreignObject code { font: inherit; font-family: monospace; padding: 0; color: inherit; background: none; border-radius: 0; }
            `,
            themeVariables: {
              darkMode: mode === 'dark',
              primaryColor: theme.palette.background.paper,
              primaryTextColor: theme.palette.text.primary,
              primaryBorderColor: theme.palette.text.secondary,
              secondaryColor: theme.palette.background.default,
              tertiaryColor: theme.palette.background.paper,
              lineColor: theme.palette.text.secondary,
              textColor: theme.palette.text.primary,
              fontFamily: 'system-ui, sans-serif',
              fontSize: '16px',
            },
            flowchart: { htmlLabels: true },
            secure: [
              'securityLevel',
              'startOnLoad',
              'maxTextSize',
              'maxEdges',
              'htmlLabels',
              'dompurifyConfig',
              'theme',
              'look',
              'fontFamily',
              'themeCSS',
              'themeVariables',
            ],
          });
          const result = await mermaid.render(id, source, scratch);
          const renderedPicture = diagramImage(result.svg, purify);
          if (!cancelled) {
            setPicture(renderedPicture);
            setState('ready');
          }
        });
      } catch {
        if (!cancelled) setState('error');
      } finally {
        scratch?.remove();
      }
    };
    void run();
    return () => {
      cancelled = true;
      target?.replaceChildren();
    };
  }, [source, engine, id, theme, mode]);
  return (
    <figure className="prism-research__diagram">
      {state !== 'ready' && <p role="status">{state === 'error' ? labels.invalid : labels.loading}</p>}
      <div ref={container} aria-hidden="true" style={{ position: 'relative', overflow: 'hidden' }} />
      {state === 'ready' && picture && (
        <div className="prism-research__diagram-viewport" role="group" aria-label={labels.diagram ?? 'Diagram'} tabIndex={0}>
          <img
            className="prism-research__diagram-image"
            style={picture.style}
            src={picture.src}
            alt={picture.description}
            onError={() => setState('error')}
          />
        </div>
      )}
      <details open={state === 'error'}>
        <summary>
          {labels.source} · {engine}
        </summary>
        {sourceBlock(source)}
      </details>
    </figure>
  );
}
