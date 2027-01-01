import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import type { HostUpgradeReceipt } from './host-upgrade.js';
import { shellEscape } from '../shared/shell-escape.js';
import { versionDir } from './bundle-builder.js';

const cli = 'dist/cli/omnitron.js';
const marker = '.omnitron-install.json';
const sha = (data: string) => createHash('sha256').update(data).digest('hex');

// A native dependency can be much larger than the normal CLI heap budget.
function hashFile(file: string, buffer: Buffer): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const hash = createHash('sha256');
    for (;;) {
      const size = fs.readSync(fd, buffer);
      if (!size) return hash.digest('hex');
      hash.update(buffer.subarray(0, size));
    }
  } finally { fs.closeSync(fd); }
}

function validate(id: string, keep: number) {
  if (!Number.isSafeInteger(keep) || keep < 1 || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
    throw Error('Invalid host upgrade receipt or retention count');
  }
}

/** Executed by the verified candidate CLI under the existing host upgrade lease. */
export function bundleRetentionCommand(receipt: HostUpgradeReceipt, keep: number): string {
  validate(receipt.id, keep);
  if (receipt.phase !== 'verified' || receipt.outcome !== 'upgraded') throw Error('Host upgrade is not verified');
  const executable = path.join(receipt.plan.candidate.root, cli);
  return [executable, '--json', 'fleet', 'retain-bundles', receipt.id, String(keep), sha(JSON.stringify(receipt))]
    .map(shellEscape).join(' ');
}

function regular(file: string) {
  return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() === true;
}

function readPhysical(file: string) {
  if (!regular(file) || fs.realpathSync(file) !== file) throw Error('Expected physical host record');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// Only consider directories produced by the immutable installer. Never walk a
// link or remove unrecorded state left inside an older application runtime.
function matchingInstallation(root: string, version: string): boolean {
  const receiptPath = path.join(root, marker);
  if (!regular(receiptPath)) return false;
  const receipt = readPhysical(receiptPath);
  const entries = receipt?.entries;
  if (receipt?.schema !== 1 || receipt.version !== version || !/^[a-f0-9]{64}$/.test(receipt.archiveSha256)
    || entries?.['BUNDLE.json']?.kind !== 'file' || entries?.[cli]?.kind !== 'file'
    || entries?.['package.json']?.kind !== 'file') return false;
  const pending = new Set(Object.keys(entries));
  const device = fs.lstatSync(root).dev;
  const buffer = Buffer.allocUnsafe(128 * 1024);
  function matches(relative: string): boolean {
    for (const name of fs.readdirSync(path.join(root, relative))) {
      const key = relative ? relative + '/' + name : name;
      if (key === marker) continue;
      if (!pending.delete(key)) return false;
      const file = path.join(root, key);
      const entry = entries[key];
      const stat = fs.lstatSync(file);
      if (stat.dev !== device || (!stat.isDirectory() && stat.nlink !== 1)) return false;
      if (stat.isSymbolicLink()) {
        if (entry?.kind !== 'link' || entry.link !== fs.readlinkSync(file)) return false;
      } else if (stat.isDirectory()) {
        if (entry?.kind !== 'directory' || entry.mode !== (stat.mode & 0o777) || !matches(key)) return false;
      } else if (!stat.isFile() || entry?.kind !== 'file' || entry.mode !== (stat.mode & 0o777)
        || hashFile(file, buffer) !== entry.sha256) return false;
    }
    return true;
  }
  return matches('') && !pending.size && readPhysical(path.join(root, 'BUNDLE.json')).version === version
    && readPhysical(path.join(root, 'package.json')).version === version;
}

/** Runs in a short-lived CLI process. No process-table or working directory inference. */
export function retainInstalledBundles(executable: string, id: string, keep: number, digest: string) {
  validate(id, keep);
  const entry = fs.realpathSync(executable);
  const candidate = path.resolve(path.dirname(entry), '../..');
  const versions = path.dirname(candidate);
  const prefix = path.dirname(versions);
  const file = path.join(prefix, 'upgrade-receipts', id + '.json');
  const current = path.join(prefix, 'current');
  function confirmed() {
    const receipt: HostUpgradeReceipt = readPhysical(file);
    if (sha(JSON.stringify(receipt)) !== digest || receipt.schema !== 1 || receipt.id !== id
      || receipt.phase !== 'verified' || receipt.outcome !== 'upgraded'
      || receipt.plan.candidate.root !== candidate || entry !== path.join(candidate, cli)
      || !fs.lstatSync(current).isSymbolicLink() || fs.realpathSync(current) !== candidate) {
      throw Error('Active bundle or host upgrade receipt changed before retention');
    }
    const protectedRoots = [receipt.plan.previous, receipt.plan.candidate].map(bundle => {
      if (versionDir({ prefix, version: bundle.version }) !== bundle.root || fs.realpathSync(bundle.root) !== bundle.root
        || !fs.lstatSync(bundle.root).isDirectory()) throw Error('Host upgrade recovery root changed');
      return bundle.root;
    });
    if (protectedRoots[0] === protectedRoots[1]) throw Error('Host upgrade requires distinct installations');
    // Recheck the journal under the upgrade lease, including a lost terminal
    // write. Recovery can still need either side of another unfinished plan.
    for (const name of fs.readdirSync(path.dirname(file))) {
      if (name === path.basename(file)) continue;
      if (!/^[a-zA-Z0-9_-]{1,128}\.json$/.test(name)) throw Error('Unconfirmed host upgrade journal');
      const other: HostUpgradeReceipt = readPhysical(path.join(path.dirname(file), name));
      if (other?.schema !== 1 || name !== other.id + '.json' || !other.plan ||
          !(other.outcome === 'rolled-back' && other.phase === 'rolled-back' ||
          other.outcome === 'upgraded' && ['verified', 'retained', 'retention-failed'].includes(other.phase)))
        throw Error('Unsettled host upgrade before retention');
    }
    // A separate boot selector or an application executable/working directory
    // in the reviewed plan can still bind an older version.
    for (const name of fs.readdirSync(prefix)) {
      const link = path.join(prefix, name);
      if (fs.lstatSync(link).isSymbolicLink()) protectedRoots.push(fs.realpathSync(link));
    }
    const bindings = JSON.stringify(receipt.plan);
    return (root: string) => protectedRoots.some(target => target === root || target.startsWith(root + path.sep)) ||
      bindings.includes(JSON.stringify(root).slice(1, -1));
  }
  const retained = confirmed();
  const installed = [];
  for (const version of fs.readdirSync(versions)) {
    let root: string;
    try { root = versionDir({ prefix, version }); } catch { continue; }
    const stat = fs.lstatSync(root, { bigint: true });
    if (!stat.isDirectory() || stat.dev !== fs.lstatSync(versions, { bigint: true }).dev ||
        !regular(path.join(root, marker))) continue;
    const suffix = version.split('.').at(-1)!;
    installed.push({ version, root, stat, stamp: /^\d+$/.test(suffix) ? BigInt(suffix) : 0n });
  }
  installed.sort((a, b) => a.stamp === b.stamp ? b.version.localeCompare(a.version) : a.stamp > b.stamp ? -1 : 1);
  const removed: string[] = [];
  const changed: string[] = [];
  for (const { version, root, stat } of installed.slice(keep)) {
    if (retained(root)) continue;
    if (!matchingInstallation(root, version)) { changed.push(version); continue; }
    if (confirmed()(root)) continue;
    const actual = fs.lstatSync(root, { bigint: true });
    if (!actual.isDirectory() || actual.dev !== stat.dev || actual.ino !== stat.ino || actual.ctimeNs !== stat.ctimeNs) {
      throw Error('Installation changed during retention');
    }
    fs.rmSync(root, { recursive: true });
    removed.push(version);
  }
  return { removed, changed };
}
