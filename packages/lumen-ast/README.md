# @omnitron-dev/lumen-ast

The shared document compiler for Lumen. It parses Markdown and PDX into the `prism-doc/2` AST, applies audience access rules and emits HTML, Markdown or Typst source.

## Capabilities

- Data-only frontmatter, document diagnostics, headings, links and mathematical environments.
- Markdown table headers and column alignment carry through to HTML, Markdown mirrors and Typst PDF. HTML tables retain the header and data cells the author declares.
- KaTeX math, Shiki highlighting and Twoslash queries using the pinned TypeScript compiler.
- Audience projection before rendering, indexing and export; one semantic HTML tree for static output and component rendering.
- Shared island-prop validation, bounded code execution, and separate Node-only PDF and MCP entries.

## Quick start

```sh
pnpm add @omnitron-dev/lumen-ast
```

```ts
import {
  createDocumentAccessPredicate,
  parseDocument,
  projectDocumentAccess,
  toHtmlSsr,
} from '@omnitron-dev/lumen-ast';

const ast = await parseDocument('# Guide\n\nStart here.\n', 'guide.pdx');
const publicDocument = projectDocumentAccess(ast, createDocumentAccessPredicate([]));
if (!publicDocument.allowed) throw new Error('Document is not public');
const html = toHtmlSsr(publicDocument.ast);
```

Use verified identity and explicit role grants for an authenticated audience. Apply the same projection to search, links and exports; hiding a rendered element is not access control. Malformed metadata and unsupported values produce diagnostics or errors instead of a permissive document.

## Public entries

| Entry | Purpose |
| --- | --- |
| Package root | AST, parser, access projection, math, highlighting, diagrams and emitters. |
| `/islands` | Plain-JSON props codec shared by producers and browser islands. |
| `/execution` and `/execution/limits` | Bounded QuickJS execution and its limits. |
| `/diagrams` | Diagram contracts and rendering helpers. |
| `/highlight` | Literal-source tokens with dual-theme colors and lazy per-language loading, without the compiler or Twoslash. |
| `/typst` | Node-only PDF compilation with bundled engine and fonts. |
| `/mcp` | Node-only MCP integration. |

Literal code highlighting colors a prefix of complete lines and preserves the full source and its original line endings. The server and browser compute the same prefix. Each 128-column block increases the cost assigned to that line, which bounds the work spent coloring wide generated code. Lines beyond the budget remain readable and selectable.

Comments in both color schemes have a contrast ratio of at least 4.5:1 against the corresponding code background. The compiler and the browser use the same palettes.

Static code uses inline token styles by default. A host publishing a shared stylesheet may supply `writeCodeStyle` in `SsrOptions` or as the fourth argument to `renderCodeBlockHtml`. The writer receives the full Shiki declarations and returns a token ID for `span[data-lt]`, or `undefined` to keep an unfamiliar style inline. Validate declarations before including them in CSS. Prism also uses `code.shiki[data-lt]` for the base colors inherited from the enclosing `pre`. Lumen manages this contract through `externalSsrStyles`.

Island props reject cycles, accessors, BigInt and other values JSON cannot preserve. Source, depth and output limits are explicit; rendering a theorem or diagram does not prove its claims.

Twoslash uses actual default libraries from the exact TypeScript dependency. Browser execution reads the embedded library set without filesystem or network access. Ordinary package modules are emitted as native ESM with declarations. Only the math tokenizer is bundled separately, excluding its unused legacy KaTeX renderer; bundled third-party notices are included in `licenses`.

## Compose MCP tools on Node.js

`createLumenMcpServer(corpus, identity)` creates a standalone server with a limit of 128 input elements for every tool, including tools added later. When the application needs a different budget, register Lumen on its own `McpServer` before connecting the transport.

```ts
import { McpServer } from '@modelcontextprotocol/server';
import { registerLumenMcp, type LumenMcpCorpus } from '@omnitron-dev/lumen-ast/mcp';
import { z } from 'zod';

export function createReader(admitted: LumenMcpCorpus) {
  const server = new McpServer({ name: 'reader', version: '1.0.0' }, { maxToolInputElements: 2049 });
  const row = z.strictObject({ id: z.string(), left: z.string(), right: z.string() });
  server.registerTool('row_count', {
    inputSchema: z.strictObject({ rows: z.array(row).max(512) }),
  }, ({ rows }) => ({ content: [{ type: 'text', text: String(rows.length) }] }));
  return registerLumenMcp(server, admitted);
}
```

The SDK counts object members and array items across the entire argument tree. The example allows one `rows` member, 512 array items and 1,536 row members. The SDK applies the host limit first. Each Lumen tool also enforces its own 128-element limit before strict schema validation. Set transport byte limits separately.

`registerLumenMcp` returns the same server. The application owns authentication, transport and shutdown. Supply one authorized projection per server and keep the same access boundary for search, document reads and resource listings. Use the SDK's high-level registration methods and reserve `search_corpus`, `get_document`, `lumen_inspect_ast`, the `corpus` resource template and the `lumen://corpus/` namespace for Lumen. If a registration name conflicts, Lumen removes the entries added by that call and reports the conflict.

## Editing source

`toCleanMarkdown` is a read/export representation, not a lossless editing format. It can simplify presentation constructs. The authoring path is `LumenService.getEditableDocument` → Prism `ResearchEditor.initialSource` → snapshot `getSource()` → `saveLiveEdit` with the original revision and hash. Do not overwrite the original document with an audience projection.

Parser positions address the original input, including BOM and frontmatter: offsets are zero-based UTF-16 indices, lines and columns are one-based, and the end is exclusive. Nested JSX, directive attributes and smart references use the same coordinates. `rawContent` contains the body only; slice the original input when applying a node range. Raw HTML normalization may omit positions; consumers must handle their absence. Escaped smart-reference syntax, code, math and link destinations remain literal.

### Map a selection to its source

Keep the association between each rendered DOM `Text` and its AST text leaf from the same revision. For a selection inside that one node, pass the DOM range offsets and the node's actual `data`.

```ts
import { projectTextRange, type LumenTextNode } from '@omnitron-dev/lumen-ast';

export function sourceQuote(input: string, leaf: LumenTextNode, node: Text, range: Range) {
  if (range.startContainer !== node || range.endContainer !== node) return undefined;
  const result = projectTextRange(input, leaf, node.data, 'text', {
    from: range.startOffset,
    to: range.endOffset,
  });
  return result.kind === 'exact' ? input.slice(result.source.from, result.source.to) : undefined;
}
```

For the reverse direction, pass `'source'` and an absolute source range. An exact result includes the local `text` range. Both ranges use half-open UTF-16 offsets and support carets. The only supported transformation is normalizing CRLF and CR to LF. Missing positions, transformed text, invalid bounds and boundaries inside a surrogate pair or CRLF return `kind: 'unavailable'` with a reason. Repeated text cannot establish node identity or transfer a quote between revisions.

## Document presentation

The article carries the author's explicit `status` in `properties.dataStatus`
in the HTML tree and in `data-status` in the serialized HTML. Absent and
whitespace-only values omit the property. To style drafts, declare
`status: draft` in frontmatter and use `article[data-status="draft"]`.

`toHtmlTree` returns standard HAST after applying the same URL, HTML and plain-JSON props policies used by `toHtmlSsr`. The latter serializes that tree; it does not implement a second document walker. Typed `element.data.lumen` metadata identifies widgets and registered examples for a trusted host renderer. Authored HTML attributes and AST `data` cannot supply this metadata. Code, math and diagram generators produce their own escaped fragments; authored raw HTML always passes through the HTML policy.

Block widgets use `div` hosts; widgets in paragraphs, emphasis, authored inline elements and file-tree annotations use `span`. An inline component must return phrasing content. Registered examples include source disclosures and require a separate block. Static HTML retains the widget fallback and readable source when no component renderer is present.

The `filetree` container directive accepts an optional `title` and one nested unordered Markdown list. Start each item with an inline-code filename, then an optional annotation; a trailing `/` or child list identifies a directory. HTML uses native, initially open disclosures, while Markdown and Typst retain the nested list and annotations. Lumen supplies the shared stylesheet. Prism ResearchEditor preserves the directive as opaque source; the standalone ResearchDocument reader does not interpret it.

Mermaid diagrams retain readable source during SSR and use the real browser engine for layout. Labels support quoted text and Mermaid entity codes such as `#quot;`. Strict rendering permits a fixed set of text-formatting elements without author-supplied attributes, resources or actions; document directives cannot relax that boundary.

## Documentation

[Public API](src/index.ts) · [Package exports](package.json) · [Lumen](../lumen/README.md) · [Prism authoring](../prism/README.md#research-documents-and-authoring)

## License

[MIT](../../LICENSE). Bundled third-party notices are in [licenses](licenses).
