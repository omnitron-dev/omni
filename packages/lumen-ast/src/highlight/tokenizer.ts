import type { HighlighterCore, ThemedToken } from 'shiki';
import { createHighlighterCoreSync } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import githubDark from 'shiki/themes/github-dark.mjs';
import githubLight from 'shiki/themes/github-light.mjs';

/** Only the requested grammar (and its declared dependencies) enters a browser. */
const languages = {
  typescript: () => import('shiki/langs/typescript.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  bash: () => import('shiki/langs/bash.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
};
const aliases: Record<string, keyof typeof languages> = {
  ts: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsonc: 'json',
  sh: 'bash', shell: 'bash', zsh: 'bash', rs: 'rust', py: 'python', yml: 'yaml', md: 'markdown',
};
const DEFAULT_ROOT_STYLE = '--shiki-light:#24292e;--shiki-dark:#e1e4e8;--shiki-light-bg:#fff;--shiki-dark-bg:#24292e';
const MAX_FULL_TOKENIZE_LINES = 2500;
const PARTIAL_TOKENIZE_HEAD = 400;
const MAX_TOKENIZE_LINE_LENGTH = 2048;
const TOKENIZE_COLUMN_BLOCK = 128;
const MAX_TOKENIZE_WORK = 131_072;
let highlighter: HighlighterCore | undefined;
const loading = new Map<string, Promise<void>>();

export interface HighlightedToken {
  content: string;
  /** Dual-theme CSS variables; content always remains literal source text. */
  style: Record<string, string>;
}
export interface HighlightedLine {
  tokens: HighlightedToken[];
  /** Preserve LF, CRLF and CR, including a trailing newline. */
  ending: string;
}
export interface HighlightedSource {
  lines: HighlightedLine[];
  rootStyle: string;
  highlighted: boolean;
}

export function resolveHighlightLanguage(raw: string): string {
  const name = raw.trim().toLowerCase();
  return Object.hasOwn(aliases, name) ? aliases[name]! : name;
}

/** Shared engine for the synchronous compiler and the lazy browser entry point. */
export function getCodeTokenizer(): HighlighterCore {
  highlighter ??= createHighlighterCoreSync({
    themes: [
      { ...githubLight, colorReplacements: { '#6a737d': '#57606a' } },
      { ...githubDark, colorReplacements: { '#6a737d': '#8b949e' } },
    ],
    langs: [],
    engine: createJavaScriptRegexEngine(),
  });
  return highlighter;
}

function tokenStyle(token: ThemedToken): Record<string, string> {
  const source = token.htmlStyle;
  const light = source?.['--shiki-light'] ?? source?.['color'] ?? token.color;
  const dark = source?.['--shiki-dark'] ?? light;
  const style: Record<string, string> = {};
  if (light) style['--shiki-light'] = light;
  if (dark) style['--shiki-dark'] = dark;
  for (const property of ['font-style', 'font-weight', 'text-decoration']) {
    const lightValue = source?.[`--shiki-light-${property}`] ?? source?.[property];
    const darkValue = source?.[`--shiki-dark-${property}`] ?? lightValue;
    if (lightValue) style[`--shiki-light-${property}`] = lightValue;
    if (darkValue) style[`--shiki-dark-${property}`] = darkValue;
  }
  return style;
}

/** Tokenize registered grammars without interpreting documentation directives. */
export function tokenizeCode(code: string, language: string): HighlightedSource {
  const lines = code.split(/\r\n|\r|\n/);
  const endings = code.match(/\r\n|\r|\n/g) ?? [];
  const engine = getCodeTokenizer();
  const lang = resolveHighlightLanguage(language);
  let tokens: ThemedToken[][] | undefined;
  let rootStyle = DEFAULT_ROOT_STYLE;
  if (code && engine.getLoadedLanguages().includes(lang)) {
    const limit = lines.length <= MAX_FULL_TOKENIZE_LINES ? lines.length : PARTIAL_TOKENIZE_HEAD;
    let count = 0, work = 0;
    while (count < limit) {
      const length = lines[count]!.length;
      if (length > MAX_TOKENIZE_LINE_LENGTH) break;
      // TextMate scans within a line. A long line can cost much more than
      // the same number of characters split across ordinary source lines.
      const width = length + 1;
      const lineWork = width * Math.ceil(width / TOKENIZE_COLUMN_BLOCK);
      if (work + lineWork > MAX_TOKENIZE_WORK) break;
      work += lineWork;
      count++;
    }
    if (count) {
      // TextMate's wall-clock cutoff silently emits partial, differently colored
      // tokens under load. Bound input work instead so SSR and hydration agree.
      // Stop at a complete line; the remaining source stays literal and visible.
      const result = engine.codeToTokens(lines.slice(0, count).join('\n'), {
        lang, themes: { light: 'github-light', dark: 'github-dark' }, defaultColor: false,
        tokenizeTimeLimit: 0,
      });
      tokens = result.tokens;
      rootStyle = result.rootStyle || rootStyle;
    }
  }
  return {
    rootStyle,
    highlighted: Boolean(tokens),
    lines: lines.map((line, index) => ({
      tokens: tokens?.[index]?.map(token => ({ content: token.content, style: tokenStyle(token) }))
        ?? [{ content: line, style: {} }],
      ending: endings[index] ?? '',
    })),
  };
}

/** Browser-safe highlighting: no AST compiler, Twoslash or eager grammar bundle. */
export async function highlightCode(code: string, language = 'text', options?: { signal?: AbortSignal }): Promise<HighlightedSource> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const lang = resolveHighlightLanguage(language);
  if (code && Object.hasOwn(languages, lang)) {
    let pending = loading.get(lang);
    if (!pending) {
      pending = languages[lang as keyof typeof languages]().then(({ default: grammar }) => {
        getCodeTokenizer().loadLanguageSync(grammar);
      }).catch(error => {
        loading.delete(lang);
        throw error;
      });
      loading.set(lang, pending);
    }
    // The grammar is shared. Only the requesting block can cancel its tokenization.
    await pending;
    signal?.throwIfAborted();
  }
  return tokenizeCode(code, lang);
}
