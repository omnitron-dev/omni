import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { artifactIntegrity } from '@xec-sh/ops/release';
import semver from 'semver';
import { inspectTarMembers } from '../../apps/omnitron/data/operations/tar-members.js';
import { registry } from './registry-reader.js';

const yaml = createRequire(new URL('../../apps/omnitron/package.json', import.meta.url))('yaml');
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const record = row => row && typeof row === 'object' && !Array.isArray(row);
const exactFields = (row, fields) => record(row) && Object.keys(row).length === fields.length &&
  fields.every(field => Object.hasOwn(row, field));
const packageName = /^(?:@[a-z0-9_][a-z0-9._-]*\/)?[a-z0-9_][a-z0-9._-]*$/;
// Keep case-sensitive aliases and legacy package keys exactly as pnpm selected
// them. Only canonical registry names are eligible for authenticated requests.
const dependencySlot = new RegExp(packageName, 'i');
const sri = /^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/;

export async function readRegular(file, maxMiB, signal, privateFile = false) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size > maxMiB * 1024 ** 2) throw Error('Invalid archive verification input');
    if (privateFile && (stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o077)))
      throw Error('Expected a private archive input owned by the operator');
    const data = Buffer.allocUnsafe(stat.size);
    let pos = 0;
    while (pos < stat.size) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(data, pos, stat.size - pos, pos);
      if (!bytesRead) throw Error('Truncated archive verification input');
      pos += bytesRead;
    }
    const current = await lstat(file);
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.size !== stat.size || current.ctimeMs !== stat.ctimeMs)
      throw Error('Archive verification input changed during read');
    return data;
  } finally { await handle.close(); }
}

function parseJson(bytes, label) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const result = JSON.parse(text);
    // JSON.parse silently discards earlier occurrences of duplicate keys.
    if (yaml.parseDocument(text, { schema: 'json', uniqueKeys: true }).errors.length) throw Error();
    return result;
  } catch { throw Error('Invalid or ambiguous JSON in ' + label); }
}

function dependencies(node, section) {
  if (!Object.hasOwn(node, section)) return [];
  if (!record(node[section])) throw Error('Invalid ' + section);
  return Object.entries(node[section]);
}

// pnpm encodes npm aliases as an exact package locator instead of a bare
// version. Only the part *before* any peer context can name the real target.
function resolveSnapshot(slot, target) {
  const raw = target.replace(/^npm:/, '');
  const separator = raw.split('(', 1)[0].lastIndexOf('@');
  const alias = separator > 0 && dependencySlot.test(raw.slice(0, separator));
  const name = alias ? raw.slice(0, separator) : slot;
  const ref = alias ? raw.slice(separator + 1) : raw;
  if ((target.startsWith('npm:') && !alias) || (slot.startsWith('@xec-sh/') && name !== slot))
    throw Error('Invalid Xec dependency alias');
  return { name, ref, key: name + '@' + ref };
}

function linkedImporter(directory, target) {
  const relative = target.slice('link:'.length);
  const result = path.posix.join(directory, relative).replace(/\/$/, '');
  if (!relative || relative.includes('\\') || path.posix.isAbsolute(relative) || result === '..' || result.startsWith('../'))
    throw Error('Workspace link escapes the pnpm graph');
  return result;
}

// Search from just this importer. Only after entering Xec does an edge require
// original bytes. A package reached in both roles must still be verified.
function xecGraph(lock, importer) {
  const docs = yaml.parseAllDocuments(lock.toString('utf8'));
  if (![1, 2].includes(docs.length) || docs.some(d => d.errors.length || d.warnings.length))
    throw Error('Invalid pnpm lockfile');
  const [first, second] = docs.map(d => d.toJS({ maxAliasCount: 0 }));
  if (first?.lockfileVersion !== '9.0' || (docs.length === 2 && (second?.lockfileVersion !== '9.0' ||
    !first.importers?.['.']?.packageManagerDependencies?.pnpm?.version))) throw Error('Expected pnpm lockfile v9');
  const { packages, snapshots, importers } = second ?? first;
  if (!record(packages) || !record(snapshots) || !record(importers) || !Object.hasOwn(importers, importer) ||
      !record(importers[importer])) throw Error('Missing pnpm graph or selected importer');

  const queue = [], workspaces = new Set(), searched = new Set(), required = new Set(), pins = new Map();
  function enqueue(node, inside, directory) {
    const sections = ['dependencies', 'optionalDependencies'];
    if (directory === importer) sections.push('devDependencies');
    const edges = new Set();
    for (const section of sections) {
      for (const [slot, entry] of dependencies(node, section)) {
        if (edges.has(slot)) throw Error('Ambiguous locked dependency');
        const target = directory === undefined ? entry : entry?.version;
        if (!dependencySlot.test(slot) || typeof target !== 'string' || !target) throw Error('Invalid locked dependency');
        edges.add(slot);
        queue.push({ slot, target, directory, inside });
      }
    }
    return edges;
  }
  function visitImporter(directory) {
    if (workspaces.has(directory)) return;
    if (!Object.hasOwn(importers, directory) || !record(importers[directory])) throw Error('Missing linked importer');
    workspaces.add(directory);
    enqueue(importers[directory], false, directory);
  }
  visitImporter(importer);
  let xecVersion;
  for (const { slot, target, directory, inside } of queue) {
    if (target.startsWith('link:')) {
      if (inside || slot.startsWith('@xec-sh/')) throw Error('Workspace link in the Xec archive graph');
      visitImporter(linkedImporter(directory ?? '.', target));
      continue;
    }
    const { name, ref, key } = resolveSnapshot(slot, target);
    const xec = name.startsWith('@xec-sh/');
    const include = inside || xec;
    if (required.has(key) || (!include && searched.has(key))) continue;
    const version = ref.split('(', 1)[0];
    const id = name + '@' + version;
    if (xec) {
      xecVersion ??= version;
      if (version !== xecVersion) throw Error('Mixed Xec versions in the selected graph');
    }
    const snapshot = snapshots[key];
    if (!record(snapshot)) throw Error('Missing locked snapshot for ' + name);
    const edges = enqueue(snapshot, include);
    if (!include) {
      searched.add(key);
      continue;
    }
    // Different peer snapshots of a package share bytes but may select
    // different transitive dependencies. Inspect every reachable context.
    required.add(key);
    if (!packageName.test(name)) throw Error('Expected a canonical registry package name in the Xec archive graph');
    if (!version || semver.valid(version) !== version || /[:=\\]/.test(ref))
      throw Error('Expected an exact registry version for ' + name);
    const pkg = packages[id], integrity = pkg?.resolution?.integrity;
    if (!exactFields(pkg?.resolution, ['integrity']) || typeof integrity !== 'string' || !sri.test(integrity) ||
        (pkg.name !== undefined && pkg.name !== name) || (pkg.version !== undefined && pkg.version !== version))
      throw Error('Expected a registry SHA-512 pin without alternate locations for ' + id);
    if (!pins.has(id)) pins.set(id, { name, version, integrity, snapshots: [] });
    pins.get(id).snapshots.push(edges);
  }
  if (!pins.size) throw Error('No reachable Xec dependency in the selected importer');
  return { xecVersion, pins, snapshots: required.size };
}

const digest = /^[a-f0-9]{64}$/;
const validImporter = value => typeof value === 'string' && (value === '.' ||
  value.split('/').every(part => part !== '.' && part !== '..' && /^[\w@.-]+$/.test(part)));

export async function readXecGraph({ lockfile, importer }, signal) {
  if (!validImporter(importer)) throw Error('Expected a workspace-relative importer');
  const lock = await readRegular(lockfile, 16, signal);
  return { ...xecGraph(lock, importer), lockSha256: sha256(lock) };
}

export const archiveFilename = pin => Buffer.from(pin.integrity.slice(7), 'base64').toString('hex') + '.tgz';

export async function readXecReceipt(file, receiptSha256, signal, privateFile = false) {
  const evidence = await readRegular(file, 4, signal, privateFile);
  if (sha256(evidence) !== receiptSha256) throw Error('Trusted receipt SHA-256 mismatch');
  const receipt = parseJson(evidence, 'receipt');
  if (!exactFields(receipt, ['registry', 'lockSha256', 'importer', 'archives']) || receipt.registry !== registry ||
      !validImporter(receipt.importer) || typeof receipt.lockSha256 !== 'string' || !digest.test(receipt.lockSha256) ||
      !Array.isArray(receipt.archives) || !receipt.archives.length)
    throw Error('Receipt must bind the exact registry, importer and lockfile');
  const pins = new Map();
  for (const entry of receipt.archives) {
    if (!exactFields(entry, ['name', 'version', 'integrity']) || typeof entry.name !== 'string' ||
        !packageName.test(entry.name) || typeof entry.version !== 'string' || semver.valid(entry.version) !== entry.version ||
        typeof entry.integrity !== 'string' || !sri.test(entry.integrity))
      throw Error('Expected only name, version and integrity per receipt archive');
    const id = entry.name + '@' + entry.version;
    if (pins.has(id)) throw Error('Duplicate archive in Xec receipt');
    pins.set(id, entry.integrity);
  }
  return { lockSha256: receipt.lockSha256, importer: receipt.importer, pins };
}

// Both registry snapshots and public packages use this bounded tar reader.
// The caller chooses which members to keep and whether bundled modules are allowed.
export async function inspectPackageMembers(bytes, id, select, signal) {
  let total = 0;
  const seen = new Set();
  const members = inspectTarMembers(entry => {
    if (entry.type === 'Directory') return undefined;
    if (entry.type !== 'File' || seen.has(entry.path) || seen.size >= 50_000 ||
        !entry.path.startsWith('package/') || entry.path.includes('\\') ||
        entry.path.split('/').some(part => !part || part === '.' || part === '..'))
      throw Error('Unexpected package member in ' + id);
    seen.add(entry.path);
    return select(entry.path.slice('package/'.length), entry.size);
  });
  const limit = new Transform({ transform(chunk, _, done) {
    total += chunk.length;
    if (total > 256 * 1024 ** 2) done(Error('Oversized archive for ' + id));
    else done(null, chunk);
  } });
  await pipeline(Readable.from([bytes]), createGunzip(), limit, members, { signal });
}

// Inspect the very bytes hashed here, without unpacking to disk or running
// hooks. A truncated snapshot cannot silently drop an optional platform.
export async function verifyPackage(bytes, id, pin, signal) {
  if (artifactIntegrity(bytes) !== pin.integrity) throw Error('Archive SHA-512 mismatch for ' + id);
  let manifest;
  await inspectPackageMembers(bytes, id, (file, size) => {
    if (file.split('/').includes('node_modules')) throw Error('Unexpected package member in ' + id);
    if (file !== 'package.json') return undefined;
    if (size > 1024 ** 2) throw Error('Invalid package manifest in ' + id);
    return { retain: true, finish(_hash, content) { manifest = parseJson(content, id); } };
  }, signal);
  if (manifest?.name !== pin.name || manifest.version !== pin.version) throw Error('Archive identity mismatch for ' + id);
  for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [name, range] of dependencies(manifest, section)) {
      if (section === 'peerDependencies' && manifest.peerDependenciesMeta?.[name]?.optional === true) continue;
      if (typeof range !== 'string' || pin.snapshots.some(edges => !edges.has(name)))
        throw Error('Archive dependency absent from locked snapshot for ' + id);
    }
  }
}
