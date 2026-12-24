import type { RuntimeUpdateIdentity } from './dto/runtime-update.js';

// Each entry leads to independent native reads of a sealed executable. Bound
// the work per role before opening any process or file supplied by the worker.
export const maxRoleCompilers = 16;

/** One deterministic set per role, sharing that role's sealed dependency.
 * Absence is encoded by omitting the field. Never ignore a legacy binding. */
export function pairCompilers(current: RuntimeUpdateIdentity) {
  if (Object.hasOwn(current, 'ownerCompiler') || Object.hasOwn(current, 'backendCompiler'))
    throw Error('Unexpected singular compiler identity');
  const seen = new Set([current.ownerPid, current.guardianPid, current.backendPid, ...current.retiredPids,
    ...(current.applicationChildren ?? []).map(item => item.pid)]);
  for (const group of [current.ownerCompilers, current.backendCompilers]) {
    if (group === undefined) continue;
    if (!Array.isArray(group) || !group.length || group.length > maxRoleCompilers)
      throw Error('Invalid compiler set');
    let previous = 1;
    for (const compiler of group) {
      if (!compiler || !Number.isSafeInteger(compiler.pid) || compiler.pid <= previous || seen.has(compiler.pid) ||
          compiler.packageIndex !== group[0]!.packageIndex || compiler.version !== group[0]!.version ||
          compiler.sha256 !== group[0]!.sha256)
        throw Error('Expected ordered, distinct compiler processes from one sealed package per role');
      previous = compiler.pid;
      seen.add(compiler.pid);
    }
  }
  return [...(current.ownerCompilers ?? []), ...(current.backendCompilers ?? [])];
}
