# @omnitron-dev/lumen

Lumen builds documentation from Markdown and PDX into a static site, Pagefind search, Markdown mirrors and AI-readable corpus files. It uses Lumen AST for document semantics, Vite for browser assets, and Lumen UI with Prism for interactive components. A static site does not require a Titan server.

## Capabilities

- Documentation builds with route, anchor and corpus checks.
- React layouts and selectively activated islands sharing one frontend dependency graph.
- Local development and preview servers.
- Typst PDF export, document type generation and a read-only MCP server.

## Quick start

In an ESM project, install Lumen and its React peers:

```sh
pnpm add @omnitron-dev/lumen react react-dom
```

Create `lumen.config.ts`:

```ts
import { defineLumenConfig } from '@omnitron-dev/lumen';

export default defineLumenConfig({
  title: 'Project manual',
  url: 'https://docs.example.com',
  srcDir: 'docs',
  outDir: 'dist',
  onBrokenLinks: 'throw',
  onBrokenAnchors: 'throw',
});
```

Create `docs/index.md`:

```md
---
title: Project manual
slug: /
---

# Project manual

Document the prerequisites and a complete example here.
```

```sh
pnpm exec lumen check --gates linksGate,anchorsGate --strict
pnpm exec lumen build
pnpm exec lumen serve --host 127.0.0.1 --port 4173
```

Initialization is file-based; there is no `lumen init` command. `lumen dev` watches content for local development. Restart it after changing configuration. Both local servers refuse an occupied port rather than selecting another silently.

Set `trailingSlash: true` for directory output (`docs/api/index.html`). Both local servers redirect `/docs/api` to `/docs/api/`, preserving the query and configured `baseUrl`, only when that page exists. Unknown routes remain 404s.

Under a deployment prefix such as `/manual/`, pass `pagefindUrl="/manual/pagefind/pagefind.js"` to a custom `LumenSearchDialog`. Pagefind resolves results relative to that deployed index. The public URLs returned by `buildSearchIndex` include the configured prefix and follow the page's trailing-slash policy.

The generated client uses the SHA-256 of its own `pagefind-entry.json` as the default metadata cache tag in both Worker and inline modes. Custom tags, merged indexes and other base paths retain their own cache policy. Deploy the entire `pagefind/` directory together and let clients revalidate the stable `pagefind.js` URL on each release.

Both clients keep each download in the Pagefind queue until the body finishes. This applies to the entry, metadata, WASM, index, filters, individual and grouped fragments, and the Japanese segmentation table. Each attempt allows 15 seconds without headers or further data and at most 90 seconds overall. A slow transfer can keep making progress beyond five seconds. Network failures, interrupted bodies, timeouts and HTTP 408, 429, 500, 502, 503 or 504 share one retry per file request. A server delay above one second or an invalid `Retry-After` disables that retry. The retry bypasses the browser cache. Completed downloads still undergo normal decoding and validation. Invalid data does not trigger an automatic retry.

After a failed initialization the next search can request the missing resources in the same dialog. Concurrent callers share a pending initialization. A failed merge leaves the primary index available. The download limits do not cover initial page navigation, loading the JavaScript modules or the UI title index. For diagnostics, distinguish receipt of response headers from completion of the response body.

On pages with a bundled client, the static renderer emits `modulepreload` links for its local static imports. Dynamic imports stay lazy. Pages without a client and prebuilt assets supplied without the Vite import graph receive no speculative module links.

Deploy the whole `pagefind/` directory together. For Japanese, a build with Japanese ICU support compares the published fragments with `Intl.Segmenter` and emits `lumen-segments.ja.<hash>.json` when it finds unambiguous differences. Both generated clients load the table on demand and verify its digest and the index it belongs to. Serve the site over HTTPS or localhost for browser integrity checks. Rebuild the clients and data together when the content or build runtime changes.

## Build and publication

Lumen renders up to four documents at once. Set `renderConcurrency` in the site configuration to a positive integer to fit the available memory and I/O. A document's 30-second render deadline starts when it gets a slot. Between pages the renderer yields to Node's event loop so suspended pages can receive module reads and timers can fire. A failed page cancels active siblings and leaves queued documents unstarted. Routes and manifest entries retain corpus order across different completion times.

The builder validates a staged generation before publishing it. Failed rebuilds retain the last verified generation; the publisher owns output consistency and durability. Serve or deploy the resulting directory through your hosting system. `lumen serve` is a local preview server.

Configuration is trusted executable code. Documents cannot import arbitrary JavaScript or register host components. Static output uses the anonymous audience projection by default; private hosting still needs server-side authorization. `theme.layout` receives projected documents, and its React dependencies are compiled with the renderer in one SSR graph.

Every CLI command evaluates the project's executable configuration with Vite, including `import.meta.glob` and raw source imports. Preview compiles the configuration and its dependencies before serving the verified generation. Builds include the renderer in the same graph as the configuration. Programmatic consumers use `withLumenProject(root, async ({ config, build }) => { ... })` for corpus loading, verification and rendering. `loadCorpusFromDirectory(root, config)` takes this explicit configuration. The graph is released after the callback settles, including on failure. Use its executable configuration and build function only inside the callback.

`renderDocumentHtml` returns a promise and waits for suspended React content before extracting styles. A render error, cancellation or incomplete render fails the build instead of publishing a temporary client fallback. Programmatic `renderDocumentHtml` and `buildStaticSite` callers can pass an `AbortSignal` and `renderTimeoutMs`; the default asynchronous render deadline is 30 seconds per document.

SSR and custom client builds share the consumer's installed React, Emotion, React Hook Form and React Router contexts with linked SDK packages. Install a provider in the website when composing its public API with Prism components. Integrations absent from the website keep their ordinary package resolution.

A page layout can preload a local font already emitted by its configured client entry. Resolve its original file in the server layout with `const source = new URL(import.meta.resolve('./book.woff2'))`. Use `const href = clientAssetUrl?.(source)` from the layout props and render `<link rel="preload" as="font" type="font/woff2" crossOrigin="anonymous" href={href} />` only when the URL is present. The URL includes the deployment prefix and the client fingerprint. This lookup emits no files. Inline assets, ambiguous outputs, missing sources and prebuilt clients without Vite metadata have no matching URL.

The static compiler preserves lazy module boundaries. Imported server styles and their relative fonts or images join the same verified output generation as client assets; conflicting bytes at one output path fail the build. CSS resources work below `baseUrl`. JavaScript resource URL imports in the server graph require an inline import or an explicit public URL, because executable configuration determines the base path only after module evaluation.

Critical Emotion CSS retains each cache key, independently owned `Global` block and CSP nonce so the browser can reuse the server styles. Extraction runs once per page and fails on an invalid cache. Markup class names alone never mark a style as inserted. Lumen's static baseline has its own style block outside Emotion's ownership.

For a persistent color scheme, put `PrismThemeScript` inside the layout's `PrismProvider` and share the same `modeStorageKey` and `defaultMode` with the client. Lumen collects the resolved initializer once per document. It runs in the head before blocking styles, so the browser can parse the navigation without pausing at a script in an empty shell. A policy supplied via an HTTP-equivalent meta element stays ahead of the initializer. Use a matching CSP hash or nonce when required. Conflicting initializers fail the build. No additional client entry, storage reader or stylesheet is needed.

For the standard data attribute or class selector, Prism emits the canvas color from both resolved palettes in a low-priority layer. This covers the gap before external CSS arrives, including a saved preference opposite to the system theme. A background defined by a variable still needs its stylesheet. Pass a nonce accepted by both your script and style policies. The page's own CSS remains authoritative.

When a static `DocSidebar` has a current link, Lumen also collects a single initializer to position its scroll area before activation. It preserves the reader's scroll position on history navigation. The selected link, keyboard focus and fragment targets keep their native behavior. Without JavaScript, the server renders the links and the current item remains marked with `aria-current="page"`.

For a custom server-rendered index, spread the props from `useDocSidebarPrepaint({ title, firstItem, enabled })` on the navigation root inside its scrolling container. Import this hook from `@omnitron-dev/prism/components/doc-layout`. Mark the selected link with `aria-current="page"` and pass the same title and first item ID to the client hook `useDocSidebarScroll`. Setting `enabled` to false skips registration for an inactive index.

Use `lumen pdf --outDir pdf` for PDF files, `lumen types --outDir generated` for corpus types, and `lumen mcp --stdio` for a local read-only corpus server. PDF and type exports require `--outDir`. Each export replaces its complete prior generation through the same verified publisher as the site; compilation failure preserves the last valid output. Choose a dedicated directory for each export, outside the static site's directory and its ancestors. Existing directories without Lumen ownership evidence are never replaced.

`srcDir` (default `docs`) must exist and be a directory. An empty source directory is valid, including a site whose content comes only from `pagesDir`; explicitly configured `pagesDir` must also exist. `lumen build` always publishes its output. `lumen types` writes `never` unions for an empty public corpus. `lumen pdf` rejects an empty public selection and unknown `pdf.paperSections` entries, which select document IDs or source paths. Exported PDF names follow document IDs within the output directory; absolute paths and traversal are rejected. Parsing errors fail all exports.

## Browser titles and publication status

Set `titleTemplate: '{title} · {site}'` in `defineLumenConfig` to include the
site name in the browser tab. For a site named **Handbook**, a page named
**Setup** gets the title **Setup · Handbook**. The page heading, Open Graph
title and Markdown export still use **Setup**. Without a template Lumen uses
the page title alone.

The static site builder uses the first nonblank value among the frontmatter
title, the visible corpus title and the document ID. Direct server rendering
falls back to `Documentation`.

Use exactly one `{title}` and optionally one `{site}`. In a direct call to
`renderDocumentHtml`, supply `siteTitle` when using `{site}`. A page with
`titleTemplate: false` in its frontmatter skips the template. A title that
already matches the template or equals the site name is left alone.
An explicit, nonempty HTML title from a layout takes precedence. Multiple
titles or an empty explicit title produce a build error.

For an article in progress, set `status: draft` in its frontmatter.
Lumen emits `data-status` only for an explicitly supplied, nonblank status.
Check any styles that previously expected the attribute on every article.
Use the site's audience and publishing rules to control access.

## Mathematical publications and proof alternatives

Use `CorpusGraph.addDocument` for each source, with a distinct document ID for each edition and locale. A math object's `id` is a stable anchor within that document. Its display number may repeat across chapters. Adding `publication` opts the object into document-local anchor names and exact proof dependencies.

```ts
import { CorpusGraph, type CorpusMathClaim, type CorpusDocument } from '@omnitron-dev/lumen';

const graph = new CorpusGraph();
const bounded: CorpusMathClaim = { objectId: 'bounded', scope: 'real', fingerprint: 'closed-interval-v1' };
const continuous = { objectId: 'continuous', scope: 'real', fingerprint: 'on-interval-v1' };
const compact = { objectId: 'compact', scope: 'real', fingerprint: 'domain-v2' };
const estimate = { objectId: 'estimate', scope: 'real', fingerprint: 'uniform-v1' };

function indexChapter(source: CorpusDocument) {
  graph.addDocument({
    ...source,
    mathObjects: [{
      id: 'bound', type: 'theorem', number: '1',
      publication: {
        claim: bounded, edition: '2026', span: { from: 120, to: 260 },
        proofs: [
          { id: 'compactness', premises: [continuous, compact] },
          { id: 'direct', premises: [estimate] },
        ],
      },
    }],
  });
  return graph.getMathSupport(bounded);
}
```

The caller supplies half-open UTF-16 spans and statement fingerprints. Include all hypotheses in the fingerprint. Reuse it across translations only after checking equivalence. The graph matches the exact triple of object ID, foundation scope and fingerprint. Each proof requires all its premises in the same scope. A declaration with `proofs: []` contributes no evidence. A proof with `premises: []` explicitly supplies a foundation. Support tracks reachability from those declarations. The caller remains responsible for the mathematical content.

- `getMathOccurrences('bounded')` lists every version. `getMathOccurrences(bounded)` selects one exact claim. The occurrence ID follows the document ID and anchor through changes to offsets and line numbers. Use `resolveMathRef('bound', source.id)` when several documents share the anchor.
- `getMathDependents(compact)` finds publications citing that exact premise. `getMathSupport(bounded)` reports overall support and the missing premises for each occurrence and proof. Changing the compactness premise leaves the direct proof available if the estimate still holds.
- The graph takes a snapshot of publication declarations on registration. Replace a source with `addDocument` or withdraw it with `removeDocument(id)`. The next support query recomputes affected dependencies. Cycles lose support when their last independent foundation disappears. Reintroducing the source restores matching references.

The index uses programmatically supplied publication metadata. The Markdown loader and the existing `dependsOn` cycle checks continue to use ordinary math references. For an audience-specific view, query the graph returned by `projectCorpus` so excluded sources cannot provide support.

## Server-rendered islands

Document tabs (`:::tabs`), diagrams, widgets and code block copy controls activate through the default client. The shell loads the modules for its registered widgets when an island activates. The default layout omits the client script on plain Markdown pages, including pages with only inline code or code hidden by access rules. A custom `clientEntry` runs on every page. Mount `LumenShell` there to enable copying on the home page and across the site, and pass the page locale for localized feedback.

Export a registry of trusted React components from a module shared by the site configuration and client entry:

```ts
// src/islands.ts
import { Counter } from './counter.js';

export const islands = { Counter };
```

Pass this registry as `islands` to `defineLumenConfig` and to the client `LumenShell`. `<Counter initial={2} hydrate="visible" />` then includes the component's initial HTML in the static page and activates the same component in the browser. Configure `clientEntry` to mount that shell; the registry does not implicitly bundle the server configuration into browser code.

The compiler creates one sanitized HTML tree for both the string serializer and React. Registered components render inside the page's existing React, Prism and Lumen contexts, including lazy components. Names and literal JSON props select registered code; documents never import or evaluate modules. Access projection runs before components execute. Treat component props as document input: validate application-specific values before performing I/O.

Use a block widget on its own line for components containing block elements. Inline widgets use a `span` host and must render phrasing content. A widget absent from the server registry retains its authored static children; provide a useful static representation for browser-only components. The client retains that HTML until its replacement commits. Controls that require JavaScript should expose their pending state until their handlers are active.

## Component examples

Register the source files that the site may publish in its trusted configuration.

```ts
export default defineLumenConfig({
  title: 'Developer guide',
  clientEntry: 'src/client.tsx',
  examples: {
    ComponentPreview: {
      sources: { counter: 'src/examples/counter.tsx' },
      language: 'tsx',
    },
  },
});
```

Use `<ComponentPreview example="counter" title="Counter" hydrate="visible" />` in Markdown and register `ComponentPreview` in the client island registry. The client component loads the preview from the same module.

The build reads registered UTF-8 sources after projecting document access. Paths are relative to the project root, and symlinks must remain inside it. Markdown selects a declared key. Source modules are read as text during static rendering.

The shared `ComponentExample` renders a native source disclosure outside the live island. Its full source supports keyboard scrolling and remains available with JavaScript disabled. The Markdown mirror contains the same source. Set `labels.source` in the group to localize the disclosure.

Document typography stops at island hosts and example frames. Components retain their Prism styling before and after hydration; ordinary headings, links and code remain styled as prose. Custom website prose rules should use the same CSS scope boundary instead of targeting every descendant of `.lumen-doc`.

For development against an unpublished Omni checkout, use the [Omnitron SDK bridge](../../apps/omnitron/README.md#source-sdk-development) with a normally installed full workspace. It builds the declared package graph and preserves the consumer's registry lock baseline; copied package directories are not an SDK installation.

## Documentation

[Configuration and public API](src/index.ts) · [CLI implementation](src/cli) · [Document compiler](../lumen-ast/README.md) · [UI runtime](../lumen-ui/README.md) · [Titan integration](../titan-lumen/README.md)

## License

[MIT](../../LICENSE).

## Large multilingual sites

```ts
export default defineLumenConfig({
  title: 'Manual',
  baseUrl: '/manual/',
  locales: ['en', 'ru', 'uk', 'de', 'es', 'fr', 'ja', 'zh'],
  externalSsrStyles: true,
  cacheSsrThemes: true,
})
```

Both optimizations are opt-in. External styles share fingerprinted CSS between pages. Preloads start the requests in the head. Before Emotion moves its style elements, Lumen copies the rules of each loaded, readable same-origin import into a style element at the same position with the same Emotion identifiers. This keeps the cascade and the lifecycle of each Global instance intact even when the server disables caching. Without JavaScript or access to the stylesheet the original imports remain in place. Small styles, relative asset URLs, nonce and media attributes stay inline. Deploy the complete generated asset directory with the HTML. Permit your asset origin in the site's style policy. Use the theme cache only for immutable inputs and pure overrides. A fresh scope is created for each build.

With `externalSsrStyles`, syntax highlighting in document code blocks shares the generated `lumen-styles` stylesheet across languages. Lumen includes only token styles used by rendered articles. Prism applies the light and dark colors to the static markup before hydration. Copying, line numbers and Twoslash annotations use the same source as inline highlighting. Custom layouts calling `renderCodeBlockHtml` directly keep inline token styles by default.

For a custom `clientEntry` with site-wide CSS, enable `singleClientStylesheet` together with `externalSsrStyles`. Vite includes lazy modules' styles in the initial bundle. Use this only if the styles can share one cascade and namespace. Lumen appends the adjacent bundle to the fingerprinted stylesheet before hashing. Intervening stylesheet links, leading-only rules and references to the original asset prevent concatenation. Emotion keeps its own style nodes for hydration.

When a server and client stylesheet on one page have identical bytes in the same asset directory, Lumen can reference one URL at both positions. This avoids a duplicate transfer while preserving the order of declarations around intervening styles. Styles with different URL bases stay separate.

Set `compactCodeLines` when the site does not target `.line` or `[data-line]` in ordinary code blocks. Lumen then emits highlighted tokens and newlines directly. Blocks with directives or Twoslash retain the original wrappers. Both options default to `false`.

Open Graph uses `website` on the root page, the document locale's root page, and pages with `layout: home`. Other pages use `article`. Set `ogType: website` or `ogType: article` in frontmatter to choose a type. The first explicit `og:type` meta element in the head or layout takes precedence.

React 19 layout links, metadata and resource hints are rendered in the document head. Search generates a language facet and a compact title and first-level heading index for each projected locale. Rebuild and deploy the UI and index together. Link lookups use a lazy route and source index. Call `addDocument` with the updated document to invalidate those indexes after changing a path, slug or route.

## Document indexes in Markdown

A layout can render a list of links from the visible corpus. Supply `documentIndex` to include
the same destinations in Markdown mirrors and `llms-full.txt`. The callback runs after audience
projection and receives the current document and the visible documents. Return an ordered list of
distinct document IDs, or `undefined` to leave the document unchanged.

```ts
import { defineLumenConfig } from '@omnitron-dev/lumen';
import { orderArticles } from '@omnitron-dev/lumen-ui/blocks';

export default defineLumenConfig({
  title: 'Journal',
  documentIndex({ document, documents }) {
    if (document.frontmatter?.['kind'] !== 'index') return undefined;
    const entries = documents.filter(doc =>
      doc.locale === document.locale && doc.frontmatter?.['kind'] === 'article' &&
      doc.frontmatter?.['status'] === 'published');
    return orderArticles(entries.map(doc => ({
      id: doc.id,
      href: doc.routePath!,
      publishedAt: String(doc.frontmatter?.['publishedAt']),
    }))).map(item => item.id);
  },
});
```

Lumen uses each target's title and public route, including the site base and trailing slash policy.
Missing, inaccessible, duplicate and self-referential destinations fail the build. No links are
inserted into the HTML body or the dependency graph. Render the HTML list in `theme.layout`.

## Full-text exports by language

By default, `llms-full.txt` contains the entire visible corpus in dependency order. Setting
`llmsFull: { mode: 'single' }` produces the same file. Check that clients can follow a
Markdown index before enabling split mode.

```ts
import { defineLumenConfig } from '@omnitron-dev/lumen';

export default defineLumenConfig({
  title: 'Reference',
  url: 'https://example.org',
  baseUrl: '/docs/',
  locales: ['en', 'pt-br', 'zh-tw'],
  llmsFull: { mode: 'split', maxBytes: 1_048_576 },
});
```

In split mode, `/docs/llms-full.txt` is a catalog. It lists document counts by language
and links to each part in reading order, with its byte count and first and last titles.
For example, the first Portuguese part lives at `/docs/llms-full/pt-br/0001.txt`.
`llms.txt` links to the catalog and still lists individual Markdown mirrors. The build
publishes only the catalog and parts in place of the previous combined file.

Set `locale` in document frontmatter. A missing locale uses `defaultLocale`. Lumen matches
language tags canonically and preserves the configured spelling and order in the output.
Split mode rejects duplicate, invalid and undeclared locales. Languages without visible
text have no parts. The site builder reuses the audience-filtered Markdown prepared for
mirrors, including `documentIndex` links. A document without an AST contributes its heading.

`maxBytes` must be a positive safe integer. It bounds the UTF-8 size of the catalog and
each part, including headings and separators. Documents stay whole. If a document or
the catalog exceeds the limit, or an output path conflicts, the build fails and leaves
the previous generation available. The budget applies per file. The build still holds
the complete set of parts in memory. Part numbers can change between releases, so
revalidate these URLs by content and deploy the entire generation together.

For programmatic use, `generateLlmsFullFiles(corpus, config, options?)` returns
`{ root, parts }`. The root is the text of `llms-full.txt`. The map keys are paths
relative to the output directory, such as `llms-full/en/0001.txt`. Single mode returns
an empty map. The SSG result exposes the root as `llmsFullTxt` and each part in `assets`
and the asset manifest. Use `generateLlmsFullTxt(corpus, config, options?)` to explicitly
request one complete string in either mode.
