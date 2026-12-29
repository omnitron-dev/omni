import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest, encoded, parseStrict } from '../../data/operations/recovery-observations.js';
import { emittedFile, rebuildEntries, type EsbuildEntries } from './esbuild-inputs.js';
import { frozenExternals } from './esbuild-externals.js';
import { externalPackage } from './esbuild-lock.js';
import { frozenMember } from './frozen-installation.js';
import { sha256File } from './portable-archive.js';
import { releaseLocation } from './workspace-source.js';
import type { MigrationProgramInput } from './migration-programs.js';

const receiptName = '.omnitron-esbuild-recovery.json';
const maxReceipt = 4 * 1024 * 1024;

export function migrationEntries(programs: readonly MigrationProgramInput[]) {
  return programs.map(p => {
    if (p.mode !== 'config' || emittedFile(p.source) !== p.release)
      throw Error('Expected an esbuild config migration entry');
    return p.source;
  });
}

async function checkedFile(payload: string, name: string, limit: number) {
  const file = path.join(payload, name);
  const info = await fs.lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > limit || await fs.realpath(file) !== file)
    throw Error('Expected a bounded physical esbuild proof file');
  const bytes = await fs.readFile(file);
  if (bytes.length !== info.size) throw Error('File changed during esbuild review');
  return bytes;
}

/** The issuer and reviewer each derive this from their own Git replay and the
 * physical, privately materialized package. No application-supplied metafile. */
async function evidence(payload: string, entries: EsbuildEntries) {
  const { receipt, executable } = entries;
  const manifest = parseStrict(await checkedFile(payload, 'package.json', 1024 * 1024)) as Record<string, unknown>;
  const dependencies = manifest['dependencies'] as Record<string, string> | undefined;
  if (manifest['name'] !== receipt.name || manifest['version'] !== receipt.version ||
      receipt.bindings.packages.some(p => dependencies?.[p.name] !== p.specifier) ||
      manifest['type'] !== 'module' || !isDeepStrictEqual(manifest['omnitronEsbuildRecovery'], receipt.profile))
    throw Error('Unconfirmed esbuild declaration in staged application');
  for (const entry of receipt.entries) {
    if (await sha256File(await frozenMember(payload, entry.output)) !== entry.sha256)
      throw Error('Unreproducible esbuild output');
  }
  const pins = await frozenExternals(payload, receipt.profile.externals, [executable.output]);
  const packages = new Map(receipt.bindings.packages.map(p => [p.name, p.version]));
  for (const [specifier, version] of pins.resolutions) {
    if (!specifier || (!specifier.startsWith('node:') && (!version || packages.get(externalPackage(specifier)) !== version)))
      throw Error('Frozen external package differs from Git lock');
  }
  const bytes = encoded({ ...receipt, ...pins });
  if (bytes.length > maxReceipt) throw Error('Esbuild recovery evidence too large');
  return { bytes, sha256: digest(bytes), toolchainSha256: receipt.toolchainSha256, ...pins };
}

export interface RecoverySource {
  workspace: string;
  directory: string;
  commit: string;
  programs: readonly MigrationProgramInput[];
}

export async function replayRecoverySource({ workspace, directory, commit, programs }: RecoverySource) {
  const { root, configuration } = await releaseLocation(workspace);
  return rebuildEntries({ repository: root, workspace: configuration || '.', directory, commit },
    migrationEntries(programs));
}

export async function sealEsbuildRecovery(input: RecoverySource & { payload: string }) {
  const { payload } = input;
  const entries = await replayRecoverySource(input);
  if (!entries) return undefined;
  const { bytes, sha256, toolchainSha256, dependenciesSha256 } = await evidence(payload, entries);
  await fs.writeFile(path.join(payload, receiptName), bytes, { flag: 'wx', mode: 0o600 });
  return { sha256, toolchainSha256, dependenciesSha256, bootstrap: entries.receipt.entries[0]!.output };
}

export async function verifyEsbuildSeal(payload: string, entries: EsbuildEntries, expected: string) {
  const stored = await checkedFile(payload, receiptName, maxReceipt);
  if (digest(stored) !== expected) throw Error('Unpinned esbuild evidence');
  const { bytes, ...result } = await evidence(payload, entries);
  if (!bytes.equals(stored)) throw Error('Esbuild evidence differs from replay');
  return result;
}
