import { createRequire } from 'node:module';
import path from 'node:path';
import { getExecutionSignal } from '@xec-sh/core';
import semver from 'semver';
import { controllerSession, projectRegistry as registry } from '../release-registry.js';
import { readRegular, sha256 } from './xec-archives.js';

const yaml = createRequire(new URL('../../apps/omnitron/package.json', import.meta.url))('yaml');
const platform = path.resolve(import.meta.dirname, '../..');
const packages = ['lumen', 'lumen-ast', 'lumen-migrate', 'lumen-ui', 'prism'];
const sdkScopes = ['@xec-sh/', '@kysera/'];
const sections = ['dependencies', 'devDependencies', 'optionalDependencies'];
const packageName = /^(?:@[a-z0-9_][a-z0-9._-]*\/)?[a-z0-9_][a-z0-9._-]*$/;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = value => typeof value === 'string' && semver.valid(value) === value;
const maximumBytes = 16 * 1024 ** 2;

function readLock(bytes) {
  // pnpm 12 puts the package manager in a separate leading YAML document.
  const docs = yaml.parseAllDocuments(bytes.toString('utf8'));
  if (![1, 2].includes(docs.length) || docs.some(d => d.errors.length || d.warnings.length))
    throw Error('Invalid pnpm lockfile');
  const [first, second] = docs.map(d => d.toJS({ maxAliasCount: 0 }));
  const graph = second ?? first;
  if (first?.lockfileVersion !== '9.0' || graph?.lockfileVersion !== '9.0' ||
      (docs.length === 2 && (!second || !first.importers?.['.']?.packageManagerDependencies?.pnpm?.version)) ||
      !record(graph.importers) || !record(graph.packages) || !record(graph.snapshots))
    throw Error('Expected a pnpm v9 workspace graph');
  return graph;
}

function declaration(slot, specifier) {
  if (!packageName.test(slot) || typeof specifier !== 'string' || !specifier)
    throw Error('Invalid dependency declaration');
  const alias = /^npm:(.+)@([^@]+)$/.exec(specifier);
  const name = alias?.[1] ?? slot;
  const workspace = specifier.startsWith('workspace:');
  const range = alias?.[2] ?? specifier.replace(/^workspace:/, '');
  if (!packageName.test(name) || (sdkScopes.some(scope => slot.startsWith(scope)) && name !== slot) ||
      !range || !semver.validRange(range)) throw Error('Unsupported declaration for ' + slot);
  return { name, range, workspace };
}

function lockedVersion(graph, manifests, importer, slot, dependency, edge) {
  if (!edge) return { current: null };
  const { name, workspace } = dependency;
  const effective = declaration(slot, edge.specifier);
  if (effective.name !== name || effective.workspace !== workspace || typeof edge.version !== 'string')
    throw Error('Locked dependency identity differs for ' + slot);
  if (workspace) {
    const target = path.posix.join(importer, edge.version.slice(5));
    const linked = manifests.get(target);
    if (!edge.version.startsWith('link:') || linked?.name !== name || !exact(linked.version))
      throw Error('Invalid workspace link for ' + slot);
    return { current: linked.version, lockRange: effective.range };
  }
  // Peer and patch contexts belong to the snapshot, not the registry version.
  const raw = edge.version.replace(/^npm:/, '');
  const ref = raw.startsWith(name + '@') ? raw.slice(name.length + 1) : raw;
  const current = ref.split('(', 1)[0];
  if ((slot !== name && raw === ref) || !exact(current) || !record(graph.packages[name + '@' + current]) ||
      !record(graph.snapshots[name + '@' + ref])) throw Error('Invalid locked package identity for ' + slot);
  // Only the package's own context belongs here. Nested peers can have
  // independent patches in the same snapshot identifier.
  const patchHash = graph.patchedDependencies?.[name + '@' + current];
  if (patchHash === undefined ? ref.startsWith(current + '(patch_hash=') :
      typeof patchHash !== 'string' || !/^[a-f0-9]{64}$/.test(patchHash) ||
      !ref.startsWith(current + '(patch_hash=' + patchHash + ')'))
    throw Error('Invalid locked patch context for ' + slot);
  return { current, lockRange: effective.range, ...(patchHash && { patchHash }) };
}

async function inventory(root, signal) {
  const bytes = await readRegular(path.join(root, 'pnpm-lock.yaml'), 16, signal);
  const graph = readLock(bytes);
  const manifests = new Map();
  for (const importer of Object.keys(graph.importers)) {
    if (importer !== '.' && importer.split('/').some(part => !/^[a-z0-9_][a-z0-9._-]*$/.test(part)))
      throw Error('Invalid pnpm importer path');
    const body = await readRegular(path.join(root, importer, 'package.json'), 1, signal);
    try { manifests.set(importer, JSON.parse(body.toString('utf8'))); }
    catch { throw Error('Invalid workspace manifest'); }
  }
  const rows = [];
  for (const pkg of packages) {
    const importer = 'packages/' + pkg, manifest = manifests.get(importer);
    if (manifest?.name !== '@omnitron-dev/' + pkg || manifest.private === true || !exact(manifest.version))
      throw Error('Missing or invalid workspace package ' + pkg);
  }
  const published = new Set();
  for (const [importer, manifest] of manifests) {
    if (manifest.private === true || !manifest.name?.startsWith('@omnitron-dev/')) continue;
    if (!packageName.test(manifest.name) || !exact(manifest.version) || published.has(manifest.name))
      throw Error('Invalid release package identity for ' + importer);
    published.add(manifest.name);
    rows.push({ importer, section: 'package', name: manifest.name, current: manifest.version, source: 'workspace' });
  }
  for (const [importer, manifest] of manifests) {
    const ui = packages.some(pkg => importer === 'packages/' + pkg);
    const locked = graph.importers[importer];
    for (const section of [...sections, 'peerDependencies']) {
      for (const [slot, specifier] of Object.entries(manifest[section] ?? {})) {
        if (!ui && !sdkScopes.some(scope => slot.startsWith(scope) || String(specifier).startsWith('npm:' + scope))) continue;
        const dependency = declaration(slot, specifier);
        // A peer can be supplied by a direct dev dependency or auto-installed by pnpm.
        const edge = section === 'peerDependencies'
          ? sections.map(key => locked[key]?.[slot]).find(Boolean) : locked[section]?.[slot];
        const selection = lockedVersion(graph, manifests, importer, slot, dependency, edge);
        rows.push({ importer, section, slot, name: dependency.name, range: dependency.range,
          source: dependency.workspace ? 'workspace' : 'registry', ...selection });
      }
    }
  }
  return { rows, lockSha256: sha256(bytes) };
}

async function metadata(name, token, request, signal) {
  const url = new URL(name.replace('/', '%2f'), registry);
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  let response;
  try {
    response = await request(url, { signal: timeout, redirect: 'error', cache: 'no-store',
      headers: { authorization: 'Bearer ' + token, 'accept-encoding': 'identity',
        accept: 'application/vnd.npm.install-v1+json, application/json;q=0.8' } });
    if (response.redirected || response.url !== url.href) throw Error();
    if (response.status === 404) return { status: 'not-found' };
    const length = response.headers.get('content-length');
    if (response.status !== 200 || !response.body || (response.headers.get('content-encoding') ?? 'identity') !== 'identity' ||
        (length !== null && (!/^[1-9]\d*$/.test(length) || Number(length) > maximumBytes))) throw Error();
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      timeout.throwIfAborted();
      size += chunk.byteLength;
      if (size > maximumBytes) throw Error();
      chunks.push(chunk);
    }
    if (!size || (length !== null && Number(length) !== size)) throw Error();
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
    if (data?.name !== name || !record(data.versions)) throw Error();
    const versions = Object.keys(data.versions);
    const latestTag = data['dist-tags']?.latest ?? null;
    if (versions.some(v => !exact(v)) || (latestTag !== null && (!exact(latestTag) || !versions.includes(latestTag))))
      throw Error();
    const stable = versions.filter(v => !semver.prerelease(v)).sort(semver.rcompare);
    return { versions, stable, latestTag, details: data.versions };
  } catch {
    // Neither HTTP diagnostics nor response bodies are safe to put in a daily report.
    signal.throwIfAborted();
    return { status: 'unavailable' };
  } finally {
    if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
  }
}

function compare(row, info, rows) {
  if (!row.current) return { ...row, status: 'lock-missing' };
  if (info.status) return { ...row, status: info.status };
  const { versions, stable, latestTag } = info;
  const latestStable = stable[0] ?? null;
  const matches = v => !row.range || semver.satisfies(v, row.range);
  const allowed = v => matches(v) && (!row.lockRange || semver.satisfies(v, row.lockRange));
  const status = !latestStable ? 'no-stable'
    : semver.gt(row.current, latestStable) ? (row.source === 'workspace' ? 'local-ahead' : 'locked-ahead')
    : row.current === latestStable ? 'current'
    : allowed(latestStable) ? 'new-stable' : 'outside-range';
  const latestAllowed = stable.find(allowed) ?? null;
  const peerConflicts = [];
  if (row.source === 'registry' && latestAllowed && semver.gt(latestAllowed, row.current)) {
    const peers = info.details[latestAllowed]?.peerDependencies;
    // Compare against the importer's existing graph without requesting any
    // additional package names supplied by registry metadata.
    for (const [name, required] of Object.entries(record(peers) ? peers : {})) {
      const peer = rows.find(other => other.importer === row.importer && other.slot === name);
      if (peer?.current && typeof required === 'string' && semver.validRange(required) &&
          !semver.satisfies(peer.current, required))
        peerConflicts.push({ name, current: peer.current, required });
    }
  }
  return { ...row, status, currentPublished: versions.includes(row.current), latestStable, latestTag,
    latestInRange: stable.find(matches) ?? null, latestAllowed, ...(peerConflicts.length && { peerConflicts }) };
}

export async function checkUiVersions({ managedRegistry, offline }, {
  root = platform, session = controllerSession, request = fetch, signal: caller = getExecutionSignal(),
} = {}) {
  if ((managedRegistry === true) === (offline === true) || (managedRegistry && offline))
    throw Error('Select either --managed-registry or --offline');
  const timeout = AbortSignal.timeout(10 * 60_000);
  const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
  signal.throwIfAborted();
  const { rows, lockSha256 } = await inventory(root, signal);
  const names = [...new Set(rows.map(row => row.name))].sort();
  if (names.length > 256) throw Error('UI inventory exceeds 256 distinct packages');
  const results = new Map();
  if (managedRegistry === true) {
    signal.throwIfAborted();
    let token;
    try {
      token = await session(root, registry, 'reader');
      if (typeof token !== 'string' || !/^[A-Za-z0-9._-]+$/.test(token)) throw Error();
    } catch {
      signal.throwIfAborted();
      throw Error('Managed registry reader unavailable');
    }
    for (const name of names) {
      signal.throwIfAborted();
      const info = await metadata(name, token, request, signal);
      for (const row of rows) {
        if (row.name === name) results.set(row, compare(row, info, rows));
      }
    }
  }
  const entries = rows.map(row => offline ? compare(row, { status: 'offline' }, rows) : results.get(row));
  const counts = {};
  for (const { status } of entries) counts[status] = (counts[status] ?? 0) + 1;
  return { mode: offline ? 'offline' : 'managed-registry', registry, lockSha256, packages: names.length,
    complete: !counts.unavailable && !counts['lock-missing'], counts, rows: entries };
}
