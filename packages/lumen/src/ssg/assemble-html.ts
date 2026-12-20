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
  bodyScripts?: string[];
  shellWrapped?: boolean;
  emotionCache?: EmotionCache;
  writeStyle?: ExternalStyleWriter;
}

function withOpenGraphType(head: string, type: 'website' | 'article'): string {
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
  return declared ? head : `\n    <meta property="og:type" content="${escapeHtml(type)}" />${head}`;
}

export function buildHtmlPage(options: HtmlPageOptions): string {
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

  const initialHtml = `<!DOCTYPE html>
<html lang="${escapeHtml(lang)}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapedTitle}</title>${metaDesc}
    <meta property="og:title" content="${escapedTitle}" />${ogDesc}${withOpenGraphType(extraHeadTags, options.ogType ?? 'article')}
  </head>
  <body data-theme="${escapeHtml(theme)}">
    ${bodyContent}${bodyScriptTags}
  </body>
</html>`;

  // Extract and consolidate critical Emotion CSS into <head>
  const { html } = extractCriticalEmotionCss(initialHtml, options.emotionCache, options.writeStyle);
  return html;
}
