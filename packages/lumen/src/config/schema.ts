import { z } from 'zod';
import type { CorpusGate } from '../gates/types.js';
import type { ReactNode } from 'react';
import { isValidElementType } from 'react-is';
import type { IslandComponent, IslandRegistry } from '@omnitron-dev/lumen-ui';
import type { CorpusDocument } from '../corpus/types.js';

/** Layouts receive only the audience-projected corpus, never restricted source. */
export interface LumenPageLayoutProps {
  children: ReactNode;
  document: CorpusDocument;
  documents: readonly CorpusDocument[];
  config: LumenConfig;
  /** URL of a binary emitted by the declared client entry, keyed by its exact source file URL. */
  clientAssetUrl?: (source: URL) => string | undefined;
}

/** Ordered IDs of visible documents to append to a Markdown export. */
export type LumenDocumentIndex = (
  context: Pick<LumenPageLayoutProps, 'document' | 'documents'>
) => readonly string[] | undefined;

export const LumenSidebarDocItemSchema = z.object({
  type: z.literal('doc'),
  id: z.string(),
  label: z.string().optional(),
}).strict();

export const LumenSidebarLinkItemSchema = z.object({
  type: z.literal('link'),
  label: z.string(),
  href: z.string(),
}).strict();

export type LumenSidebarItem =
  | z.infer<typeof LumenSidebarDocItemSchema>
  | z.infer<typeof LumenSidebarLinkItemSchema>
  | {
      type: 'category';
      label: string;
      items: LumenSidebarItem[];
      collapsed?: boolean;
      href?: string;
    };

export const LumenSidebarCategoryItemSchema: z.ZodType<LumenSidebarItem> = z.lazy(() =>
  z.object({
    type: z.literal('category'),
    label: z.string(),
    items: z.array(LumenSidebarItemSchema),
    collapsed: z.boolean().optional(),
    href: z.string().optional(),
  }).strict()
);

export const LumenSidebarItemSchema: z.ZodType<LumenSidebarItem> = z.union([
  LumenSidebarDocItemSchema,
  LumenSidebarLinkItemSchema,
  LumenSidebarCategoryItemSchema,
]);

export const LumenThemeConfigSchema = z.object({
  defaultMode: z.enum(['light', 'dark']).default('dark'),
  layout: z.custom<(props: LumenPageLayoutProps) => ReactNode>(value => typeof value === 'function', 'Expected a layout function').optional(),
}).strict();

export const LumenPdfConfigSchema = z.object({
  paperSections: z.array(z.string()).default([]),
}).strict();

const exampleGroup = z.object({
  sources: z.record(z.string().min(1), z.string().min(1)),
  language: z.string().regex(/^[\w.+#-]+$/).default('tsx'),
  labels: z.object({ source: z.string().min(1).optional() }).strict().optional(),
}).strict();

const islandComponent = z.custom<IslandComponent>(value =>
  (typeof value === 'function' || (typeof value === 'object' && value !== null)) && isValidElementType(value),
  'Expected a trusted React component',
);

export const LumenLocalesConfigSchema = z.union([
  z.array(z.string()),
  z.object({
    defaultLocale: z.string(),
    locales: z.array(z.string()),
  }).strict(),
]);

export const LumenLlmsFullConfigSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('single') }),
  z.strictObject({ mode: z.literal('split'), maxBytes: z.int().positive() }),
]);
export type LumenLlmsFullConfig = z.infer<typeof LumenLlmsFullConfigSchema>;

export const LumenTitleTemplateSchema = z.string().refine(
  template => template.split('{title}').length === 2 && template.split('{site}').length <= 2,
  'titleTemplate requires exactly one {title} and at most one {site}',
);

export const LumenUserConfigSchema = z.object({
  title: z.string().min(1, 'Project title is required'),
  titleTemplate: LumenTitleTemplateSchema.optional(),
  tagline: z.string().optional(),
  url: z.string().optional(),
  baseUrl: z.string().optional(),
  trailingSlash: z.boolean().optional(),
  externalSsrStyles: z.boolean().optional(),
  singleClientStylesheet: z.boolean().optional(),
  compactCodeLines: z.boolean().optional(),
  cacheSsrThemes: z.boolean().optional(),
  renderConcurrency: z.number().int().positive().optional(),
  onBrokenLinks: z.enum(['throw', 'warn', 'ignore', 'log']).optional(),
  onBrokenAnchors: z.enum(['throw', 'warn', 'ignore', 'log']).optional(),
  srcDir: z.string().optional(),
  outDir: z.string().optional(),
  publicDir: z.string().optional(),
  pagesDir: z.string().optional(),
  clientEntry: z.string().optional(),
  documentIndex: z.custom<LumenDocumentIndex>(value => typeof value === 'function', 'Expected a document index function').optional(),
  llmsFull: LumenLlmsFullConfigSchema.optional(),
  islands: z.record(z.string().min(1).max(256), islandComponent).optional(),
  examples: z.record(z.string().min(1), exampleGroup).optional(),
  stylesheets: z.array(z.string()).optional(),
  sidebars: z.record(z.string(), z.array(LumenSidebarItemSchema)).optional(),
  katexMacros: z.record(z.string(), z.string()).optional(),
  locales: LumenLocalesConfigSchema.optional(),
  defaultLocale: z.string().optional(),
  theme: LumenThemeConfigSchema.partial().optional(),
  gates: z.array(z.custom<CorpusGate>(value =>
    typeof value === 'object' && value !== null &&
    typeof (value as CorpusGate).name === 'string' && typeof (value as CorpusGate).run === 'function',
  'Expected a gate with name and run(context)')).optional(),
  pdf: LumenPdfConfigSchema.partial().optional(),
}).strict();

export type LumenUserConfig = z.input<typeof LumenUserConfigSchema>;

export interface LumenConfig {
  title: string;
  /** Tab title only. Use {title} once and {site} at most once. */
  titleTemplate?: string;
  tagline?: string;
  url?: string;
  baseUrl: string;
  trailingSlash?: boolean;
  /** Share fingerprinted Emotion and syntax highlighting styles between static pages. */
  externalSsrStyles?: boolean;
  /** Bundle all client CSS, including lazy chunks, as one site-wide sheet for static SSR. */
  singleClientStylesheet?: boolean;
  /** Omit .line and data-line wrappers in code blocks without directives or Twoslash. */
  compactCodeLines?: boolean;
  /** Reuse immutable Prism themes and pure overrides within a single static build. */
  cacheSsrThemes?: boolean;
  /** Maximum number of static documents rendering at once. Defaults to four. */
  renderConcurrency?: number;
  onBrokenLinks?: 'throw' | 'warn' | 'ignore' | 'log';
  onBrokenAnchors?: 'throw' | 'warn' | 'ignore' | 'log';
  /** Existing corpus directory, relative to the project root. Empty directories are valid. */
  srcDir: string;
  outDir: string;
  publicDir?: string;
  /** Additional pages directory. When configured, it must exist. */
  pagesDir?: string;
  clientEntry?: string;
  documentIndex?: LumenDocumentIndex;
  /** Split by configured locale and cap each UTF-8 file, including the root catalog. Defaults to one file. */
  llmsFull?: LumenLlmsFullConfig;
  /** Explicit server components; share the same registry with the client LumenShell. */
  islands?: IslandRegistry;
  examples?: Record<string, z.output<typeof exampleGroup>>;
  stylesheets?: string[];
  sidebars: Record<string, LumenSidebarItem[]>;
  katexMacros: Record<string, string>;
  locales: string[];
  defaultLocale: string;
  theme: {
    defaultMode: 'light' | 'dark';
    layout?: (props: LumenPageLayoutProps) => ReactNode;
  };
  gates: CorpusGate[];
  pdf?: {
    paperSections: string[];
  };
}
