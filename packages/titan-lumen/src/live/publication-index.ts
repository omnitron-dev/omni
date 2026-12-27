import { parseDocumentSync, type LumenNode } from '@omnitron-dev/lumen-ast';
import type { Transaction } from '@omnitron-dev/titan-database';
import { extractDocumentMetadata } from '../access/access-filter.service.js';
import { sha256 } from './channels.js';
import type { LumenAuthoringDatabase } from './schema.js';

interface Publication {
  corpus: string;
  path: string;
  version: number;
  content: string;
  maxEntries: number;
  maxBytes: number;
}

// The graph uses trimmed environment IDs, including generated ones. Proofs contribute
// dependencies to their target, never a second node with the same ID.
export function theoremIdentity(node: LumenNode): string | undefined {
  if (node.type !== 'mathEnvironment') return undefined;
  const { envKind, id } = node as Record<string, unknown>;
  return envKind !== 'proof' && typeof id === 'string' ? id.trim() || undefined : undefined;
}

function identities(path: string, content: string) {
  const ast = parseDocumentSync(content, path);
  if (ast.diagnostics?.some(diagnostic => diagnostic.severity === 'error')) return undefined;
  const theorems = new Set<string>();
  const stack = [...ast.children];
  while (stack.length) {
    const node = stack.pop()!;
    const name = theoremIdentity(node);
    if (name) {
      const digest = sha256(name);
      if (theorems.has(digest)) return undefined;
      theorems.add(digest);
    }
    if (Array.isArray(node.children)) for (const child of node.children) stack.push(child);
  }
  return { document: [sha256(extractDocumentMetadata(content).id ?? path)], theorem: [...theorems] };
}

/** The caller has inserted the publish event under the document lock.
 * A false result must roll back the entire transaction, including that event.
 * The corpus row also serializes writers of *different* documents. */
export async function reservePublication(
  tx: Transaction<LumenAuthoringDatabase>,
  { corpus, path, version, content, maxEntries, maxBytes }: Publication,
): Promise<boolean> {
  const bytes = Buffer.byteLength(content);
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 || bytes > maxBytes) return false;
  const names = identities(path, content);
  if (!names) return false;
  await tx.insertInto('lumen_publication_locks').values({ corpus })
    .onConflict(key => key.column('corpus').doUpdateSet({ corpus }))
    .returning('corpus').executeTakeFirstOrThrow();
  const remaining = await tx.selectFrom('lumen_publications').where('corpus', '=', corpus).where('path', '!=', path)
    .select(({ fn }) => [fn.countAll().as('count'), fn.sum('bytes').as('bytes')]).executeTakeFirstOrThrow();
  const count = Number(remaining.count), total = Number(remaining.bytes ?? 0);
  if (!Number.isSafeInteger(count) || count < 0 || count >= maxEntries ||
    !Number.isSafeInteger(total) || total < 0 || total > maxBytes - bytes) return false;

  // Keep each statement below SQLite's traditional 999 parameter ceiling.
  // Check every name before releasing any part of a previous publication.
  const batch = 200;
  const others = tx.selectFrom('lumen_publication_ids').select('id_hash')
    .where('corpus', '=', corpus).where('path', '!=', path);
  for (const kind of ['document', 'theorem'] as const) {
    const ids = names[kind];
    for (let i = 0; i < ids.length; i += batch) {
      if (await others.where('kind', '=', kind).where('id_hash', 'in', ids.slice(i, i + batch))
        .limit(1).executeTakeFirst()) return false;
    }
  }
  await tx.deleteFrom('lumen_publication_ids').where('corpus', '=', corpus).where('path', '=', path).execute();
  await tx.insertInto('lumen_publications').values({ corpus, path, version, bytes })
    .onConflict(key => key.columns(['corpus', 'path']).doUpdateSet({ version, bytes })).execute();
  for (const kind of ['document', 'theorem'] as const) {
    const ids = names[kind];
    for (let i = 0; i < ids.length; i += batch) {
      await tx.insertInto('lumen_publication_ids').values(ids.slice(i, i + batch)
        .map(id_hash => ({ corpus, path, kind, id_hash }))).execute();
    }
  }
  return true;
}
