import { isGitOid } from '../shared/git-oid.js';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest, parseStrict } from '../../data/operations/recovery-observations.js';
import { resolveAppPath } from '../config/app-path.js';
import { OMNITRON_HOME } from '../config/defaults.js';
import type { ReleaseManifest } from '../release/manifest.js';
import { assertRepositoryIdentity } from '../release/repository-identity.js';
import { networkRepository } from '../release/source.js';
import { matchesGitBlob, maxBytes, readCapturedSource } from '../release/source-data.js';
import { readLocalGit, releaseLocation } from '../release/workspace-source.js';

export interface RegistryIssuerPin {
  readonly policySha256: string;
  /** Whole original Xec checkpoint, including the target for a prepared candidate. */
  readonly receiptSha256: string;
}
export interface RegistryRegistrationPin {
  readonly registeredOriginSha256: string;
  readonly registeredHead: string;
}
export interface RegistryIssuerScope {
  readonly project: string;
  readonly stack: string;
  readonly nodeId: string;
}
type Role = 'incumbent' | 'candidate' | 'recovery';
export type RegistryIssuance = RegistryRegistrationPin & Readonly<Record<Role, RegistryIssuerPin>>;
export type RegistrySingleIssuance = RegistryIssuerScope & RegistryRegistrationPin & RegistryIssuerPin;
export interface RegistryIssuanceBinding {
  readonly declarationsSha256: string;
  readonly prepared?: string;
}
type Source = { root: string; manifest: ReleaseManifest };
type Store = { root: string; manifestSha256: string };
export interface RegistryIssuerHistory { readonly origin: string; readonly head: string }
const attested = new WeakMap<RegistryIssuerHistory, { root: string; sources: Map<ReleaseManifest, string> }>();

// A raw origin URL or a deserialized report cannot be used as lineage
// evidence. Keep the proof local to these exact loaded manifests.
function attest({ origin, head, root }: Awaited<ReturnType<typeof registration>>, sources: readonly Source[]) {
  const history = Object.freeze({ origin, head });
  attested.set(history, { root, sources: new Map(sources.map(s => [s.manifest, s.root])) });
  return history;
}

export async function registeredIssuerOrigin(history: RegistryIssuerHistory, source: Source, root: string) {
  const local = attested.get(history);
  if (!local || local.root !== root || local.sources.get(source.manifest) !== source.root ||
      await readLocalGit(root, ['rev-parse', '--verify', 'HEAD']) !== history.head)
    throw Error('Invalid or stale issuer history proof');
  return history.origin;
}
const sha = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v);
const keys = (v: object, list: string) => v && !Array.isArray(v) && Object.keys(v).sort().join(',') === list;

// The caller cannot select a file, pass a receipt, or move a checkpoint to a
// different Git root. Reproduce stack-auto's address in the local owner's home.
async function privateDirectory(dir: string, home = false) {
  const st = await fs.lstat(dir);
  if (!st.isDirectory() || await fs.realpath(dir) !== dir || st.uid !== process.getuid?.() ||
      (st.mode & (home ? 0o022 : 0o077)) !== 0) throw Error('Untrusted issuer checkpoint directory');
}

async function physical(file: string, limit: number, privateOwner = false) {
  if (await fs.realpath(file) !== file) throw Error('Redirected issuer evidence');
  const fd = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const st = await fd.stat({ bigint: true });
    if (!st.isFile() || st.size < 1n || st.size > BigInt(limit) ||
        (privateOwner && (st.uid !== BigInt(process.getuid!()) || st.nlink !== 1n || (st.mode & 0o077n) !== 0n)))
      throw Error('Untrusted issuer evidence');
    const bytes = Buffer.alloc(Number(st.size) + 1);
    let n = 0;
    while (n < bytes.length) {
      const { bytesRead } = await fd.read(bytes, n, bytes.length - n, null);
      if (!bytesRead) break;
      n += bytesRead;
    }
    const end = await fs.lstat(file, { bigint: true });
    if (BigInt(n) !== st.size || end.ino !== st.ino || end.dev !== st.dev || end.ctimeNs !== st.ctimeNs)
      throw Error('Issuer evidence changed during review');
    return bytes.subarray(0, n);
  } finally { await fd.close(); }
}

interface Checkpoint {
  pin: string; commit: string; tree: string; bundleSha256: string; sourceRoot: string;
  pipelineId: string; runId: string; revision: string; role?: string;
  candidateRunId?: string; candidateManifestSha256?: string;
  issued: {
    role: string; release: string; commit: string; sdk: string; buildRun: string; sourceRoot: string; storeRoot: string;
    manifestSha256: string; declarationsSha256: string; apps: number; gates: number; statics: number;
  };
  target?: { prepared: string; release: string };
}

async function registration(root: string, pins: RegistryRegistrationPin, scope: RegistryIssuerScope) {
  if (![scope.project, scope.stack, scope.nodeId].every(n => typeof n === 'string' &&
      /^[A-Za-z0-9][A-Za-z0-9_.-]{0,126}$/.test(n) && !n.includes('..')) || scope.nodeId === 'local' ||
      !sha(pins.registeredOriginSha256) || !isGitOid(pins.registeredHead))
    throw Error('Invalid issuer registration');
  const origin = await readLocalGit(root, ['config', '--get-all', 'remote.origin.url']);
  assertRepositoryIdentity(origin);
  if (!networkRepository(origin) || digest(origin) !== pins.registeredOriginSha256 ||
      await readLocalGit(root, ['rev-parse', '--verify', 'HEAD']) !== pins.registeredHead)
    throw Error('Unexpected registered repository');
  const automation = path.join(OMNITRON_HOME, 'automation');
  const directory = path.join(automation, scope.project + '-' + scope.stack);
  await privateDirectory(OMNITRON_HOME, true);
  await privateDirectory(automation);
  await privateDirectory(directory);
  return { origin, directory, root, scope, head: pins.registeredHead };
}

/** Match the independently captured declarations as data, including the
 * actual Git bytes of every bootstrap. No project factory or archive runs. */
async function declarations(source: Source, store: Store, sha256: string, scope: RegistryIssuerScope) {
  const { manifest, root } = source;
  const bytes = await physical(path.join(store.root, '.remote-sources', sha256 + '.json'), maxBytes);
  if (digest(bytes) !== sha256) throw Error('Unrelated declaration bytes');
  parseStrict(bytes);
  const capture = await readCapturedSource(store.root, sha256, root);
  const stack = capture.config.stacks?.[scope.stack];
  const names = manifest.artifacts.map(a => a.app).sort();
  if (capture.protocol !== 1 || capture.release !== manifest.id || capture.commit !== manifest.project.commit ||
      capture.project !== scope.project || capture.stack !== scope.stack || capture.manifestSha256 !== store.manifestSha256 ||
      !['stacks-file', 'ecosystem'].includes(capture.stackOrigin) || !stack || !keys(capture.config.stacks!, scope.stack) ||
      stack.type !== 'remote' || stack.nodes?.length !== 1 || stack.nodes[0]?.nodeId !== scope.nodeId ||
      (Array.isArray(stack.apps) && !isDeepStrictEqual([...stack.apps].sort(), names)) ||
      !isDeepStrictEqual(capture.config.apps.map(a => a.name).sort(), names) ||
      !isDeepStrictEqual(capture.declarations.map(d => d.app).sort(), names))
    throw Error('Issuer declarations differ from the registered stack');
  const { root: repository } = await releaseLocation(root);
  if (capture.stackOrigin === 'stacks-file') {
    const data = await readLocalGit(root, ['cat-file', 'blob', manifest.project.commit + ':./omnitron.stacks.json']);
    if (!isDeepStrictEqual((parseStrict(data) as Record<string, unknown>)[scope.stack], stack))
      throw Error('Different registered stack declaration');
  }
  for (const app of capture.config.apps) {
    const declared = capture.declarations.find(d => d.app === app.name)!;
    const bootstrap = app.bootstrap && resolveAppPath(root, app, app.bootstrap);
    if (app.enabled === false || !bootstrap || !bootstrap.startsWith(repository + path.sep) || bootstrap !== declared.bootstrap)
      throw Error('Unexpected issuer bootstrap');
    const file = path.relative(repository, bootstrap).split(path.sep).join('/');
    const blob = await readLocalGit(repository, ['rev-parse', '--verify', manifest.project.commit + ':' + file]);
    const module = await physical(bootstrap, maxBytes);
    if (!matchesGitBlob(module, blob) || digest(module) !== declared.sha256) throw Error('Issuer bootstrap changed');
  }
}

async function issued(reg: Awaited<ReturnType<typeof registration>>, source: Source, store: Store, pin: RegistryIssuerPin,
  candidate?: Checkpoint) {
  if (!sha(pin.policySha256) || !sha(pin.receiptSha256)) throw Error('Invalid issuer checkpoint pins');
  const { manifest, root } = source;
  const { commit, repo } = manifest.project;
  // A local transport path is an opaque producer label. Never open it.
  if (!isGitOid(commit) || commit.length !== reg.head.length || (repo !== reg.origin && (!path.posix.isAbsolute(repo) ||
      path.posix.normalize(repo) !== repo || repo === '/' || /[\\:\p{Cc}]/u.test(repo))))
    throw Error('Unsupported issuer source transport');
  const filename = candidate ? 'return-' + commit + '.json' :
    digest(JSON.stringify([pin.policySha256, commit])) + '.issuer.json';
  const raw = await physical(path.join(reg.directory, filename), 512 * 1024, true);
  if (digest(raw) !== pin.receiptSha256) throw Error('Wrong issuer checkpoint bytes');
  const checkpoint = parseStrict(raw) as Checkpoint;
  const { issued: receipt, target } = checkpoint;
  if (checkpoint.pin !== pin.policySha256 || checkpoint.commit !== commit || checkpoint.sourceRoot !== root ||
      !uuid(checkpoint.pipelineId) || !uuid(checkpoint.runId) || !sha(checkpoint.revision) || !sha(checkpoint.bundleSha256) ||
      !receipt || receipt.buildRun !== checkpoint.runId || receipt.commit !== commit || receipt.release !== manifest.id ||
      receipt.sdk !== manifest.omni.commit || receipt.sourceRoot !== root || receipt.storeRoot !== store.root ||
      receipt.manifestSha256 !== store.manifestSha256 || !sha(receipt.declarationsSha256) ||
      receipt.apps !== manifest.artifacts.length || receipt.statics !== manifest.statics?.files ||
      receipt.gates !== manifest.gates.length || new Set(manifest.gates.map(g => g.name)).size !== receipt.gates ||
      manifest.builtWith.target?.platform !== 'linux')
    throw Error('Unrelated issuer receipt');
  if (candidate) {
    if (checkpoint.role !== 'return' || receipt.role !== 'return' || target !== undefined ||
        checkpoint.candidateRunId !== candidate.runId || checkpoint.candidateManifestSha256 !== candidate.issued.manifestSha256 ||
        checkpoint.pin === candidate.pin || checkpoint.runId === candidate.runId || checkpoint.pipelineId === candidate.pipelineId)
      throw Error('Unrelated return issuance');
  } else {
    if (receipt.role !== 'candidate' || checkpoint.role !== undefined || target?.release !== manifest.id || !sha(target.prepared))
      throw Error('Unprepared registry issue');
    await readLocalGit(reg.root, ['merge-base', '--is-ancestor', commit, reg.head]);
  }
  if (await readLocalGit(reg.root, ['rev-parse', '--verify', commit + '^{tree}']) !== checkpoint.tree ||
      await readLocalGit(root, ['rev-parse', '--verify', 'HEAD^{tree}']) !== checkpoint.tree)
    throw Error('Issuer tree differs from the registered commit');
  for (const gate of manifest.gates)
    if (!/^[a-zA-Z0-9:_-]+$/.test(gate.name) || gate.status !== 'passed') throw Error('Unconfirmed issuer gate');
  for (const file of ['logs/gates.log', ...manifest.gates.map(g => 'gate-logs/' + g.name.replaceAll(':', '_') + '.log')]) {
    const log = path.join(store.root, manifest.id, file);
    if (await fs.realpath(log) !== log || !(await fs.lstat(log)).isFile()) throw Error('Missing issuer gate evidence');
  }
  await declarations(source, store, receipt.declarationsSha256, reg.scope);
  return checkpoint;
}

export async function verifySingleIssuance(root: string, source: Source, store: Store, pins: RegistrySingleIssuance) {
  if (!keys(pins, 'nodeId,policySha256,project,receiptSha256,registeredHead,registeredOriginSha256,stack'))
    throw Error('Unexpected single issuer fields');
  const reg = await registration(root, pins, pins);
  await issued(reg, source, store, pins);
  return attest(reg, [source]);
}

export async function verifyRegistryIssuance(root: string, sources: readonly Source[], stores: readonly Store[],
  pins: RegistryIssuance, scope: RegistryIssuerScope) {
  if (!keys(pins, 'candidate,incumbent,recovery,registeredHead,registeredOriginSha256') ||
      ![pins.incumbent, pins.candidate, pins.recovery].every(pin => keys(pin, 'policySha256,receiptSha256')) ||
      sources.length !== 3 || stores.length !== 3)
    throw Error('Unexpected registry issuance fields');
  const reg = await registration(root, pins, scope);
  const a = await issued(reg, sources[0]!, stores[0]!, pins.incumbent);
  const b = await issued(reg, sources[1]!, stores[1]!, pins.candidate);
  const c = await issued(reg, sources[2]!, stores[2]!, pins.recovery, b);
  if (new Set([a.runId, b.runId, c.runId]).size !== 3 || a.target!.prepared === b.target!.prepared)
    throw Error('Reused issuer identity');
  const binding = (item: Checkpoint): RegistryIssuanceBinding => ({
    declarationsSha256: item.issued.declarationsSha256, ...(item.target && { prepared: item.target.prepared }),
  });
  return { history: attest(reg, sources), bindings: { incumbent: binding(a), candidate: binding(b), recovery: binding(c) } };
}
