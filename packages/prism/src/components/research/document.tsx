'use client';

import { ChevronDownIcon } from '../../icons/controls.js';
import {
  Component,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  type Ref,
  type ReactNode,
  type ComponentType,
} from 'react';
import katex from 'katex';
import { Accordion, AccordionSummary, AccordionDetails, Box, Typography } from '@mui/material';
import type { SxProps, Theme } from '@mui/material/styles';
import { TipTapRenderer, type TipTapNode } from '../tiptap-renderer/index.js';
import { parseResearchDocument, researchLimits } from './parse.js';
import type { ResearchArticleIndex } from './article.js';
import {
  createResearchSelection,
  unavailableSelection,
  type ResearchDocumentHandle,
  type ResearchSelectionOptions,
} from './selection.js';
import { ResearchDiagram } from './diagram.js';
/** @internal */
import './research.css';

export interface ResearchWidget {
  version: number;
  render: (props: unknown) => ReactNode;
}
export type ResearchWidgets = Readonly<Record<string, ResearchWidget>>;
export function defineResearchWidget<P>(
  version: number,
  parse: (input: unknown) => P,
  View: ComponentType<P & object>
): ResearchWidget {
  return {
    version,
    render(input) {
      const props = parse(input);
      return <View {...(props as P & object)} />;
    },
  };
}
export interface ResearchLabels {
  diagram?: string;
  metadata: string;
  contents: string;
  source: string;
  unavailable: string;
  invalid: string;
  loading: string;
  diagnostics: string;
}
export const defaultResearchLabels: ResearchLabels = {
  metadata: 'Source metadata',
  contents: 'On this page',
  source: 'Source',
  unavailable: 'This block is not available in this document.',
  invalid: 'This block could not be rendered. Its source is preserved.',
  loading: 'Rendering diagram…',
  diagnostics: 'Document diagnostics',
};
export interface ResearchDocumentProps {
  /** Enable exact single-leaf selection and focus restoration through ref. */
  selection?: ResearchSelectionOptions;
  ref?: Ref<ResearchDocumentHandle>;
  /** Enables Docusaurus heading IDs, namespaced fragment links and plain admonition titles. */
  sourceProfile?: 'research' | 'docusaurus';
  source: string;
  /** Stable namespace for deep links. A revision identifier belongs to the host's document metadata. */
  documentId?: string;
  widgets?: ResearchWidgets;
  labels?: Partial<ResearchLabels>;
  contents?: boolean;
  className?: string;
  sx?: SxProps<Theme>;
}
class BlockBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
function Formula({ node, labels }: { node: TipTapNode; labels: ResearchLabels }) {
  const tex = String(node.attrs?.tex ?? '');
  try {
    if (tex.length > researchLimits.block) throw new Error('formula_limit');
    const html = katex.renderToString(tex, {
      displayMode: node.type === 'mathBlock',
      trust: false,
      strict: 'error',
      throwOnError: true,
      maxExpand: 1000,
      maxSize: 20,
      output: 'htmlAndMathml',
    });
    return (
      <span
        className={node.type === 'mathBlock' ? 'prism-research__formula-block' : undefined}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  } catch {
    return (
      <code className="prism-research__invalid-math" title={labels.invalid}>
        {tex}
      </code>
    );
  }
}
function Widget({ node, widgets, labels }: { node: TipTapNode; widgets: ResearchWidgets; labels: ResearchLabels }) {
  const d = node.attrs?.descriptor;
  const widget =
    d && typeof d === 'object' && 'type' in d && typeof d.type === 'string' && Object.hasOwn(widgets, d.type)
      ? widgets[d.type]
      : undefined;
  if (!widget || !d || typeof d !== 'object' || !('version' in d) || widget.version !== d.version)
    return (
      <details className="prism-research__failure">
        <summary>{labels.unavailable}</summary>
        <pre>{JSON.stringify(d)}</pre>
      </details>
    );
  try {
    return widget.render('props' in d ? d.props : undefined);
  } catch {
    return (
      <details className="prism-research__failure">
        <summary>{labels.invalid}</summary>
        <pre>{JSON.stringify(d)}</pre>
      </details>
    );
  }
}
const emptyWidgets: ResearchWidgets = Object.freeze({});
export function ResearchDocument(props: ResearchDocumentProps) {
  return <ResearchView {...props} />;
}

/** The same rendering and exact-selection path for a document or one indexed page. */
export function ResearchView({
  article,
  page,
  selection,
  ref,
  source,
  sourceProfile = 'research',
  documentId,
  widgets = emptyWidgets,
  labels: overrides,
  contents = false,
  className,
  sx,
}: ResearchDocumentProps & { article?: ResearchArticleIndex; page?: number }) {
  const uid = useId();
  const root = useRef<HTMLDivElement>(null);
  const prefix = documentId ?? `research-${uid.replace(/[^\w-]/g, '')}`;
  const labels = useMemo(() => ({ ...defaultResearchLabels, ...overrides }), [overrides]);
  const revision = typeof selection?.label === 'string' && selection.label.trim() ? selection.revision : undefined;
  const project = selection?.projectTextRange;
  const parsed = useMemo(() => {
    try {
      const binding =
        typeof revision === 'string' && revision.trim() && typeof project === 'function'
          ? createResearchSelection(root, source, revision, project)
          : undefined;
      const data =
        article && page !== undefined
          ? article.readPage(page, binding?.positions)
          : parseResearchDocument(source, prefix, sourceProfile, binding?.positions);
      return { data, binding };
    } catch {
      return { error: true };
    }
  }, [source, prefix, sourceProfile, revision, project, article, page]);
  useImperativeHandle(ref, () => parsed.binding?.handle ?? unavailableSelection, [parsed.binding]);
  const nodes = useMemo(() => {
    const failure = (raw: string) => (
      <details className="prism-research__failure" open>
        <summary>{labels.invalid}</summary>
        <pre>{raw}</pre>
      </details>
    );
    const bounded = (render: (node: TipTapNode) => ReactNode) => (props: { node: TipTapNode }) => {
      const raw = String(
        props.node.attrs?.tex ?? props.node.attrs?.code ?? JSON.stringify(props.node.attrs?.descriptor ?? {})
      );
      return (
        <BlockBoundary key={raw} fallback={failure(raw)}>
          {render(props.node)}
        </BlockBoundary>
      );
    };
    return {
      ...(parsed.binding && { text: parsed.binding.SelectableText }),
      mathInline: ({ node }: { node: TipTapNode }) => <Formula node={node} labels={labels} />,
      mathBlock: ({ node }: { node: TipTapNode }) => <Formula node={node} labels={labels} />,
      diagram: bounded((n) => (
        <ResearchDiagram source={String(n.attrs?.code ?? '')} engine={String(n.attrs?.engine ?? '')} labels={labels} />
      )),
      researchWidget: bounded((n) => <Widget node={n} widgets={widgets} labels={labels} />),
    };
  }, [widgets, labels, parsed.binding]);
  if (!parsed.data) return <p role="alert">{labels.invalid}</p>;
  return (
    <Box
      ref={root}
      {...(parsed.binding && { role: 'region', 'aria-label': selection?.label, tabIndex: -1 })}
      className={`prism-research ${className ?? ''}`}
      sx={(theme) => ({ '--prism-research-border': theme.palette.divider })}
    >
      {parsed.data.metadata && (
        <Accordion
          disableGutters
          elevation={0}
          sx={{ mb: 2, border: 1, borderColor: 'divider', '&:before': { display: 'none' } }}
        >
          <AccordionSummary expandIcon={<ChevronDownIcon fontSize="small" />}>
            <Typography variant="caption" color="text.secondary">
              {labels.metadata} · YAML
            </Typography>
          </AccordionSummary>
          <AccordionDetails>
            <Box
              component="pre"
              sx={{
                m: 0,
                maxHeight: 240,
                overflow: 'auto',
                whiteSpace: 'pre-wrap',
                overflowWrap: 'anywhere',
                fontSize: 12,
              }}
            >
              {parsed.data.metadata.raw}
            </Box>
          </AccordionDetails>
        </Accordion>
      )}
      {contents && parsed.data.headings.length > 0 && (
        <nav className="prism-research__contents" aria-label={labels.contents}>
          <p>{labels.contents}</p>
          <ol>
            {parsed.data.headings.map((h) => (
              <li key={h.id}>
                <a href={`#${h.id}`}>{h.title}</a>
              </li>
            ))}
          </ol>
        </nav>
      )}
      <TipTapRenderer content={parsed.data.doc} nodeRenderers={nodes} inheritRegisteredNodes={false} sx={sx} />
      {parsed.data.diagnostics.length > 0 && (
        <details className="prism-research__diagnostics">
          <summary>
            {labels.diagnostics} · {parsed.data.diagnostics.length}
          </summary>
          <ul>
            {parsed.data.diagnostics.map((d, i) => (
              <li key={i}>
                {d.line}: <code>{d.code}</code>
              </li>
            ))}
          </ul>
        </details>
      )}
    </Box>
  );
}
