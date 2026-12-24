import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';
import type { RuntimeApplicationChild, RuntimeUpdateStatusObservation } from '../shared/dto/runtime-update.js';
import { extraChildren } from './system-pair-compiler.js';
import { RuntimeObservationConflict } from './runtime-observation.js';

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const lifetime = (pid: number) => {
  const stamp = readProcessLifetime(pid);
  if (stamp.state !== 'alive') throw new RuntimeObservationConflict('Application child identity is unavailable');
  return stamp.identity;
};

/** Only a reviewed single-process application may have one direct native
 * companion. The independent operator verifies its origin and each kernel
 * binding. Other descendants remain outside the exact service fence. */
export function observeApplicationChildren(apps: RuntimeUpdateStatusObservation['apps'], eligible: readonly string[]) {
  const result: RuntimeApplicationChild[] = [];
  for (const handleKey of eligible) {
    const app = apps.find(item => item.name === handleKey);
    if (!app?.pid || !app.generation || app.status !== 'online') continue;
    const parentPid = app.pid;
    const parentLifetime = lifetime(parentPid);
    const children = extraChildren(parentPid, new Set());
    if (!children || children.length > 1) throw new RuntimeObservationConflict('Ambiguous application children');
    const pid = children[0];
    if (!pid) continue;
    if (result.length >= 16 || pid <= 1 || pid === parentPid) throw new RuntimeObservationConflict('Invalid application child');
    const life = lifetime(pid);
    const proc = '/proc/' + pid;
    const executable = fs.readlinkSync(proc + '/exe');
    const command = fs.readFileSync(proc + '/cmdline');
    const prefix = Buffer.from(executable + '\0');
    const stat = fs.statSync(proc + '/exe');
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > 64 * 1024 * 1024 ||
        command.length > 65536 || command.at(-1) !== 0 || !command.subarray(0, prefix.length).equals(prefix))
      throw new RuntimeObservationConflict('Unverified application child image or argument vector');
    const sha256 = digest(fs.readFileSync(proc + '/exe'));
    if (lifetime(pid) !== life || lifetime(parentPid) !== parentLifetime ||
        !isDeepStrictEqual(extraChildren(parentPid, new Set()), children) ||
        fs.readlinkSync(proc + '/exe') !== executable || !fs.readFileSync(proc + '/cmdline').equals(command))
      throw new RuntimeObservationConflict('Application child changed during verification');
    result.push({ handleKey, generation: app.generation, parentPid, parentLifetime, pid, lifetime: life, executable,
      sha256, commandSha256: digest(command), argumentsSha256: digest(command.subarray(prefix.length)) });
  }
  return result;
}
