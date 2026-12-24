import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readFile, realpath, statfs, unlink, type FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest, parseStrict } from '../../data/operations/recovery-observations.js';
import { loadRelease, type LoadedRelease } from '../release/load.js';
import { stableJson } from '../shared/canonical-json.js';
import type { PipelineDef } from '../shared/dto/pipelines.js';
import { readRecoveryProbeObject, readRecoveryQualificationRelease, readRecoveryStaticIndex,
  installedRecoveryCommand, type RecoveryQualificationExpected } from './recovery-qualification.js';

const MiB = 1024 ** 2;
const reserve = 1024 * MiB;
const limit = 8 * reserve;
const roles = ['incumbent', 'candidate', 'recovery'] as const;

/** Prepare QA-local immutable inputs for the controller's independently reconstructed graph. */
export async function stageRecoveryInputs(definitionFile: string, store: string, source: string) {
  const def = parseStrict(await readFile(definitionFile)) as PipelineDef;
  const step = def.steps?.[0];
  if (def.steps?.length !== 1 || step?.name !== 'qualify-recovery' || step?.kind !== 'shell' || typeof step.run !== 'string')
    throw Error('Expected the exact Pipeline definition emitted by the controller');
  const { spec } = await installedRecoveryCommand(step);
  const releases = await Promise.all(roles.map(async role => {
    const loaded = await loadRelease(spec[role].id, store);
    if (!isDeepStrictEqual(await readRecoveryQualificationRelease(loaded, source), spec[role]))
      throw Error('Local issuer release differs from qualification plan: ' + role);
    return loaded;
  }));
  const { probe, bytes } = await readRecoveryProbeObject(source, spec.candidate.commit, spec.probe.commit);
  if (!isDeepStrictEqual(probe, spec.probe)) throw Error('Committed probe or policy differs from the qualification plan');
  return retainRecoveryInputs(os.homedir(), spec, bytes, releases, 'pipeline');
}

async function checkDirectory(dir: string, privateMode: boolean) {
  const st = await lstat(dir);
  if (!st.isDirectory() || await realpath(dir) !== dir || st.uid !== process.getuid?.() ||
      (privateMode ? (st.mode & 0o7777) !== 0o700 : (st.mode & 0o022) !== 0))
    throw Error('QA input storage is not a physical, privately controlled directory');
}

async function ensureDirectory(dir: string, privateMode: boolean) {
  try { await mkdir(dir, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  await checkDirectory(dir, privateMode);
}

// Pin the open source, including on duplicate inputs. A changed file must not
// pass because a different role already supplied its former digest.
async function transfer(input: Buffer | string, sha: string, size: number, out?: FileHandle, stored = false) {
  if (Buffer.isBuffer(input)) {
    if (digest(input) !== sha) throw Error('QA bytes changed during staging');
    await out?.writeFile(input);
    return;
  }
  const fd = await open(input, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const st = await fd.stat();
    if (!st.isFile() || st.size !== size || (stored && (st.uid !== process.getuid?.() || (st.mode & 0o7777) !== 0o400)))
      throw Error('Invalid QA input file');
    const hash = createHash('sha256');
    let read = 0;
    for await (const chunk of fd.createReadStream({ autoClose: false })) {
      read += chunk.length;
      if (read > size) throw Error('QA input grew during staging');
      hash.update(chunk);
      await out?.writeFile(chunk);
    }
    if (read !== size || hash.digest('hex') !== sha) throw Error('Input changed during staging');
  } finally { await fd.close(); }
}

/** Both callers establish provenance first. Only verified bytes are linked
 * under their digest, never replacing existing evidence or running a probe. */
export async function retainRecoveryInputs(home: string, spec: RecoveryQualificationExpected, probe: Buffer,
  releases: readonly LoadedRelease[], mode: 'pipeline' | 'handler') {
  const handler = mode === 'handler';
  if (releases.length !== roles.length || !path.isAbsolute(home)) throw Error('Invalid QA inputs');
  await checkDirectory(home, handler);
  const parent = path.join(home, '.omnitron'), root = path.join(parent, 'recovery-inputs');
  await ensureDirectory(parent, handler);
  if (handler) await ensureDirectory(path.join(parent, 'recovery-transcripts'), true);
  await ensureDirectory(root, handler);

  const seen = new Set<string>();
  let bytes = 0;
  const retain = async (sha: string, input: Buffer | string, max: number) => {
    if (!/^[0-9a-f]{64}$/.test(sha)) throw Error('Invalid QA archive digest');
    const size = Buffer.isBuffer(input) ? input.length : (await lstat(input)).size;
    if (size > max) throw Error('QA input exceeds its role limit');
    if (seen.has(sha)) {
      await transfer(input, sha, size);
      return;
    }
    bytes += size;
    if (bytes > limit) throw Error('QA input set exceeds its size budget');
    const dest = path.join(root, sha);
    const existing = await lstat(dest).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (existing) {
      await transfer(input, sha, size);
    } else {
      const fs = await statfs(root);
      if (fs.bavail * fs.bsize < size + reserve) throw Error('Insufficient free space on QA node');
      const part = path.join(root, '.stage-' + randomUUID());
      const out = await open(part, 'wx', 0o600);
      try {
        try {
          await transfer(input, sha, size, out);
          await out.chmod(0o400);
        } finally { await out.close(); }
        try { await link(part, dest); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      } finally { await unlink(part); }
    }
    await transfer(dest, sha, size, undefined, true).catch(() => {
      throw Error('Existing QA input is damaged: ' + sha);
    });
    seen.add(sha);
  };
  await retain(spec.probe.sha256, probe, 256 * 1024);
  for (const [i, release] of releases.entries()) {
    const role = spec[roles[i]!];
    await retain(role.manifestSha256, path.join(release.root, 'manifest.json'), 16 * MiB);
    for (const file of release.files) await retain(role.artifacts[file.app]!, file.path, reserve);
    if (!release.staticsDir) continue;
    const { index } = await readRecoveryStaticIndex(release.staticsDir);
    await retain(role.staticsIndexSha256!, Buffer.from(stableJson(index)), 4 * MiB);
    for (const [name, entry] of Object.entries(index)) await retain(entry.sha256, path.join(release.staticsDir, name), 128 * MiB);
  }
  return { root, files: seen.size, bytes };
}
