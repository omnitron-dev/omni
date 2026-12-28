import type { MathEnvType, MathEnvironmentAttributes } from '../math/environments.js';

/** A single append-only namespace shared by all fragments of one document. */
export class DocumentAnchors {
  private headingSuffixes?: Map<string, number>;
  private mathSuffixes?: Map<string, number>;

  constructor(private readonly used = new Set<string>()) {}

  private reserve(base: string, first: 1 | 2): string {
    let id = base;
    if (this.used.has(base)) {
      // Headings may still claim -1 after math has taken -2. In either
      // sequence, recheck the next candidate against *all* occupied IDs.
      const cursors = first === 1 ? (this.headingSuffixes ??= new Map()) : (this.mathSuffixes ??= new Map());
      let suffix = cursors.get(base) ?? first;
      do {
        id = `${base}-${suffix++}`;
      } while (this.used.has(id));
      cursors.set(base, suffix);
    }
    this.used.add(id);
    return id;
  }

  heading(base: string, exact: boolean): string | undefined {
    if (exact && this.used.has(base)) return undefined;
    return this.reserve(base, 1);
  }

  math(envType: MathEnvType, attrs: MathEnvironmentAttributes, index: number): string {
    if (attrs.id) {
      this.used.add(attrs.id);
      return attrs.id;
    }
    const titlePart = attrs.title
      ? attrs.title
          .toLowerCase()
          .replace(/<[^>]+>/g, '')
          .replace(/[^\p{L}\p{N}]+/gu, '-')
          .replace(/(^-|-$)/g, '')
      : String(index);
    return this.reserve(`${envType}-${titlePart || index}`, 2);
  }
}
