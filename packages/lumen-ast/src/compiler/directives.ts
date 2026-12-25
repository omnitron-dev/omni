/**
 * Directive Pre-Processing and Container Mapping
 */

import { fromMarkdown } from 'mdast-util-from-markdown';
import { MAX_ATTRIBUTE_STRING_LENGTH, parseAttributeString } from './lexer-attrs.js';
import { parseDirectiveAttributes } from '../math/environments.js';
import type { MathEnvType } from '../math/environments.js';
import { SourceText, type SourceEdit } from './source-text.js';
import type {
  AdmonitionKind,
  LumenAdmonitionNode,
  LumenMathEnvironmentNode,
  LumenNode,
  LumenTabItemNode,
  LumenTabsNode,
} from '../ast/types.js';

export const ADMONITION_KINDS = ['note', 'tip', 'warning', 'danger', 'info', 'caution'] as const;

export function isAdmonitionKind(kind: string): kind is AdmonitionKind {
  return (ADMONITION_KINDS as readonly string[]).includes(kind);
}

export interface DirectivePreProcessResult {
  processedContent: string;
  attrMap: Map<string, Record<string, unknown>>;
  source: SourceText;
}

export function preProcessDirectives(input: string | SourceText): DirectivePreProcessResult {
  const source = typeof input === 'string' ? SourceText.original(input) : input;
  const content = source.value;
  const attrMap = new Map<string, Record<string, unknown>>();
  if (!content.includes(':::')) {
    return { processedContent: content, attrMap, source };
  }
  // Ordinary admonitions need no rewrite. Only pay for a second Markdown
  // parse when there is a candidate edit that a literal region could veto.
  const hasTabs = content.includes(':::tabs');
  const lines = content.split('\n');
  const attributes: Array<{ line: number; start: number; raw: string }> = [];
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith(':::') && line.length <= MAX_ATTRIBUTE_STRING_LENGTH * 2) {
      // Array/object attributes such as :::theorem{dependsOn=["a", "b"]}.
      const match = line.match(/^(:{3,}\s*[a-zA-Z0-9_-]+)(\{[^\n]*\})(.*)$/);
      const raw = match?.[2];
      if (match && raw && (raw.includes('[') || raw.includes('{', 1))) {
        attributes.push({ line: i, start: offset + match[1]!.length, raw });
      }
    }
    offset += line.length + 1;
  }
  if (!hasTabs && !attributes.length) return { processedContent: content, attrMap, source };

  // Use the Markdown grammar to protect literal code/HTML, including nested fences.
  const protectedLines = new Set<number>();
  const protect = (
    node: ReturnType<typeof fromMarkdown> | ReturnType<typeof fromMarkdown>['children'][number]
  ): void => {
    if ((node.type === 'code' || node.type === 'html') && node.position) {
      for (let line = node.position.start.line; line <= node.position.end.line; line++) protectedLines.add(line - 1);
    } else if ('children' in node) {
      for (const child of node.children) protect(child);
    }
  };
  protect(fromMarkdown(content));

  const edits = hasTabs ? normalizeTabsDirectives(lines, protectedLines) : [];
  for (const { line, start, raw } of attributes) {
    if (protectedLines.has(line)) continue;
    const token = `__dir_token_${attrMap.size}__`;
    attrMap.set(token, parseAttributeString(raw));
    edits.push({ start, end: start + raw.length, value: `{#${token}}` });
  }

  const processed = source.rewrite(edits.sort((a, b) => a.start - b.start));
  return { processedContent: processed.value, attrMap, source: processed };
}

function normalizeTabsDirectives(lines: readonly string[], protectedLines: ReadonlySet<number>): SourceEdit[] {
  // Pass 1: find max tabs nesting depth
  let currentTabsDepth = 0;
  let maxTabsDepth = 0;

  interface DirectiveStackItem {
    type: string;
    tabsLevel?: number;
  }

  const stack: DirectiveStackItem[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (protectedLines.has(i)) continue;
    const dirMatch = line.match(/^(:{3,})([a-zA-Z0-9_-]+)(\b.*)$/);
    if (dirMatch) {
      const name = dirMatch[2] ?? '';
      if (name === 'tabs') {
        currentTabsDepth++;
        if (currentTabsDepth > maxTabsDepth) {
          maxTabsDepth = currentTabsDepth;
        }
        stack.push({ type: 'tabs', tabsLevel: currentTabsDepth });
      } else if (name === 'tab') {
        stack.push({ type: 'tab', tabsLevel: currentTabsDepth });
      } else {
        stack.push({ type: 'other' });
      }
      continue;
    }

    const closeMatch = line.match(/^(:{3,})\s*$/);
    if (closeMatch) {
      const popped = stack.pop();
      if (popped && popped.type === 'tabs') {
        currentTabsDepth = Math.max(0, currentTabsDepth - 1);
      }
    }
  }

  if (maxTabsDepth === 0) {
    return [];
  }

  // Helper to compute colons:
  // For tabs at tabsLevel (1-based, 1 is outermost):
  // tabs colons: 2 * (maxTabsDepth - tabsLevel) + 4
  // tab colons: 2 * (maxTabsDepth - tabsLevel) + 3
  const getTabsColons = (level: number) => ':'.repeat(2 * (maxTabsDepth - level) + 4);
  const getTabColons = (level: number) => ':'.repeat(2 * (maxTabsDepth - level) + 3);

  // Pass 2: rewrite opening and closing fences for tabs and tab
  const result: SourceEdit[] = [];
  const renderStack: Array<{ type: string; colons: string }> = [];
  let curTabsLevel = 0;
  let offset = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const start = offset;
    offset += line.length + 1;
    if (protectedLines.has(i)) {
      continue;
    }
    const dirMatch = line.match(/^(:{3,})([a-zA-Z0-9_-]+)(\b.*)$/);
    if (dirMatch) {
      const name = dirMatch[2] ?? '';
      if (name === 'tabs') {
        curTabsLevel++;
        const colons = getTabsColons(curTabsLevel);
        renderStack.push({ type: 'tabs', colons });
        result.push({ start, end: start + dirMatch[1]!.length, value: colons });
        continue;
      } else if (name === 'tab') {
        const colons = getTabColons(curTabsLevel);
        renderStack.push({ type: 'tab', colons });
        result.push({ start, end: start + dirMatch[1]!.length, value: colons });
        continue;
      } else {
        renderStack.push({ type: 'other', colons: dirMatch[1] ?? ':::' });
        continue;
      }
    }

    const closeMatch = line.match(/^(:{3,})\s*$/);
    if (closeMatch) {
      const popped = renderStack.pop();
      if (popped) {
        if (popped.type === 'tabs') {
          curTabsLevel = Math.max(0, curTabsLevel - 1);
          result.push({ start, end: start + closeMatch[1]!.length, value: popped.colons });
          continue;
        } else if (popped.type === 'tab') {
          result.push({ start, end: start + closeMatch[1]!.length, value: popped.colons });
          continue;
        }
      }
    }
  }

  return result;
}

export function resolveDirectiveAttributes(
  rawAttributes: Record<string, unknown> | undefined,
  attrMap: Map<string, Record<string, unknown>>
): Record<string, unknown> {
  if (!rawAttributes) return {};
  const id = String(rawAttributes['id'] ?? '');
  if (id && attrMap.has(id)) {
    return { ...attrMap.get(id) };
  }
  return { ...rawAttributes };
}

export function createMathEnvironmentNode(
  envKind: MathEnvType,
  attrs: Record<string, unknown>,
  children: LumenNode[]
): LumenMathEnvironmentNode {
  const parsed = parseDirectiveAttributes(attrs);
  const access = typeof attrs['access'] === 'string' ? attrs['access'] : undefined;
  return {
    type: 'mathEnvironment',
    envKind,
    id: parsed.id,
    title: parsed.title,
    status: parsed.status,
    dependsOn: parsed.dependsOn,
    proves: parsed.proves,
    number: parsed.number,
    unnumbered: parsed.unnumbered,
    of: parsed.of,
    access,
    attributes: { ...attrs },
    children,
  };
}

export function createAdmonitionNode(
  kind: AdmonitionKind,
  attrs: Record<string, unknown>,
  children: LumenNode[]
): LumenAdmonitionNode {
  const rawTitle = attrs['title'];
  const title = typeof rawTitle === 'string' ? rawTitle.trim() : capitalize(kind);
  const access = typeof attrs['access'] === 'string' ? attrs['access'] : undefined;
  return {
    type: 'admonition',
    kind,
    title,
    access,
    attributes: { ...attrs },
    children,
  };
}

export function createTabsNode(attrs: Record<string, unknown>, children: LumenNode[]): LumenTabsNode {
  const rawSyncKey = attrs['syncKey'];
  const syncKey = typeof rawSyncKey === 'string' ? rawSyncKey.trim() : undefined;
  const access = typeof attrs['access'] === 'string' ? attrs['access'] : undefined;
  const tabItems = children.filter((c): c is LumenTabItemNode => c.type === 'tabItem');
  return {
    type: 'tabs',
    syncKey,
    access,
    attributes: { ...attrs },
    children: tabItems,
  };
}

export function createTabItemNode(attrs: Record<string, unknown>, children: LumenNode[]): LumenTabItemNode {
  const rawLabel = attrs['label'];
  const rawValue = attrs['value'];
  const label = typeof rawLabel === 'string' ? rawLabel.trim() : typeof rawValue === 'string' ? rawValue.trim() : 'Tab';
  const value = typeof rawValue === 'string' ? rawValue.trim() : undefined;
  const access = typeof attrs['access'] === 'string' ? attrs['access'] : undefined;
  return {
    type: 'tabItem',
    label,
    value,
    access,
    attributes: { ...attrs },
    children,
  };
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
