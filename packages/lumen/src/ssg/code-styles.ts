import { createHash } from 'node:crypto';

/** Only the literal, dual-theme Shiki vocabulary may leave an inline style. */
const color = /^#(?:[a-fA-F\d]{3,4}|[a-fA-F\d]{6}|[a-fA-F\d]{8})$/;
const typography = /^--shiki-(?:light|dark)-(?:font-style:(?:normal|italic)|font-weight:(?:normal|bold|[1-9]00)|text-decoration:(?:none|underline|line-through|underline line-through))$/;

function literal(property: string | undefined, name: string): boolean {
  return !!property?.startsWith(name) && color.test(property.slice(name.length));
}

/** One dictionary per build. IDs are independent of document and render order. */
export class CodeStyles {
  private readonly ids = new Map<string, string>();
  private readonly rootIds = new Map<string, string>();
  private readonly rules = new Map<string, string>();
  private readonly used = new Set<string>();

  readonly write = (style: string): string | undefined => {
    const existing = this.ids.get(style);
    if (existing !== undefined) return existing;
    const [light, dark, ...rest] = style.split(';');
    if (!literal(light, '--shiki-light:') || !literal(dark, '--shiki-dark:') ||
        !rest.every(property => typography.test(property))) return undefined;
    const id = this.register(style, 'token');
    this.ids.set(style, id);
    return id;
  };

  // Called only for rendered code blocks. Keep all four properties on the
  // pre so token declarations on descendants still override inherited colors.
  useRoot(style: string): string | undefined {
    const existing = this.rootIds.get(style);
    if (existing !== undefined) return existing;
    const parts = style.split(';');
    if (parts.length !== 4 ||
        !literal(parts[0], '--shiki-light:') || !literal(parts[1], '--shiki-dark:') ||
        !literal(parts[2], '--shiki-light-bg:') || !literal(parts[3], '--shiki-dark-bg:')) return undefined;
    const id = this.register(style, 'root');
    this.rootIds.set(style, id);
    this.used.add(id);
    return id;
  }

  private register(style: string, target: 'token' | 'root'): string {
    const id = createHash('sha256').update(style).digest('base64url').slice(0, 6);
    if (this.rules.has(id)) throw new Error(`Conflicting code token style: ${id}`);
    const selector = target === 'root' ? `pre.lumen-code-block[data-lr="${id}"]` : `.shiki span[data-lt="${id}"]`;
    this.rules.set(id, `${selector}{${style}}\n`);
    return id;
  }

  // A custom layout can omit the compiled article or render only part of it.
  markUsed(id: string): void {
    if (this.rules.has(id)) this.used.add(id);
  }

  css(): string {
    return [...this.used].sort().map(id => this.rules.get(id)).join('');
  }
}
