import { createHash } from 'node:crypto';

/** Only the literal, dual-theme Shiki vocabulary may leave an inline style. */
const color = /^--shiki-(?:light|dark):#(?:[a-fA-F\d]{3,4}|[a-fA-F\d]{6}|[a-fA-F\d]{8})$/;
const typography = /^--shiki-(?:light|dark)-(?:font-style:(?:normal|italic)|font-weight:(?:normal|bold|[1-9]00)|text-decoration:(?:none|underline|line-through|underline line-through))$/;

/** One dictionary per build. IDs are independent of document and render order. */
export class CodeStyles {
  private readonly ids = new Map<string, string>();
  private readonly styles = new Map<string, string>();
  private readonly used = new Set<string>();

  readonly write = (style: string): string | undefined => {
    const existing = this.ids.get(style);
    if (existing !== undefined) return existing;
    const [light, dark, ...rest] = style.split(';');
    if (!light?.startsWith('--shiki-light:') || !color.test(light) ||
        !dark?.startsWith('--shiki-dark:') || !color.test(dark) ||
        !rest.every(property => typography.test(property))) return undefined;
    const id = createHash('sha256').update(style).digest('base64url').slice(0, 6);
    if (this.styles.has(id)) throw new Error(`Conflicting code token style: ${id}`);
    this.ids.set(style, id);
    this.styles.set(id, style);
    return id;
  };

  // A custom layout can omit the compiled article or render only part of it.
  markUsed(id: string): void {
    if (this.styles.has(id)) this.used.add(id);
  }

  css(): string {
    return [...this.used].sort().map(id => `.shiki span[data-lt="${id}"]{${this.styles.get(id)}}\n`).join('');
  }
}
