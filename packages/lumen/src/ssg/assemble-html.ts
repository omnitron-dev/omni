import type { EmotionCache } from '@emotion/cache';
import { extractCriticalEmotionCss, type ExternalStyleWriter } from './emotion-extractor.js';

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface HtmlPageOptions {
  title: string;
  ogType?: 'website' | 'article';
  description?: string;
  lang?: string;
  theme?: 'light' | 'dark' | string;
  contentHtml: string;
  baseUrl?: string;
  extraHead?: string[];
  /** Resolved by Prism during the document render, before any blocking styles. */
  themeScript?: string;
  bodyScripts?: string[];
  shellWrapped?: boolean;
  emotionCache?: EmotionCache;
  writeStyle?: ExternalStyleWriter;
}

function withOpenGraphType(head: string, type: 'website' | 'article') {
  // Keep the first explicit declaration, including metadata hoisted by React.
  // Ignore comments, raw text and quoted attributes that contain markup examples.
  let declared = false;
  if (/og:type/i.test(head)) {
    const tags = /<!--[\s\S]*?-->|<(script|style|title|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>|<meta\s(?:[^"'>]|"[^"]*"|'[^']*')*>/gi;
    const property = /^<meta(?:[^"'>]|"[^"]*"|'[^']*')*?\sproperty\s*=\s*(?:"og:type"|'og:type'|og:type(?=[\s/>]))/i;
    head = head.replace(tags, tag => {
      if (!property.test(tag)) return tag;
      if (declared) return '';
      declared = true;
      return tag;
    });
  }
  const ogType = declared ? '' : `\n    <meta property="og:type" content="${escapeHtml(type)}" />`;
  return { ogType, extra: head };
}

export function buildHtmlPage(options: HtmlPageOptions): string {
  const { head, tail } = prepareHtmlPage(options);
  return head + tail;
}

/** Keep a structural slot for the shared stylesheet until its final URL is
 * known. Release the page's Emotion cache as soon as extraction finishes. */
export function prepareHtmlPage(options: HtmlPageOptions): { head: string; tail: string } {
  const lang = options.lang ?? 'en';
  const theme = options.theme ?? 'dark';
  const escapedTitle = escapeHtml(options.title);
  const escapedDesc = options.description ? escapeHtml(options.description) : '';

  const metaDesc = escapedDesc ? `\n    <meta name="description" content="${escapedDesc}" />` : '';
  const ogDesc = escapedDesc ? `\n    <meta property="og:description" content="${escapedDesc}" />` : '';
  const extraHeadTags =
    options.extraHead && options.extraHead.length > 0 ? `\n    ${options.extraHead.join('\n    ')}` : '';
  const bodyScriptTags =
    options.bodyScripts && options.bodyScripts.length > 0 ? `\n    ${options.bodyScripts.join('\n    ')}` : '';

  const bodyContent = options.shellWrapped
    ? options.contentHtml
    : `<div class="lumen-shell" data-theme="${escapeHtml(theme)}" data-locale="${escapeHtml(lang)}">\n      ${options.contentHtml}\n    </div>`;

  const { ogType, extra } = withOpenGraphType(extraHeadTags, options.ogType ?? 'article');
  // Keep an explicit document policy ahead of executable content. Even in
  // that case the initializer must run before the parser reaches the body.
  const policy = /http-equiv/i.test(extra);
  const init = options.themeScript ?? '';
  const head = `<!DOCTYPE html>
<html lang="${escapeHtml(lang)}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapedTitle}</title>${metaDesc}
    <meta property="og:title" content="${escapedTitle}" />${ogDesc}${ogType}${policy ? '' : init}`;
  const initialHtml = `${head}${extra}${policy ? init : ''}
  </head>
  <body data-theme="${escapeHtml(theme)}">
    ${bodyContent}${bodyScriptTags}
  </body>
</html>`;

  // Extract and consolidate critical Emotion CSS into <head>
  // Fetch the render-blocking imports before module and font hints. Keep the
  // Emotion nodes in cascade order, and never move hints ahead of a base URL
  // or a document policy supplied in the head.
  const hints = options.writeStyle && !/<base\b|http-equiv|\breferrer\b/i.test(extra)
    ? new Set<string>() : undefined;
  const { html } = extractCriticalEmotionCss(initialHtml, options.emotionCache, options.writeStyle, hints);
  return { head, tail: (hints ? [...hints].join('') : '') + html.slice(head.length) };
}
