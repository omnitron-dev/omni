import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { extname, resolve } from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import ts from 'typescript';
import { Injectable, Service } from '@omnitron-dev/titan';
import { Public, getCurrentInvocationContext, type Netron } from '@omnitron-dev/titan/netron';
import { Errors } from '@omnitron-dev/titan/errors';
import { parseDocument, type LumenNode } from '@omnitron-dev/lumen-ast';
import { PLAYGROUND_LIMITS } from '@omnitron-dev/lumen-ast/execution/limits';
import { DEFAULT_DOCS_DIR } from './constants.js';
import { isCanonicalDocumentPath, readCorpusFile, scanCorpusFiles } from './corpus-files.js';
import {
  AccessFilterService,
  extractDocumentAccess,
  extractDocumentMetadata,
} from './access/access-filter.service.js';
import { LiveEditService } from './live/live-edit.service.js';
import { overviewFilter } from './live/review-overview.js';
import { theoremIdentity } from './live/publication-index.js';
import { resetPage } from './live/range.js';
import { LiveEditSubscriptions } from './live/subscriptions.js';
import type {
  LumenModuleOptions,
  LumenServiceContract,
  LiveDiscussion,
  LiveDiscussionCursor,
  LiveDiscussionKey,
  LiveDiscussionPage,
  LiveDiscussionResult,
  LiveDiscussionWrite,
  LiveMentionPage,
  LiveMentionQuery,
  LiveNotificationCursor,
  LiveNotificationKey,
  LiveNotificationPage,
  LiveInboxBoundary,
  LiveInboxCursor,
  LiveInboxKey,
  LiveInboxPage,
  LiveInboxReceipt,
  LiveEditCursor,
  LiveEditPage,
  LiveEditPayload,
  LiveEditResult,
  LiveEditSubscription,
  LiveRevision,
  LiveRevisionCursor,
  LiveRevisionKey,
  LiveRevisionPage,
  LiveRevisionRestore,
  LiveSuggestionCursor,
  LiveSuggestionPage,
  LiveSuggestionResult,
  LiveSuggestionWrite,
  LiveWorkflow,
  LiveReviewerPage,
  LiveReviewerSelection,
  LiveReviewerProposal,
  LiveReviewAnalytics,
  LiveReviewOverview,
  LiveReviewOverviewRequest,
  LiveRouteCreate,
  LiveRouteReceipt,
  LiveReviewerQuery,
  LiveWorkflowCursor,
  LiveWorkflowKey,
  LiveWorkflowPage,
  LiveWorkflowResult,
  LiveWorkflowWrite,
  PublishedDocument,
  LiveSelectionUpdate,
  LiveSelectionResult,
  LumenEditableDocument,
  PlaygroundResult,
  SearchOptions,
  SearchResult,
  SymbolContract,
  TheoremGraphData,
} from './types.js';

export const MAX_PLAYGROUND_CODE_BYTES = PLAYGROUND_LIMITS.codeBytes;
export const PLAYGROUND_EXECUTION_TIMEOUT_MS = PLAYGROUND_LIMITS.timeoutMs;
export const PLAYGROUND_WALL_TIMEOUT_MS = 5000;
const MAX_ACTIVE_PLAYGROUNDS = 4;
export const MAX_DOC_FILE_BYTES = 5 * 1024 * 1024; // 5 MiB
const MAX_SOURCE_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB

const ALLOWED_DOC_EXTENSIONS = new Set(['.pdx', '.md', '.mdx']);
const ALLOWED_TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts']);

// The bootstrap is trusted host code; user code is data evaluated only by WASM.
const PLAYGROUND_WORKER_SCRIPT = `
const { parentPort, workerData } = require('node:worker_threads');
import(workerData.engine).then(async ({ evaluatePlayground }) => {
  try {
    parentPort.postMessage({ ok: true, result: await evaluatePlayground(workerData.code) });
  } catch (error) {
    parentPort.postMessage({ ok: false, error: String(error?.message ?? error).slice(0, 2048) });
  }
}).catch(error => parentPort.postMessage({ ok: false, error: String(error?.message ?? error).slice(0, 2048) }));
`;

function cloneModuleOptions(opts: LumenModuleOptions): LumenModuleOptions {
  const cloned: LumenModuleOptions = { ...opts };
  if (opts.accessFilter) {
    cloned.accessFilter = {
      ...opts.accessFilter,
      ...(opts.accessFilter.grants ? { grants: { ...opts.accessFilter.grants } } : {}),
    };
  }
  if (opts.corpusLimits) cloned.corpusLimits = { ...opts.corpusLimits };
  if (opts.liveEdit) {
    cloned.liveEdit = { ...opts.liveEdit };
  }
  return cloned;
}

function extractFirstHeading(content: string): string | undefined {
  const match = content.match(/^#\s+(.+)$/m);
  return match?.[1]?.trim();
}

function stripFrontmatter(content: string): string {
  if (!content.startsWith('---')) {
    return content;
  }
  const match = content.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
  return match ? content.slice(match[0].length) : content;
}

function inferKbEntryAccess(content: string, tags: string[]): string {
  const fmAccess = extractDocumentAccess(content);
  if (fmAccess !== 'public') {
    return fmAccess;
  }
  for (const tag of tags) {
    const normalized = tag.toLowerCase().trim();
    if (normalized === 'confidential' || normalized === 'access:confidential') {
      return 'confidential';
    }
    if (normalized === 'internal' || normalized === 'access:internal') {
      return 'internal';
    }
  }
  return 'public';
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) {
    return false;
  }
  const modifiers = ts.getModifiers(node);
  return Boolean(modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function extractSymbolFromSourceFile(
  sourceFile: ts.SourceFile,
  targetSymbol: string,
  displayPath: string
): SymbolContract | null {
  const sourceText = sourceFile.text;

  for (const stmt of sourceFile.statements) {
    if (ts.isClassDeclaration(stmt) && stmt.name?.text === targetSymbol && hasExportModifier(stmt)) {
      const methods: Record<string, unknown> = {};
      for (const member of stmt.members) {
        const isPrivateOrProtected =
          ts.canHaveModifiers(member) &&
          Boolean(
            ts
              .getModifiers(member)
              ?.some((m) => m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword)
          );
        if (isPrivateOrProtected || (member.name && ts.isPrivateIdentifier(member.name))) {
          continue;
        }
        if ((ts.isMethodDeclaration(member) || ts.isPropertyDeclaration(member)) && member.name) {
          const memberName = member.name.getText(sourceFile);
          const memberType = member.type ? member.type.getText(sourceFile) : 'unknown';
          methods[memberName] = memberType;
        }
      }
      return {
        name: targetSymbol,
        kind: 'class',
        filePath: displayPath,
        signatures: [`class ${targetSymbol}`],
        ...(Object.keys(methods).length > 0 ? { methods } : {}),
      };
    }

    if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === targetSymbol && hasExportModifier(stmt)) {
      const methods: Record<string, unknown> = {};
      for (const member of stmt.members) {
        if ((ts.isMethodSignature(member) || ts.isPropertySignature(member)) && member.name) {
          const memberName = member.name.getText(sourceFile);
          const memberType = member.type ? member.type.getText(sourceFile) : 'unknown';
          methods[memberName] = memberType;
        }
      }
      return {
        name: targetSymbol,
        kind: 'interface',
        filePath: displayPath,
        signatures: [`interface ${targetSymbol}`],
        ...(Object.keys(methods).length > 0 ? { methods } : {}),
      };
    }

    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === targetSymbol && hasExportModifier(stmt)) {
      const start = stmt.getStart(sourceFile);
      const bodyStart = stmt.body ? stmt.body.getStart(sourceFile) : stmt.getEnd();
      const sig = sourceText
        .slice(start, bodyStart)
        .trim()
        .replace(/^export\s+/, '');
      return {
        name: targetSymbol,
        kind: 'function',
        filePath: displayPath,
        signatures: [sig],
      };
    }

    if (ts.isTypeAliasDeclaration(stmt) && stmt.name.text === targetSymbol && hasExportModifier(stmt)) {
      return {
        name: targetSymbol,
        kind: 'type',
        filePath: displayPath,
        signatures: [
          stmt
            .getText(sourceFile)
            .replace(/^export\s+/, '')
            .split('\n')[0] ?? `type ${targetSymbol}`,
        ],
      };
    }

    if (ts.isEnumDeclaration(stmt) && stmt.name.text === targetSymbol && hasExportModifier(stmt)) {
      return {
        name: targetSymbol,
        kind: 'enum',
        filePath: displayPath,
        signatures: [`enum ${targetSymbol}`],
      };
    }

    if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === targetSymbol) {
          return {
            name: targetSymbol,
            kind: 'const',
            filePath: displayPath,
            signatures: [`const ${targetSymbol}`],
          };
        }
      }
    }
  }

  return null;
}

@Service('Lumen')
@Injectable()
export class LumenService implements LumenServiceContract {
  private readonly options: LumenModuleOptions;
  private readonly accessFilter: AccessFilterService;
  private readonly liveEdit: LiveEditService;
  private readonly subscriptions?: LiveEditSubscriptions;

  constructor(options: LumenModuleOptions = {}, accessFilter?: AccessFilterService, liveEdit?: LiveEditService, netron?: Netron) {
    this.options = cloneModuleOptions(options);
    this.accessFilter = accessFilter ?? new AccessFilterService(this.options.accessFilter);
    this.liveEdit = liveEdit ?? new LiveEditService(this.options.liveEdit);
    if (netron && this.liveEdit.isEnabled())
      this.subscriptions = new LiveEditSubscriptions(netron, this.liveEdit,
        (path, roles) => this.editableState(path, roles),
        async path => {
          const current = await this.liveEdit.getDocumentVersion(path);
          if (current) return current;
          const seed = await this.readDiskSource(path);
          return seed === null ? null : { revision: 0, hash: createHash('sha256').update(seed).digest('hex') };
        }, this.accessFilter);
  }

  onDestroy(): void { this.subscriptions?.dispose(); }

  getOptions(): LumenModuleOptions {
    return cloneModuleOptions(this.options);
  }

  getAccessFilterService(): AccessFilterService {
    return this.accessFilter;
  }

  getLiveEditService(): LiveEditService {
    return this.liveEdit;
  }

  private callerRoles(): string[] {
    return [...(getCurrentInvocationContext()?.auth?.roles ?? ['anonymous'])];
  }

  private requireMutation(method: keyof LumenServiceContract) {
    const invocation = getCurrentInvocationContext();
    if (!invocation?.auth) throw Errors.unauthorized('An authenticated Netron invocation is required');
    if (invocation.serviceName !== 'Lumen' || invocation.methodName !== method) {
      throw Errors.forbidden('The operation must enter through its published Netron method');
    }
    return invocation.auth;
  }

  private requireAuthor(method: keyof LumenServiceContract) {
    const auth = this.requireMutation(method);
    if (!this.liveEdit.isEnabled()) throw Errors.badRequest('Durable authoring is not configured');
    if (!this.liveEdit.canReadWorkflow(auth.roles ?? [])) throw Errors.forbidden('No access to the draft workflow');
    return { userId: auth.userId, roles: auth.roles ?? [] };
  }

  private reader() {
    const auth = getCurrentInvocationContext()?.auth;
    return auth && { userId: auth.userId, roles: auth.roles ?? [] };
  }

  private activeCorpusReads = 0;

  private async withCorpusRead<T>(read: () => Promise<T>): Promise<T> {
    if (this.activeCorpusReads >= 4) throw Errors.tooManyRequests(1);
    this.activeCorpusReads++;
    try { return await read(); }
    finally { this.activeCorpusReads--; }
  }

  private async corpusRoot(directory: string): Promise<string> {
    const root = await realpath(resolve(directory));
    if (!(await stat(root)).isDirectory()) throw new Error('Configured corpus root is not a directory');
    return root;
  }

  private async readDocuments() {
    const inventory = this.liveEdit.isEnabled() ? await this.liveEdit.readCorpus(this.options.corpusLimits, this.reader()) : [];
    const stored = this.liveEdit.workflowEnabled() ? inventory.filter(row => this.permitsPublication(row.content)) : inventory;
    const remainingBytes = (this.options.corpusLimits?.maxBytes ?? 64 * 1024 * 1024) -
      stored.reduce((bytes, document) => bytes + Buffer.byteLength(document.content), 0);
    const files = this.liveEdit.workflowEnabled() ? [] : await scanCorpusFiles(
      await this.corpusRoot(this.options.docsDir ?? DEFAULT_DOCS_DIR), ALLOWED_DOC_EXTENSIONS, MAX_DOC_FILE_BYTES,
      { ...this.options.corpusLimits, maxBytes: remainingBytes }, new Set(stored.map(document => document.docId)));
    files.push(...stored.map(document => ({ path: document.docId, content: document.content })));
    if (files.length > (this.options.corpusLimits?.maxEntries ?? 10_000)) throw new RangeError('Combined corpus entry budget exceeded');
    files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const ids = new Set<string>();
    return files.map(({ path, content }) => {
      const meta = extractDocumentMetadata(content);
      const id = meta.id ?? path;
      if (ids.has(id)) throw new Error('Duplicate document identity in the configured corpus');
      ids.add(id);
      return {
        id,
        title: meta.title ?? extractFirstHeading(stripFrontmatter(content)) ?? path.replace(/\.(pdx|mdx?)$/i, ''),
        path, content, access: meta.access,
      };
    });
  }

  @Public({ auth: { allowAnonymous: true } })
  async search(query: string, searchOptions?: SearchOptions): Promise<SearchResult[]> {
    return this.withCorpusRead(async () => {
      if (!query || typeof query !== 'string' || query.trim().length === 0) {
        return [];
      }

      if (Buffer.byteLength(query) > 4096) throw Errors.badRequest('Search query exceeds 4096 bytes');
      const limit = searchOptions?.limit ?? 10;
      if (!Number.isSafeInteger(limit) || limit < 0 || limit > 100) {
        throw Errors.badRequest('Search limit must be an integer from 0 to 100');
      }
      if (limit === 0) return [];
      const effectiveRoles = this.callerRoles();
      const trimmedQuery = query.trim();
      const lowerQuery = trimmedQuery.toLowerCase();
      const results: SearchResult[] = [];
      const seenIds = new Set<string>();

      // 1. Merge results from @omnitron-dev/kb KnowledgeBase when configured
      if (!this.liveEdit.workflowEnabled() && this.options.knowledgeBase &&
        this.accessFilter.isAllowed(effectiveRoles, this.options.knowledgeBaseAccess ?? 'internal')) {
        try {
          const kbResult = await this.options.knowledgeBase.query(trimmedQuery, { maxResults: limit });
          for (const entry of kbResult.entries ?? []) {
            const entryAccess = inferKbEntryAccess(entry.content ?? '', entry.tags ?? []);
            const { content: projectedContent, strippedAny } = this.accessFilter.projectContent(
              entry.content ?? '', effectiveRoles, entryAccess
            );
            if (projectedContent === null) {
              continue;
            }
            const projectedBody = stripFrontmatter(projectedContent).trim();
            if (
              strippedAny &&
              !entry.title.toLowerCase().includes(lowerQuery) &&
              !projectedBody.toLowerCase().includes(lowerQuery)
            ) {
              continue;
            }
            if (seenIds.has(entry.id)) {
              continue;
            }
            seenIds.add(entry.id);
            results.push({
              documentId: entry.id,
              title: entry.title,
              path: `${entry.module}/${entry.id}`,
              snippet: projectedBody.slice(0, 160),
              score: 0.95,
            });
            if (results.length >= limit) {
              return results;
            }
          }
        } catch (error) {
          throw Errors.internal('Unable to search the configured knowledge base', error as Error);
        }
      }

      try {
        const diskDocs = await this.readDocuments();
        for (const doc of diskDocs) {
          const projectedContent = this.accessFilter.filterRawMarkdownContent(
            doc.content,
            effectiveRoles,
            doc.access
          );
          if (projectedContent === null) {
            continue;
          }

          const bodyText = stripFrontmatter(projectedContent);
          const matchTitle = doc.title.toLowerCase().includes(lowerQuery);
          const matchContent = bodyText.toLowerCase().includes(lowerQuery);
          const matchPath = doc.path.toLowerCase().includes(lowerQuery);

          if (matchTitle || matchContent || matchPath) {
            if (!seenIds.has(doc.id)) {
              seenIds.add(doc.id);
              results.push({
                documentId: doc.id,
                title: doc.title,
                path: doc.path,
                snippet: bodyText.trim().slice(0, 160),
                score: matchTitle ? 1.0 : 0.85,
              });
            }
          }

          if (results.length >= limit) {
            return results;
          }
        }
      } catch (error) {
        throw Errors.internal('Unable to read the configured documentation corpus', error as Error);
      }

      return results;
    });
  }

  private activePlaygrounds = 0;

  @Public({ auth: { permissions: ['lumen.playground.execute'] } })
  async executePlayground(code: string): Promise<PlaygroundResult> {
    this.requireMutation('executePlayground');
    if (typeof code !== 'string') {
      return { code: String(code), result: null, error: 'Code must be a string' };
    }

    if (this.options.enablePlayground === false) {
      return {
        code,
        result: null,
        error: 'Playground execution is disabled',
      };
    }

    if (Buffer.byteLength(code, 'utf8') > MAX_PLAYGROUND_CODE_BYTES) {
      return {
        code,
        result: null,
        error: `Playground code exceeds maximum size limit of ${MAX_PLAYGROUND_CODE_BYTES} bytes`,
      };
    }

    if (this.activePlaygrounds >= MAX_ACTIVE_PLAYGROUNDS) throw Errors.tooManyRequests(Math.ceil(PLAYGROUND_WALL_TIMEOUT_MS / 1000));
    this.activePlaygrounds++;
    return new Promise<PlaygroundResult>((resolvePromise) => {
      let settled = false;
      let worker: Worker | undefined;

      const finish = (outcome: PlaygroundResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(wallClockTimer);
        // Capacity is released only after the physical worker has exited.
        const release = () => { this.activePlaygrounds--; resolvePromise(outcome); };
        if (worker) void worker.terminate().then(release, release);
        else release();
      };

      const wallClockTimer = setTimeout(() => {
        finish({
          code,
          result: null,
          error: `Script execution timed out after ${PLAYGROUND_WALL_TIMEOUT_MS}ms`,
        });
      }, PLAYGROUND_WALL_TIMEOUT_MS);
      wallClockTimer.unref?.();

      try {
        worker = new Worker(PLAYGROUND_WORKER_SCRIPT, {
          eval: true,
          execArgv: [],
          workerData: {
            code,
            engine: import.meta.resolve('@omnitron-dev/lumen-ast/execution'),
          },
          env: {},
          resourceLimits: {
            maxOldGenerationSizeMb: 32,
            maxYoungGenerationSizeMb: 8,
            codeRangeSizeMb: 16,
            stackSizeMb: 2,
          },
        });
      } catch (spawnErr: any) {
        finish({
          code,
          result: null,
          error: spawnErr?.message ?? 'Failed to initialize sandbox worker',
        });
        return;
      }

      worker.on('message', (msg: { ok?: boolean; result?: unknown; error?: string }) => {
        if (msg && msg.ok) {
          finish({
            code,
            result: msg.result !== undefined ? msg.result : null,
          });
        } else {
          finish({
            code,
            result: null,
            error: msg?.error ?? 'Execution error',
          });
        }
      });

      worker.on('error', (err: Error) => {
        finish({
          code,
          result: null,
          error: err?.message ?? 'Worker execution error',
        });
      });

      worker.on('exit', (exitCode: number) => {
        if (!settled) {
          finish({
            code,
            result: null,
            error:
              exitCode === 0
                ? 'Sandbox worker exited without returning a result'
                : `Sandbox worker terminated (exit code ${exitCode})`,
          });
        }
      });
    });
  }

  @Public({ auth: { allowAnonymous: true } })
  async getDocument(docPath: string): Promise<string | null> {
    return this.withCorpusRead(async () => {
      if (!isCanonicalDocumentPath(docPath, ALLOWED_DOC_EXTENSIONS)) {
        return null;
      }

      const effectiveRoles = this.callerRoles();
      const candidates = extname(docPath) ? [docPath] : [`${docPath}.pdx`, `${docPath}.md`, `${docPath}.mdx`];
      for (const candidate of candidates) {
        if (this.liveEdit.workflowEnabled()) {
          const snapshot = await this.publication(candidate);
          if (snapshot) return snapshot.content;
          continue;
        }
        const document = await this.readDocumentState(candidate);
        if (document) return this.accessFilter.filterRawMarkdownContent(document.content, effectiveRoles, document.access);
      }
      return null;
    });
  }

  private async readDocumentState(path: string): Promise<LumenEditableDocument | null> {
    if (this.liveEdit.isEnabled()) {
      const stored = await this.liveEdit.getDocument(path);
      if (stored) return { docId: stored.docId, content: stored.content, revision: stored.revision, hash: stored.hash, access: stored.access };
    }
    const content = await this.readDiskSource(path);
    return content === null ? null : {
      docId: path, content, revision: 0, hash: createHash('sha256').update(content).digest('hex'),
      access: extractDocumentAccess(content),
    };
  }

  private async readDiskSource(path: string): Promise<string | null> {
    try {
      const root = await this.corpusRoot(this.options.docsDir ?? DEFAULT_DOCS_DIR);
      return await readCorpusFile(root, path, MAX_DOC_FILE_BYTES);
    } catch (error) {
      throw Errors.internal('Unable to read the configured documentation corpus', error as Error);
    }
  }

  private async editableState(path: string, roles: readonly string[]): Promise<LumenEditableDocument | null> {
    if (!this.liveEdit.canReadWorkflow(roles)) throw Errors.forbidden('No access to the draft workflow');
    const document = await this.readDocumentState(path);
    if (!document) return null;
    if (!this.accessFilter.canReadEntireDocument(document.content, [...roles], document.access))
      throw Errors.forbidden('Editing requires access to the entire document');
    return { ...document, limits: this.liveEdit.limits };
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async getEditableDocument(path: string): Promise<LumenEditableDocument | null> {
    return this.withCorpusRead(async () => {
      const actor = this.requireAuthor('getEditableDocument');
      if (!isCanonicalDocumentPath(path, ALLOWED_DOC_EXTENSIONS) || !extname(path)) {
        throw Errors.badRequest('Editing requires a canonical document path with its extension');
      }
      return this.editableState(path, actor.roles);
    });
  }

  @Public({ auth: { allowAnonymous: true } })
  async getSymbolContract(symbol: string): Promise<SymbolContract | null> {
    return this.withCorpusRead(async () => {
      if (!symbol || typeof symbol !== 'string' || symbol.trim().length === 0) {
        return null;
      }

      if (symbol.length > 512) throw Errors.badRequest('Symbol name exceeds 512 characters');
      const trimmed = symbol.trim();
      const effectiveRoles = this.callerRoles();

      // 1. Check @omnitron-dev/kb KnowledgeBase first when provided
      if (this.options.knowledgeBase && this.accessFilter.isAllowed(effectiveRoles, this.options.knowledgeBaseAccess ?? 'internal')) {
        try {
          const kbSymbol = await this.options.knowledgeBase.getApi(trimmed);
          if (kbSymbol) {
            const methods: Record<string, unknown> = {};
            for (const member of kbSymbol.members ?? []) {
              if (member.visibility !== 'private' && member.visibility !== 'protected') {
                methods[member.name] = member.signature;
              }
            }
            return {
              name: kbSymbol.name,
              kind: kbSymbol.kind,
              filePath: kbSymbol.filePath,
              signatures: kbSymbol.signature ? [kbSymbol.signature] : [],
              ...(Object.keys(methods).length > 0 ? { methods } : {}),
            };
          }
        } catch (error) {
          throw Errors.internal('Unable to inspect the configured knowledge base', error as Error);
        }
      }

      if (this.options.sourceDir && this.accessFilter.isAllowed(effectiveRoles, this.options.sourceAccess ?? 'internal')) {
        try {
          const root = await this.corpusRoot(this.options.sourceDir);
          const files = await scanCorpusFiles(root, ALLOWED_TS_EXTENSIONS, MAX_SOURCE_FILE_BYTES, this.options.corpusLimits);
          for (const { path, content } of files) {
            if (!content.includes(trimmed)) continue;
            const sourceFile = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true);
            const found = extractSymbolFromSourceFile(sourceFile, trimmed, path);
            if (found) return found;
          }
        } catch (error) {
          throw Errors.internal('Unable to inspect the configured source corpus', error as Error);
        }
      }

      return null;
    });
  }

  @Public({ auth: { allowAnonymous: true } })
  async getTheoremGraph(): Promise<TheoremGraphData> {
    return this.withCorpusRead(async () => {
      const effectiveRoles = this.callerRoles();

      try {
        const diskDocs = await this.readDocuments();
        const nodes: TheoremGraphData['nodes'] = [];
        const edges: TheoremGraphData['edges'] = [];
        const nodeIds = new Set<string>();

        const collectSmartRefs = (subNodes: LumenNode[], out: Set<string>): void => {
          for (const child of subNodes) {
            if (!child || typeof child !== 'object') continue;
            if (child.type === 'smartRef') {
              const target = String((child as Record<string, unknown>)['target'] ?? '').trim();
              if (target.length > 0) {
                out.add(target);
              }
            }
            if (Array.isArray(child.children)) {
              collectSmartRefs(child.children, out);
            }
          }
        };

        const VALID_THEOREM_TYPES = new Set<TheoremGraphData['nodes'][number]['type']>([
          'axiom',
          'theorem',
          'definition',
          'lemma',
          'proposition',
          'corollary',
          'hypothesis',
          'remark',
          'example',
        ]);

        const normalizeTheoremType = (raw: string): TheoremGraphData['nodes'][number]['type'] => {
          const lower = raw.toLowerCase() as TheoremGraphData['nodes'][number]['type'];
          return VALID_THEOREM_TYPES.has(lower) ? lower : 'theorem';
        };

        const walkMathEnvs = (astNodes: LumenNode[], defaultStatus: string, docPath: string): void => {
          for (const node of astNodes) {
            if (!node || typeof node !== 'object') continue;
            if (node.type === 'mathEnvironment') {
              const rec = node as Record<string, unknown>;
              const envKind = String(rec['envKind'] ?? 'theorem');
              const id = typeof rec['id'] === 'string' && rec['id'].trim().length > 0 ? rec['id'].trim() : undefined;
              const title =
                typeof rec['title'] === 'string' && rec['title'].trim().length > 0
                  ? rec['title'].trim()
                  : (id ?? envKind);
              const attrs = (rec['attributes'] as Record<string, unknown> | undefined) ?? {};
              const status = typeof attrs['status'] === 'string' ? attrs['status'] : defaultStatus;
              const ofTarget =
                (typeof rec['of'] === 'string' ? rec['of'] : undefined) ??
                (typeof attrs['of'] === 'string' ? attrs['of'] : undefined);

              if (theoremIdentity(node) && id) {
                if (nodeIds.has(id)) throw new Error('Duplicate mathematical identity in the configured corpus');
                nodeIds.add(id);
                nodes.push({ id, type: normalizeTheoremType(envKind), title, status, path: docPath });
              }

              // For :::proof{of="thm-x"} containing @lem:lem-y, record thm-x dependsOn lem-y
              const dependencyOwner = envKind === 'proof' ? ofTarget : id;
              if (dependencyOwner && Array.isArray(node.children)) {
                const refs = new Set<string>();
                collectSmartRefs(node.children, refs);
                for (const refTarget of refs) {
                  if (refTarget !== dependencyOwner) {
                    edges.push({ source: dependencyOwner, target: refTarget, relation: 'dependsOn' });
                  }
                }
              }
            }
            if (Array.isArray(node.children)) {
              walkMathEnvs(node.children, defaultStatus, docPath);
            }
          }
        };

        for (const doc of diskDocs) {
          if (!this.accessFilter.isAllowed(effectiveRoles, doc.access)) {
            continue;
          }
          const ast = await parseDocument(doc.content, doc.path);
          const filtered = this.accessFilter.filterAst(ast, effectiveRoles);
          const docStatus = typeof filtered.frontmatter.status === 'string' ? filtered.frontmatter.status : 'canonical';
          walkMathEnvs(filtered.children, docStatus, doc.path);
        }

        if (nodes.length > 0) {
          const seenEdges = new Set<string>();
          const validEdges = edges.filter((edge) => {
            const key = JSON.stringify([edge.source, edge.target, edge.relation]);
            if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target) || seenEdges.has(key)) return false;
            seenEdges.add(key);
            return true;
          });
          return { nodes, edges: validEdges };
        }
      } catch (error) {
        throw Errors.internal('Unable to read the configured documentation corpus', error as Error);
      }

      return { nodes: [], edges: [] };
    });
  }

  @Public({ transports: ['websocket'], auth: { permissions: ['lumen.documents.write'] } })
  async subscribeLiveEdits(input: LiveEditSubscription & { docId: string }): Promise<LiveEditSubscription> {
    const auth = this.requireMutation('subscribeLiveEdits');
    if (!this.subscriptions) throw Errors.unavailable('Live edit subscriptions require Netron and durable authoring');
    if (!input || Object.keys(input).some(k => k !== 'docId' && k !== 'subscriptionId') ||
      !isCanonicalDocumentPath(input.docId, ALLOWED_DOC_EXTENSIONS) || !extname(input.docId) || !input.docId.isWellFormed())
      throw Errors.badRequest('Expected a subscription ID and a canonical document path');
    return this.subscriptions.subscribe(getCurrentInvocationContext()?.peerId, auth.userId, input);
  }

  @Public({ transports: ['websocket'], auth: { permissions: ['lumen.documents.write'] } })
  async updateLiveSelection(input: LiveSelectionUpdate): Promise<LiveSelectionResult> {
    const actor = this.requireMutation('updateLiveSelection');
    if (!this.subscriptions) throw Errors.unavailable('Live edit subscriptions require Netron and durable authoring');
    return this.subscriptions.update(getCurrentInvocationContext()?.peerId, actor, input);
  }

  @Public({ transports: ['websocket'], auth: { permissions: ['lumen.documents.write'] } })
  async unsubscribeLiveEdits(input: LiveEditSubscription): Promise<{ success: true }> {
    const auth = this.requireMutation('unsubscribeLiveEdits');
    if (!this.subscriptions) throw Errors.unavailable('Live edit subscriptions require Netron and durable authoring');
    if (!input || Object.keys(input).some(k => k !== 'subscriptionId')) throw Errors.badRequest('Expected a subscription ID');
    this.subscriptions.unsubscribe(getCurrentInvocationContext()?.peerId, auth.userId, input.subscriptionId);
    return { success: true };
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async readLiveEdits(cursor: LiveEditCursor): Promise<LiveEditPage> {
    return this.withCorpusRead(async () => {
      const actor = this.requireAuthor('readLiveEdits');
      const page = await this.liveEdit.readLiveEdits(cursor, actor);
      if (page) return page;
      // A disk seed has no history yet. Check access even on an empty cursor read.
      const current = await this.editableState(cursor.docId, actor.roles);
      if (!current) return resetPage(cursor.docId);
      if (current.revision !== 0 || cursor.afterRevision !== 0 || cursor.afterHash !== current.hash)
        return resetPage(cursor.docId);
      return { docId: cursor.docId, changes: [], more: false };
    });
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async listLiveRevisions(cursor: LiveRevisionCursor): Promise<LiveRevisionPage> {
    const actor = this.requireAuthor('listLiveRevisions');
    return this.withCorpusRead(() => this.liveEdit.listLiveRevisions(cursor, actor, path => this.readDiskSource(path)));
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async getLiveRevision(key: LiveRevisionKey): Promise<LiveRevision | null> {
    const actor = this.requireAuthor('getLiveRevision');
    return this.withCorpusRead(() => this.liveEdit.getLiveRevision(key, actor, path => this.readDiskSource(path)));
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async restoreLiveRevision(input: LiveRevisionRestore): Promise<LiveEditResult> {
    const actor = this.requireAuthor('restoreLiveRevision');
    return this.liveEdit.restoreLiveRevision(input, actor);
  }

  private permitsPublication(content: string) {
    // A manually injected authoring service may have different grants.
    return this.accessFilter.canReadEntireDocument(content, this.callerRoles(), extractDocumentAccess(content));
  }

  private async publication(docId: string) {
    const snapshot = await this.liveEdit.getPublishedDocument(docId, this.reader());
    return snapshot && this.permitsPublication(snapshot.content) ? snapshot : null;
  }

  @Public({ auth: { allowAnonymous: true } })
  async getPublishedDocument(docId: string): Promise<PublishedDocument | null> {
    return this.withCorpusRead(() => this.publication(docId));
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async getLiveWorkflow(input: LiveWorkflowKey): Promise<LiveWorkflow | null> {
    const actor = this.requireAuthor('getLiveWorkflow');
    return this.withCorpusRead(() => this.liveEdit.getLiveWorkflow(input, actor, path => this.readDiskSource(path)));
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async createLiveReviewTemplate(input: LiveRouteCreate): Promise<LiveRouteReceipt> {
    const actor = this.requireAuthor('createLiveReviewTemplate');
    return this.withCorpusRead(() => this.liveEdit.createLiveReviewTemplate(input, actor, path => this.readDiskSource(path)));
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async suggestLiveReviewers(input: LiveReviewerSelection): Promise<LiveReviewerProposal> {
    const actor = this.requireAuthor('suggestLiveReviewers');
    return this.withCorpusRead(() => this.liveEdit.suggestLiveReviewers(input, actor, path => this.readDiskSource(path)));
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async getLiveReviewOverview(input: LiveReviewOverviewRequest & Partial<LiveEditSubscription>): Promise<LiveReviewOverview> {
    const actor = this.requireAuthor('getLiveReviewOverview');
    if (!input || typeof input !== 'object' || !Object.hasOwn(input, 'subscriptionId'))
      return this.withCorpusRead(() => this.liveEdit.getLiveReviewOverview(input, actor, this.accessFilter));
    if (!this.subscriptions) throw Errors.unavailable('Review subscriptions require Netron and durable authoring');
    const { subscriptionId, ...query } = input;
    // A subscription may retry after its first snapshot. Keep the same
    // validated calendar and drill-down scope across both attempts.
    const filter = overviewFilter(query);
    const peer = getCurrentInvocationContext()?.peerId;
    return this.withCorpusRead(() => this.subscriptions!.observeOverview(peer, actor.userId, subscriptionId,
      (visible, deadline, signal) => this.liveEdit.getLiveReviewOverview(filter, actor, this.accessFilter, visible, deadline, signal)));
  }

  @Public({ transports: ['websocket'], auth: { permissions: ['lumen.documents.write'] } })
  async subscribeLiveReviewOverview(input: LiveEditSubscription): Promise<LiveEditSubscription> {
    const actor = this.requireAuthor('subscribeLiveReviewOverview');
    if (!this.subscriptions) throw Errors.unavailable('Review subscriptions require Netron and durable authoring');
    return this.subscriptions.subscribeOverview(getCurrentInvocationContext()?.peerId, actor.userId, input);
  }

  @Public({ transports: ['websocket'], auth: { permissions: ['lumen.documents.write'] } })
  async unsubscribeLiveReviewOverview(input: LiveEditSubscription): Promise<{ success: true }> {
    const actor = this.requireMutation('unsubscribeLiveReviewOverview');
    if (!this.subscriptions) throw Errors.unavailable('Review subscriptions require Netron and durable authoring');
    this.subscriptions.unsubscribeOverview(getCurrentInvocationContext()?.peerId, actor.userId, input);
    return { success: true };
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async getLiveReviewAnalytics(input: LiveWorkflowKey & { beforeVersion?: number }): Promise<LiveReviewAnalytics> {
    const actor = this.requireAuthor('getLiveReviewAnalytics');
    return this.withCorpusRead(() => this.liveEdit.getLiveReviewAnalytics(input, actor, path => this.readDiskSource(path),
      this.accessFilter));
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async listLiveReviewers(input: LiveReviewerQuery): Promise<LiveReviewerPage> {
    const actor = this.requireAuthor('listLiveReviewers');
    return this.withCorpusRead(() => this.liveEdit.listLiveReviewers(input, actor, path => this.readDiskSource(path)));
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async listLiveWorkflow(input: LiveWorkflowCursor): Promise<LiveWorkflowPage> {
    const actor = this.requireAuthor('listLiveWorkflow');
    return this.withCorpusRead(() => this.liveEdit.listLiveWorkflow(input, actor, path => this.readDiskSource(path)));
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async writeLiveWorkflow(input: LiveWorkflowWrite): Promise<LiveWorkflowResult> {
    const actor = this.requireAuthor('writeLiveWorkflow');
    return this.liveEdit.writeLiveWorkflow(input, actor, path => this.readDiskSource(path), this.options.corpusLimits);
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async listLiveSuggestions(cursor: LiveSuggestionCursor): Promise<LiveSuggestionPage> {
    const actor = this.requireAuthor('listLiveSuggestions');
    return this.withCorpusRead(() => this.liveEdit.listLiveSuggestions(cursor, actor, path => this.readDiskSource(path)));
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async writeLiveSuggestion(input: LiveSuggestionWrite): Promise<LiveSuggestionResult> {
    const actor = this.requireAuthor('writeLiveSuggestion');
    return this.liveEdit.writeLiveSuggestion(input, actor, path => this.readDiskSource(path));
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async listLiveDiscussions(cursor: LiveDiscussionCursor): Promise<LiveDiscussionPage> {
    const actor = this.requireAuthor('listLiveDiscussions');
    return this.withCorpusRead(() => this.liveEdit.listLiveDiscussions(cursor, actor, path => this.readDiskSource(path)));
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async getLiveDiscussion(key: LiveDiscussionKey): Promise<LiveDiscussion | null> {
    const actor = this.requireAuthor('getLiveDiscussion');
    return this.withCorpusRead(() => this.liveEdit.getLiveDiscussion(key, actor, path => this.readDiskSource(path)));
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async writeLiveDiscussion(input: LiveDiscussionWrite): Promise<LiveDiscussionResult> {
    const actor = this.requireAuthor('writeLiveDiscussion');
    return this.liveEdit.writeLiveDiscussion(input, actor, path => this.readDiskSource(path));
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async listLiveMentionTargets(input: LiveMentionQuery): Promise<LiveMentionPage> {
    const actor = this.requireAuthor('listLiveMentionTargets');
    return this.withCorpusRead(() => this.liveEdit.listLiveMentionTargets(input, actor, path => this.readDiskSource(path)));
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async listLiveNotifications(input: LiveNotificationCursor): Promise<LiveNotificationPage> {
    const actor = this.requireAuthor('listLiveNotifications');
    return this.withCorpusRead(() => this.liveEdit.listLiveNotifications(input, actor, path => this.readDiskSource(path)));
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async markLiveNotificationRead(input: LiveNotificationKey): Promise<{ success: boolean }> {
    const actor = this.requireAuthor('markLiveNotificationRead');
    return this.liveEdit.markLiveNotificationRead(input, actor, path => this.readDiskSource(path));
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async listLiveInbox(input: LiveInboxCursor): Promise<LiveInboxPage> {
    const actor = this.requireAuthor('listLiveInbox');
    const peer = getCurrentInvocationContext()?.peerId;
    const list = () => this.withCorpusRead(() => this.liveEdit.listLiveInbox(input, actor));
    if (!peer || !this.subscriptions) return list();
    for (let attempt = 0; attempt < 2; attempt++) {
      const observe = this.subscriptions.observeInbox(peer, actor.userId);
      const page = await list();
      if (observe(page.items)) return page;
    }
    throw Errors.conflict('Inbox access changed while reading the page');
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async markLiveInboxRead(input: LiveInboxKey): Promise<{ success: boolean }> {
    const actor = this.requireAuthor('markLiveInboxRead');
    return this.withCorpusRead(() => this.liveEdit.markLiveInboxRead(input, actor));
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async markLiveInboxReadThrough(input: LiveInboxBoundary): Promise<LiveInboxReceipt> {
    const actor = this.requireAuthor('markLiveInboxReadThrough');
    return this.withCorpusRead(() => this.liveEdit.markLiveInboxReadThrough(input, actor));
  }

  @Public({ transports: ['websocket'], auth: { permissions: ['lumen.documents.write'] } })
  async subscribeLiveInbox(input: LiveEditSubscription): Promise<LiveEditSubscription> {
    const auth = this.requireMutation('subscribeLiveInbox');
    if (!this.subscriptions) throw Errors.unavailable('Inbox notifications require Netron and durable authoring');
    return this.subscriptions.subscribeInbox(getCurrentInvocationContext()?.peerId, auth.userId, input);
  }

  @Public({ transports: ['websocket'], auth: { permissions: ['lumen.documents.write'] } })
  async unsubscribeLiveInbox(input: LiveEditSubscription): Promise<{ success: true }> {
    const auth = this.requireMutation('unsubscribeLiveInbox');
    if (!this.subscriptions) throw Errors.unavailable('Inbox notifications require Netron and durable authoring');
    this.subscriptions.unsubscribeInbox(getCurrentInvocationContext()?.peerId, auth.userId, input);
    return { success: true };
  }

  @Public({ auth: { permissions: ['lumen.documents.write'] } })
  async saveLiveEdit(payload: LiveEditPayload): Promise<LiveEditResult> {
    const actor = this.requireAuthor('saveLiveEdit');
    return this.liveEdit.applyEdit(payload, actor, path => this.readDiskSource(path));
  }
}
