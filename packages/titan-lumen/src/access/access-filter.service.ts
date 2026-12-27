import { createHash } from 'node:crypto';
import { Injectable } from '@omnitron-dev/titan';
import {
  createDocumentAccessPredicate,
  projectDocumentAccess,
  parseDocumentSync,
  parseSafeFrontmatter,
  toCleanMarkdown,
  type DocumentAccessOptions,
  type LumenDocumentAst,
} from '@omnitron-dev/lumen-ast';

export function extractDocumentMetadata(content: string): { id?: string; title?: string; access: string } {
  const parsed = parseSafeFrontmatter(content);
  const { id, title, access } = parsed.frontmatter;
  return {
    id,
    title,
    access: parsed.diagnostics.some((diagnostic) => diagnostic.severity === 'error')
      ? 'restricted'
      : (access ?? 'public'),
  };
}

export function extractDocumentAccess(content: string): string {
  return extractDocumentMetadata(content).access;
}

@Injectable()
export class AccessFilterService {
  // A full projection visits every access declaration. Retain only those
  // levels, never the source, AST, roles, or a previous caller's decision.
  private readonly requirements = new Map<string, readonly string[]>();

  constructor(private readonly options: DocumentAccessOptions = {}) {}

  isAllowed(userRoles: string[], accessLevel?: unknown): boolean {
    return createDocumentAccessPredicate(userRoles, this.options)(accessLevel);
  }

  filterSections<T extends { access?: string; level?: string }>(sections: T[], userRoles: string[]): T[] {
    const allows = createDocumentAccessPredicate(userRoles, this.options);
    return sections.filter((section) => allows(Object.hasOwn(section, 'access') ? section.access : section.level));
  }

  /** Authoring requires every section. Recheck the current grants and the
   * caller's document-level restriction even on an unchanged cursor poll. */
  canReadEntireDocument(content: string, userRoles: string[], explicitAccess?: string): boolean {
    // A host projection may enforce additional, dynamic rules that cannot
    // be represented by the document's static access levels.
    if (this.projectContent !== AccessFilterService.prototype.projectContent) {
      const projected = this.projectContent(content, userRoles, explicitAccess);
      return projected.allowed && !projected.strippedAny && projected.content !== null;
    }
    const key = createHash('sha256').update(content, 'utf16le').digest('hex');
    const allows = createDocumentAccessPredicate(userRoles, this.options);
    if (!allows(explicitAccess)) return false;
    const known = this.requirements.get(key);
    if (known) return known.every(allows);

    const levels = new Set<string>();
    let cacheable = true;
    const result = projectDocumentAccess(parseDocumentSync(content), level => {
      if (!allows(level)) return false;
      if (level !== undefined) {
        if (typeof level !== 'string' || level.length > 64 || levels.size >= 16) cacheable = false;
        else levels.add(level);
      }
      return true;
    });
    if (!result.allowed || result.strippedAny) return false;
    if (cacheable) {
      if (this.requirements.size >= 32) this.requirements.delete(this.requirements.keys().next().value!);
      this.requirements.set(key, [...levels]);
    }
    return true;
  }

  projectContent(content: string, userRoles: string[], explicitAccess?: string) {
    const allows = createDocumentAccessPredicate(userRoles, this.options);
    const result = projectDocumentAccess(
      parseDocumentSync(content),
      (access) => allows(explicitAccess) && allows(access)
    );
    return {
      ...result,
      content: result.allowed
        ? result.strippedAny
          ? toCleanMarkdown(result.ast, { includeFrontmatter: true })
          : content
        : null,
    };
  }

  filterRawMarkdownContent(content: string, userRoles: string[], explicitAccess?: string): string | null {
    return this.projectContent(content, userRoles, explicitAccess).content;
  }

  filterAst(ast: LumenDocumentAst, userRoles: string[]): LumenDocumentAst {
    return projectDocumentAccess(ast, createDocumentAccessPredicate(userRoles, this.options)).ast;
  }
}
