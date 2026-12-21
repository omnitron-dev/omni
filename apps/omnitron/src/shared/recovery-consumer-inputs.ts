import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseAllDocuments } from 'yaml';
import type { VendoredPackage } from '../release/layout.js';

// The Xec preview runs directly from source and the release verifier runs from dist.
// Keep the metadata comparison independent of the Git and archive readers.
export type RecoveryArchive = VendoredPackage & { sha256: string };
type Swap = { from: RecoveryArchive; to: RecoveryArchive };
type Fields = Record<string, unknown>;
const sections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const fields = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value);

function yaml(text: string): unknown[] {
  return parseAllDocuments(text).map(doc => {
    if (doc.errors.length) throw Error('Invalid SDK consumer YAML');
    return doc.toJS();
  });
}

function swapBindings(bindings: unknown, swaps: Swap[], dir: string, peerVersions = false) {
  if (!fields(bindings)) return;
  for (const { from, to } of swaps) {
    if (bindings[from.name] === 'file:' + path.posix.relative(dir, from.file))
      bindings[from.name] = 'file:' + path.posix.relative(dir, to.file);
    else if (peerVersions && bindings[from.name] === from.version) bindings[from.name] = to.version;
  }
}

/** pnpm embeds archive locators in peer-qualified snapshot keys and values. Translate
 * whole locators only, leaving the rest of the graph (including every peer) intact. */
function swapLocator(value: string, swaps: Swap[]) {
  const targets = new Map(swaps.map(({ from, to }) => [from.file, to.file]));
  return value.replace(/file:([^()\s]+)(?=[()]|$)/g, (original, file: string) =>
    targets.has(file) ? 'file:' + targets.get(file) : original);
}

function expectedLock(text: string, swaps: Swap[]): unknown[] {
  const docs = yaml(text);
  for (const doc of docs) {
    if (!fields(doc)) throw Error('Invalid SDK consumer lockfile');
    swapBindings(doc['overrides'], swaps, '.');
    if (fields(doc['importers'])) for (const [dir, importer] of Object.entries(doc['importers'])) {
      if (!fields(importer)) throw Error('Invalid pnpm importer');
      for (const section of sections) {
        const dependencies = importer[section];
        if (!fields(dependencies)) continue;
        for (const [name, dep] of Object.entries(dependencies)) {
          if (!fields(dep) || typeof dep['version'] !== 'string') throw Error('Invalid locked dependency');
          const swap = swaps.find(s => s.from.name === name);
          if (swap && dep['specifier'] === 'file:' + path.posix.relative(dir, swap.from.file))
            dep['specifier'] = 'file:' + path.posix.relative(dir, swap.to.file);
          dep['version'] = swapLocator(dep['version'], swaps);
        }
      }
    }
    for (const section of ['packages', 'snapshots']) {
      const graph = doc[section];
      if (!fields(graph)) continue;
      const next = new Map<string, unknown>();
      for (const [key, entry] of Object.entries(graph)) {
        if (!fields(entry)) throw Error('Invalid pnpm graph entry: ' + key);
        const translated = swapLocator(key, swaps);
        if (next.has(translated)) throw Error('Ambiguous pnpm graph key: ' + translated);
        const swap = swaps.find(s => key === s.from.name + '@file:' + s.from.file);
        if (section === 'packages' && swap) {
          entry['version'] = swap.to.version;
          entry['resolution'] = { tarball: 'file:' + swap.to.file, integrity: swap.to.integrity };
          swapBindings(entry['peerDependencies'], swaps, '.', true);
        }
        if (section === 'snapshots') for (const field of ['dependencies', 'optionalDependencies']) {
          const deps = entry[field];
          if (fields(deps)) for (const [name, locator] of Object.entries(deps))
            if (typeof locator === 'string') deps[name] = swapLocator(locator, swaps);
        }
        next.set(translated, entry);
      }
      doc[section] = Object.fromEntries(next);
    }
  }
  return docs;
}

function vendorIndex(text: string, which: 'from' | 'to', swaps: Swap[], commit: string, file: string) {
  const rows: unknown = JSON.parse(text);
  if (!Array.isArray(rows) || rows.length !== swaps.length) throw Error('Invalid vendor package index');
  const result = new Map<string, Fields>();
  for (const row of rows) {
    if (!fields(row) || typeof row['name'] !== 'string' || result.has(row['name'])) throw Error('Invalid vendor package row');
    const pkg = swaps.find(s => s[which].name === row['name'])?.[which];
    if (!pkg || row['sourceRevision'] !== commit || row['sourceDirty'] !== false || row['version'] !== pkg.version ||
        row['sha256'] !== pkg.sha256 || row['integrity'] !== pkg.integrity ||
        row['filename'] !== path.posix.basename(pkg.file) || path.posix.dirname(pkg.file) !== path.posix.dirname(file))
      throw Error('Vendor index is inconsistent with reproduced archive: ' + row['name']);
    const metadata = { ...row };
    for (const field of ['sourceRevision', 'version', 'filename', 'sha256', 'integrity']) delete metadata[field];
    if (which === 'from') for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies'])
      swapBindings(metadata[field], swaps, '.', true);
    result.set(pkg.name, metadata);
  }
  return result;
}

export function equivalentRecoveryMetadata(file: string, before: string, after: string, swaps: Swap[],
  fromRevision: string, toRevision: string) {
  if (file === 'pnpm-lock.yaml') return isDeepStrictEqual(expectedLock(before, swaps), yaml(after));
  if (file === 'pnpm-workspace.yaml') {
    const docs = yaml(before);
    for (const doc of docs) if (fields(doc)) swapBindings(doc['overrides'], swaps, '.');
    return isDeepStrictEqual(docs, yaml(after));
  }
  if (path.posix.basename(file) === 'package.json') {
    const value: unknown = JSON.parse(before);
    if (!fields(value)) return false;
    for (const section of sections) swapBindings(value[section], swaps, path.posix.dirname(file));
    return isDeepStrictEqual(value, JSON.parse(after));
  }
  if (path.posix.basename(file) === 'framework-manifest.json') return isDeepStrictEqual(
    vendorIndex(before, 'from', swaps, fromRevision, file), vendorIndex(after, 'to', swaps, toRevision, file));
  return false;
}
