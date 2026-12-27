import { posix } from 'node:path';
import { preparePublication, PublicationIndex } from './publications.js';
import { corpusDocumentRoute, markdownMirrorPath } from './routes.js';
import type {
  CorpusDocument,
  CorpusMathClaim,
  CorpusMathObject,
  CorpusMathOccurrence,
  CorpusMathSupport,
  AnchorResolutionResult,
  LinkResolutionResult,
  OutdatedTranslation,
} from './types.js';

function normalizeSlashPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.?\//, '');
}

function stripDocExtension(p: string): string {
  return p.replace(/\.(pdx|mdx?)$/, '');
}

function translationSourceId(doc: CorpusDocument): string {
  const id = doc.frontmatter?.['canonicalId'];
  if (typeof id === 'string') return id;
  const prefix = `${doc.locale}/`;
  return doc.id.startsWith(prefix) ? doc.id.slice(prefix.length) : doc.id;
}

function docContainsAnchor(doc: CorpusDocument, anchor: string): boolean {
  if (!anchor) return false;
  if (Array.isArray(doc.anchors) && doc.anchors.includes(anchor)) {
    return true;
  }
  if (Array.isArray(doc.headers) && doc.headers.some((h) => h.id === anchor)) {
    return true;
  }
  if (Array.isArray(doc.mathObjects) && doc.mathObjects.some((m) => m.id === anchor)) {
    return true;
  }
  return false;
}

interface DocumentMatch {
  doc: CorpusDocument;
  ordinal: number;
}

/** One lazy snapshot per graph revision. First-insertion priority applies
 * across direct and index paths, and across route and mirror aliases. */
function indexSources(documents: Iterable<CorpusDocument>) {
  const relative = new Map<string, CorpusDocument>();
  const raw = new Map<string, DocumentMatch>();
  const exact = new Map<string, DocumentMatch>();
  const suffix = new Map<string, CorpusDocument | undefined>();
  let ordinal = 0;
  for (const doc of documents) {
    const match = { doc, ordinal: ordinal++ };
    const stem = stripDocExtension(normalizeSlashPath(doc.path));
    if (!relative.has(stem)) relative.set(stem, doc);
    if (stem.endsWith('/index')) {
      const parent = stem.slice(0, -6);
      if (!relative.has(parent)) relative.set(parent, doc);
    }
    if (!raw.has(doc.path)) raw.set(doc.path, match);
    if (!exact.has(doc.path)) exact.set(doc.path, match);
    if (!exact.has(stem)) exact.set(stem, match);
    if (doc.routePath) {
      const route = doc.routePath.replace(/^\.?\//, '');
      if (!raw.has(doc.routePath)) raw.set(doc.routePath, match);
      if (!exact.has(route)) exact.set(route, match);
    }
    for (let slash = stem.indexOf('/'); slash !== -1; slash = stem.indexOf('/', slash + 1)) {
      const key = stem.slice(slash + 1);
      suffix.set(key, suffix.has(key) ? undefined : doc);
    }
  }
  return { relative, raw, exact, suffix };
}

export class CorpusGraph {
  private sources: ReturnType<typeof indexSources> | undefined;
  private routes: Map<string, CorpusDocument> | undefined;
  private readonly documents = new Map<string, CorpusDocument>();
  private readonly mathObjects = new Map<string, Map<string | undefined, CorpusMathObject>>();
  private publications = new PublicationIndex();
  private readonly docMathObjects = new Map<string, Set<string>>();
  private readonly backlinksIndex = new Map<string, Set<string>>();
  private readonly docDependencies = new Map<string, Set<string>>();
  private readonly translations = new Map<string, Map<string, CorpusDocument>>();

  addDocument(doc: CorpusDocument): void {
    // Validate all declarations before detaching the previous revision.
    const declarations = new Map<string, CorpusMathObject>();
    const occurrences: CorpusMathOccurrence[] = [];
    for (const math of doc.mathObjects ?? []) {
      if (declarations.has(math.id)) {
        throw new Error(`Duplicate math object ID "${math.id}" declared multiple times in document "${doc.id}"`);
      }
      const owners = this.mathObjects.get(math.id);
      if (math.publication !== undefined) {
        const occurrence = preparePublication(doc, math);
        occurrences.push(occurrence);
        declarations.set(math.id, Object.freeze({ ...math, docId: doc.id, publication: occurrence }));
        // Publication anchors and legacy global IDs cannot share a bucket.
        if (owners?.values().next().value?.publication) continue;
      } else {
        declarations.set(math.id, { ...math, docId: doc.id });
      }
      for (const [owner, other] of owners ?? []) {
        if (owner === doc.id) continue;
        const locale = owner && this.documents.get(owner)?.locale;
        if (!other.publication && !math.publication && locale && doc.locale && locale !== doc.locale) continue;
        throw new Error(`Duplicate math object ID "${math.id}" is already owned by document "${owner ?? 'unknown'}"`);
      }
    }

    // Audience projections re-index these documents. Keep their evidence on the
    // same validated revision as the publication index while allowing AST edits.
    if (occurrences.length) {
      const mathObjects = Array.from(declarations.values(), (math) => Object.freeze(math));
      doc = { ...doc, mathObjects };
      Object.freeze(mathObjects);
      Object.defineProperty(doc, 'mathObjects', { writable: false, configurable: false });
    }
    const currentMathIds = new Set(declarations.keys());
    this.detach(doc.id, currentMathIds);
    this.documents.set(doc.id, doc);
    this.publications.replace(doc.id, occurrences);
    for (const math of declarations.values()) {
      const owners = this.mathObjects.get(math.id) ?? new Map<string | undefined, CorpusMathObject>();
      owners.set(doc.id, math);
      this.mathObjects.set(math.id, owners);
    }
    this.docMathObjects.set(doc.id, currentMathIds);

    // Register forward dependencies and backlinks.
    const currentDeps = new Set<string>();
    const registerDep = (depId: string) => {
      currentDeps.add(depId);
      let bl = this.backlinksIndex.get(depId);
      if (!bl) {
        bl = new Set();
        this.backlinksIndex.set(depId, bl);
      }
      bl.add(doc.id);
    };

    if (doc.relations?.dependsOn) {
      for (const dep of doc.relations.dependsOn) {
        registerDep(dep);
      }
    }

    const fmDeps = doc.frontmatter?.['dependsOn'];
    if (Array.isArray(fmDeps)) {
      for (const dep of fmDeps) {
        if (typeof dep === 'string') {
          registerDep(dep);
        }
      }
    }

    this.docDependencies.set(doc.id, currentDeps);

    if (doc.locale) {
      const canonical = translationSourceId(doc);
      if (!this.translations.has(canonical)) this.translations.set(canonical, new Map());
      this.translations.get(canonical)!.set(doc.id, doc);
    }
  }

  private detach(id: string, retained?: Set<string>): void {
    this.sources = undefined;
    this.routes = undefined;
    for (const dep of this.docDependencies.get(id) ?? []) {
      const links = this.backlinksIndex.get(dep);
      if (links?.delete(id) && !links.size) this.backlinksIndex.delete(dep);
    }
    this.docDependencies.delete(id);
    for (const mathId of this.docMathObjects.get(id) ?? []) {
      if (retained?.has(mathId)) continue;
      const owners = this.mathObjects.get(mathId);
      if (owners?.delete(id) && !owners.size) this.mathObjects.delete(mathId);
    }
    this.docMathObjects.delete(id);
    const doc = this.documents.get(id);
    if (doc?.locale) {
      const canonical = translationSourceId(doc);
      const translations = this.translations.get(canonical);
      if (translations?.delete(id) && !translations.size) this.translations.delete(canonical);
    }
  }

  /** Keep incoming references so a returning source can satisfy them again. */
  removeDocument(id: string): boolean {
    if (!this.documents.has(id)) return false;
    this.detach(id);
    this.publications.replace(id, []);
    return this.documents.delete(id);
  }

  addMathObject(math: CorpusMathObject): void {
    const owners = this.mathObjects.get(math.id) ?? new Map<string | undefined, CorpusMathObject>();
    if (math.publication !== undefined || owners.get(math.docId)?.publication) {
      throw new Error('Register math publications with addDocument');
    }
    if (owners.size && !owners.has(math.docId)) {
      throw new Error(
        `Duplicate math object ID "${math.id}" is already owned by document "${owners.keys().next().value ?? 'unknown'}"`
      );
    }

    owners.set(math.docId, math);
    this.mathObjects.set(math.id, owners);
    if (math.docId) {
      let ids = this.docMathObjects.get(math.docId);
      if (!ids) {
        ids = new Set();
        this.docMathObjects.set(math.docId, ids);
      }
      ids.add(math.id);
    }
  }

  getDocument(id: string): CorpusDocument | undefined {
    return this.documents.get(id);
  }

  getAllDocuments(): CorpusDocument[] {
    return Array.from(this.documents.values());
  }

  getBacklinks(id: string): string[] {
    return Array.from(this.backlinksIndex.get(id) ?? []);
  }

  resolveMathRef(targetId: string, docId?: string): CorpusMathObject | undefined {
    const owners = this.mathObjects.get(targetId);
    if (!owners || docId !== undefined) return owners?.get(docId);
    const first = owners.values().next().value;
    return first?.publication && owners.size > 1 ? undefined : first;
  }

  /** A bare object ID enumerates all scopes and fingerprints. A claim selects just one. */
  getMathOccurrences(target: string | CorpusMathClaim): CorpusMathOccurrence[] {
    return this.publications.occurrences(target);
  }

  getMathDependents(premise: CorpusMathClaim): CorpusMathOccurrence[] {
    return this.publications.citing(premise);
  }

  getMathSupport(claim: CorpusMathClaim): CorpusMathSupport {
    return this.publications.support(claim);
  }

  /**
   * Resolves a relative link against the directory of `fromDoc` when `fromDoc` exists.
   */
  private findDocumentRelativeToSource(fromDoc: CorpusDocument, rawDocPart: string): CorpusDocument | undefined {
    const slashHref = rawDocPart.replace(/\\/g, '/').trim();
    if (!slashHref || slashHref.startsWith('/')) {
      return undefined;
    }

    const normFromPath = normalizeSlashPath(fromDoc.path);
    const fromDir = posix.dirname(normFromPath);
    const joined = fromDir === '.' ? posix.normalize(slashHref) : posix.normalize(posix.join(fromDir, slashHref));

    if (!joined || joined === '.' || joined.startsWith('..')) {
      return undefined;
    }

    const joinedStem = stripDocExtension(joined).replace(/\/$/, '');
    this.sources ??= indexSources(this.documents.values());
    return this.sources.relative.get(joinedStem);
  }

  /**
   * Helper to look up a document by exact ID, exact path, normalized path stem,
   * routePath, or unambiguous path segment suffix.
   */
  private findDocumentByRef(ref: string): CorpusDocument | undefined {
    if (!ref || ref.trim() === '') {
      return undefined;
    }
    const slashRef = ref.replace(/\\/g, '/').trim();
    if (slashRef.startsWith('/')) {
      const path = slashRef.replace(/\/$/, '') || '/';
      if (!this.routes) {
        const routes = new Map<string, CorpusDocument>();
        for (const doc of this.documents.values()) {
          const route = corpusDocumentRoute(doc);
          const mirror = markdownMirrorPath(route);
          if (!routes.has(route)) routes.set(route, doc);
          if (!routes.has(mirror)) routes.set(mirror, doc);
        }
        this.routes = routes;
      }
      const routed = this.routes.get(path);
      if (routed) return routed;
    }
    const clean = stripDocExtension(slashRef).replace(/^\.?\//, '');
    if (!clean || clean === '.' || clean.startsWith('..')) {
      return undefined;
    }

    // 1. Direct ID match (O(1))
    const byId = this.documents.get(clean);
    if (byId) return byId;

    this.sources ??= indexSources(this.documents.values());
    const raw = this.sources.raw.get(slashRef);
    const exact = this.sources.exact.get(clean);
    if (raw && (!exact || raw.ordinal < exact.ordinal)) return raw.doc;
    if (exact) return exact.doc;
    return this.sources.suffix.get(clean);
  }

  resolveAnchor(href: string, fromDocId?: string): AnchorResolutionResult {
    if (!href || href.trim() === '') {
      return { resolved: false };
    }

    const hashIdx = href.indexOf('#');
    const docPart = (hashIdx === -1 ? href : href.slice(0, hashIdx)).trim();
    const anchorPart = hashIdx === -1 ? undefined : href.slice(hashIdx + 1).trim();

    // "#install" targets this page. "/#install" targets the home page.
    if (!docPart) {
      if (!anchorPart || anchorPart.length === 0) {
        return { resolved: false };
      }

      if (fromDocId !== undefined) {
        const sourceDoc = this.documents.get(fromDocId);
        if (sourceDoc && docContainsAnchor(sourceDoc, anchorPart)) {
          return { resolved: true, targetDocId: sourceDoc.id, anchor: anchorPart };
        }
        return {
          resolved: false,
          ...(sourceDoc ? { targetDocId: sourceDoc.id } : {}),
          anchor: anchorPart,
        };
      }

      // When fromDocId is omitted, verify that at least one document in the corpus owns this anchor
      for (const doc of this.documents.values()) {
        if (docContainsAnchor(doc, anchorPart)) {
          return { resolved: true, anchor: anchorPart };
        }
      }

      return { resolved: false, anchor: anchorPart };
    }

    // Cross-document reference (with optional `#anchor`)
    let targetDoc: CorpusDocument | undefined;
    if (fromDocId !== undefined) {
      const linkRes = this.resolveLink(fromDocId, docPart);
      if (linkRes.resolved && linkRes.targetDocId) {
        targetDoc = this.documents.get(linkRes.targetDocId);
      }
    } else {
      targetDoc = this.findDocumentByRef(docPart);
    }

    if (targetDoc) {
      if (anchorPart !== undefined) {
        if (!anchorPart) {
          return { resolved: false, targetDocId: targetDoc.id };
        }
        if (docContainsAnchor(targetDoc, anchorPart)) {
          return { resolved: true, targetDocId: targetDoc.id, anchor: anchorPart };
        }
        return { resolved: false, targetDocId: targetDoc.id, anchor: anchorPart };
      }
      return { resolved: true, targetDocId: targetDoc.id };
    }

    return { resolved: false };
  }

  resolveLink(fromDocId: string, href: string): LinkResolutionResult {
    if (!href || href.trim() === '') {
      return { resolved: false };
    }

    const docPart = (href.split('#')[0] ?? '').trim();
    if (!docPart) {
      return { resolved: false };
    }

    const slashDocPart = docPart.replace(/\\/g, '/');
    const isExplicitRelative = slashDocPart.startsWith('./') || slashDocPart.startsWith('../');
    const fromDoc = fromDocId ? this.documents.get(fromDocId) : undefined;

    // 1. Resolve relative to source document's directory first when `fromDoc` exists in the graph
    if (fromDoc && !slashDocPart.startsWith('/')) {
      const relativeMatch = this.findDocumentRelativeToSource(fromDoc, slashDocPart);
      if (relativeMatch) {
        return { resolved: true, targetDocId: relativeMatch.id };
      }
      // Explicit `./` or `../` from a known source document must NOT fall back to unrelated directories
      if (isExplicitRelative) {
        return { resolved: false };
      }
    }

    // 2. Fallback to exact ID / corpus path / unambiguous suffix resolution
    const found = this.findDocumentByRef(slashDocPart);
    if (found) {
      return { resolved: true, targetDocId: found.id };
    }

    return { resolved: false };
  }

  getTopologicalOrder(): string[] {
    const adj = new Map<string, Set<string>>();
    const inDegree = new Map<string, number>();

    for (const id of this.documents.keys()) {
      adj.set(id, new Set());
      inDegree.set(id, 0);
    }

    for (const [fromId, doc] of this.documents.entries()) {
      // Gather dependencies from relations and frontmatter
      const rawDeps: string[] = [];
      if (doc.relations?.dependsOn && Array.isArray(doc.relations.dependsOn)) {
        rawDeps.push(...doc.relations.dependsOn);
      }
      const fmDeps = doc.frontmatter?.['dependsOn'];
      if (Array.isArray(fmDeps)) {
        for (const dep of fmDeps) {
          if (typeof dep === 'string') {
            rawDeps.push(dep);
          }
        }
      }

      // Deduplicate dependencies via Set before in-degree calculations
      const uniqueDeps = new Set(rawDeps);
      for (const dep of uniqueDeps) {
        if (adj.has(dep)) {
          adj.get(dep)!.add(fromId);
          inDegree.set(fromId, (inDegree.get(fromId) ?? 0) + 1);
        }
      }
    }

    const queue: string[] = [];
    for (const [id, deg] of inDegree.entries()) {
      if (deg === 0) queue.push(id);
    }

    const order: string[] = [];
    while (queue.length > 0) {
      const curr = queue.shift()!;
      order.push(curr);

      for (const neighbor of adj.get(curr) ?? []) {
        const newDeg = (inDegree.get(neighbor) ?? 1) - 1;
        inDegree.set(neighbor, newDeg);
        if (newDeg === 0) {
          queue.push(neighbor);
        }
      }
    }

    // Safety for cyclic graphs: append remaining unvisited nodes deterministically without hanging
    if (order.length < this.documents.size) {
      for (const id of this.documents.keys()) {
        if (!order.includes(id)) {
          order.push(id);
        }
      }
    }

    return order;
  }

  detectMathCycles(): string[][] {
    const cycles: string[][] = [];
    const visited = new Set<string>();
    const inStack = new Set<string>();
    const stack: string[] = [];

    const dfs = (nodeId: string) => {
      visited.add(nodeId);
      inStack.add(nodeId);
      stack.push(nodeId);

      const mathObj = this.resolveMathRef(nodeId);
      const deps = mathObj?.dependsOn ?? [];

      for (const depId of deps) {
        if (!visited.has(depId)) {
          if (this.mathObjects.has(depId)) {
            dfs(depId);
          }
        } else if (inStack.has(depId)) {
          const cycleStartIdx = stack.indexOf(depId);
          if (cycleStartIdx !== -1) {
            cycles.push([...stack.slice(cycleStartIdx), depId]);
          }
        }
      }

      stack.pop();
      inStack.delete(nodeId);
    };

    for (const id of this.mathObjects.keys()) {
      if (!visited.has(id)) {
        dfs(id);
      }
    }

    return cycles;
  }

  getOutdatedTranslations(): OutdatedTranslation[] {
    const outdated: OutdatedTranslation[] = [];

    for (const [canonicalId, locMap] of this.translations.entries()) {
      const canonicalDoc = this.documents.get(canonicalId);
      const canonicalSha = canonicalDoc?.hash;

      const reported = new Set<string>();
      for (const locDoc of locMap.values()) {
        const locale = locDoc.locale;
        if (!locale || reported.has(locale)) continue;
        const locRefSha = (locDoc.frontmatter?.['canonicalSha256'] as string | undefined) ?? locDoc.hash;
        if (canonicalSha && locRefSha && canonicalSha !== locRefSha) {
          reported.add(locale);
          outdated.push({ locale, canonicalId });
        }
      }
    }

    return outdated;
  }

  invalidate(docId: string): Set<string> {
    const affected = new Set<string>([docId]);
    const queue = [docId];

    while (queue.length > 0) {
      const curr = queue.shift()!;
      const dependents = this.backlinksIndex.get(curr) ?? [];
      for (const dep of dependents) {
        if (!affected.has(dep)) {
          affected.add(dep);
          queue.push(dep);
        }
      }
    }

    return affected;
  }

  clear(): void {
    this.sources = undefined;
    this.routes = undefined;
    this.publications = new PublicationIndex();
    this.documents.clear();
    this.mathObjects.clear();
    this.docMathObjects.clear();
    this.backlinksIndex.clear();
    this.docDependencies.clear();
    this.translations.clear();
  }

  size(): number {
    return this.documents.size;
  }
}
