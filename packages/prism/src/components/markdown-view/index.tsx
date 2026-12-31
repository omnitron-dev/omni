'use client';

import type { Options } from 'react-markdown';
import { useId, useMemo } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';

import Link from '@mui/material/Link';
import type { SxProps, Theme } from '@mui/material/styles';

import { ContentRoot } from '../content-renderer/styles.js';
import { contentClasses } from '../content-renderer/classes.js';
import { htmlToMarkdown, isMarkdownContent } from '../content-renderer/html-to-markdown.js';
import { remarkSpoiler } from '../content-renderer/remark-spoiler.js';
import { copyMath, markdownMath, MathExpressions, MathSpan } from './math.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type MarkdownProps = {
  /** Markdown or HTML string content */
  children: string;
  /** Additional CSS class */
  className?: string;
  /** MUI sx prop */
  sx?: SxProps<Theme>;
  /** Compact mode for chat messages, comments, etc. */
  compact?: boolean;
  /** Render complete TeX expressions with the ResearchDocument math renderer. */
  math?: boolean;
  /** Render media descriptions without loading resources embedded in untrusted messages. */
  embeddedMedia?: 'inline' | 'text';
  /** Custom react-markdown component overrides */
  components?: Options['components'];
  /** Additional rehype plugins */
  rehypePlugins?: Options['rehypePlugins'];
  /** Additional remark plugins */
  remarkPlugins?: Options['remarkPlugins'];
  /** Link component for internal navigation (e.g. react-router Link) */
  routerLinkComponent?: React.ElementType;
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isExternalLink(href: string): boolean {
  return /^https?:\/\//.test(href) || href.startsWith('//');
}

// ---------------------------------------------------------------------------
// Default plugins
// ---------------------------------------------------------------------------

// T#347 — XSS hardening: the spoiler remark plugin emits raw HTML
// (`<span class="…">…</span>`) which rehype-raw then re-parses into the
// DOM tree. Without rehype-sanitize, ANY raw HTML the user types into
// markdown (`<img src=x onerror=alert(...)>`) would also pass through —
// catastrophic under cookie-mode auth because the inline script runs
// in the portal origin with access to the non-HttpOnly CSRF cookie.
//
// We extend hast-util-sanitize's defaultSchema (which already strips
// <script>, on* handlers, javascript:/data: URIs, etc.) to allow the
// one tag the spoiler plugin emits: `<span class="<spoiler-class>">`.
// Order matters: rehypeRaw → rehypeSanitize → rehypeHighlight, so the
// sanitizer sees the fully-expanded tree before highlighting decorates
// trusted code-fence children with extra <span class="hljs-…"> wrappers.
const SAFE_CLASS_RE = /^(prism-content__[a-z0-9_-]+|hljs(-[a-z0-9-]+)?|language-[a-z0-9+#-]+)$/i;
const spoilerSanitizeSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    span: [...(defaultSchema.attributes?.['span'] ?? []), ['className', SAFE_CLASS_RE]],
    code: [...(defaultSchema.attributes?.['code'] ?? []), ['className', SAFE_CLASS_RE]],
    div: [...(defaultSchema.attributes?.['div'] ?? []), ['className', SAFE_CLASS_RE]],
  },
};

const defaultRehypePlugins: NonNullable<Options['rehypePlugins']> = [
  rehypeRaw,
  [rehypeSanitize, spoilerSanitizeSchema],
];

const defaultRemarkPlugins: NonNullable<Options['remarkPlugins']> = [
  [remarkGfm, { singleTilde: false }],
  remarkSpoiler,
];

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

/** Read-only Markdown and HTML without an editor or a syntax-highlighting runtime. */
export function MarkdownView({
  children,
  className,
  sx,
  compact,
  math,
  embeddedMedia = 'inline',
  components,
  rehypePlugins,
  remarkPlugins,
  routerLinkComponent,
}: MarkdownProps) {
  const content = useMemo(() => {
    const cleaned = String(children).trim();
    // Send private messages directly to the inert Markdown/HTML syntax tree.
    // The general HTML converter can instantiate browser resource elements during conversion.
    // Turndown escapes inline Markdown when given plain text.
    const hasHtml = /<\/?[a-z][a-z0-9:-]*(?=[\s/>])/i.test(cleaned);
    return math || embeddedMedia === 'text' || !hasHtml || isMarkdownContent(cleaned) ? cleaned : htmlToMarkdown(cleaned);
  }, [children, embeddedMedia, math]);

  const allRehypePlugins = useMemo(() => [...defaultRehypePlugins, ...(rehypePlugins ?? [])], [rehypePlugins]);

  const mathPlugin = useMemo(() => math ? markdownMath(content) : null, [math, content]);
  const allRemarkPlugins = useMemo(() => [
    ...defaultRemarkPlugins, ...(mathPlugin ? [mathPlugin.syntax] : []), ...(remarkPlugins ?? []),
  ], [remarkPlugins, mathPlugin]);

  const defaultComponents = useMemo(
    (): NonNullable<Options['components']> => ({
      img: ({ node: _n, ...other }) => embeddedMedia === 'text' ? <span>{other.alt || 'Image'}</span> :
        <img className={contentClasses.image} {...other} />,
      a: ({ href = '', children: linkChildren, node: _n, ...other }) => {
        if (isExternalLink(href)) {
          return (
            <Link href={href} target="_blank" rel="noopener noreferrer" className={contentClasses.link} {...other}>
              {linkChildren}
            </Link>
          );
        }
        if (routerLinkComponent) {
          return (
            <Link component={routerLinkComponent} href={href} className={contentClasses.link} {...other}>
              {linkChildren}
            </Link>
          );
        }
        return (
          <Link href={href} className={contentClasses.link} {...other}>
            {linkChildren}
          </Link>
        );
      },
      pre: ({ children: preChildren }) => (
        <div className={contentClasses.codeBlock}>
          <pre>{preChildren}</pre>
        </div>
      ),
      code: ({ className: codeClassName = '', children: codeChildren, node: _n, ...other }) => {
        const hasLanguage = /language-\w+/.test(codeClassName);
        return (
          <code className={hasLanguage ? codeClassName : contentClasses.codeInline} {...other}>
            {codeChildren}
          </code>
        );
      },
      input: ({ type, node: _n, ...other }) =>
        type === 'checkbox' ? (
          <CheckboxInput className={contentClasses.checkbox} {...other} />
        ) : (
          <input type={type} {...other} />
        ),
    }),
    [routerLinkComponent, embeddedMedia]
  );

  return (
    <ContentRoot
      className={[contentClasses.root, contentClasses.markdown, compact && contentClasses.compact, className]
        .filter(Boolean)
        .join(' ')}
      sx={sx}
      onCopy={math ? copyMath : undefined}
    >
      <MathExpressions.Provider value={mathPlugin?.formulas}>
        <ReactMarkdown
          {...(embeddedMedia === 'text' && { urlTransform: privateUrl })}
          components={{ ...defaultComponents, ...(mathPlugin && { span: MathSpan }), ...components }}
          rehypePlugins={allRehypePlugins}
          remarkPlugins={allRemarkPlugins}
        >
          {content}
        </ReactMarkdown>
      </MathExpressions.Provider>
    </ContentRoot>
  );
}

const privateUrl: NonNullable<Options['urlTransform']> = (url,key,node) =>
  key === 'href' && node.tagName === 'a' ? defaultUrlTransform(url) : undefined;

function CheckboxInput(props: React.ComponentProps<'input'>) {
  const uniqueId = useId();
  return <input type="checkbox" id={uniqueId} {...props} />;
}
