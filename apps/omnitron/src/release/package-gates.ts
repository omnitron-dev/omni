import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { GateOutcome } from './manifest.js';

const DEFAULT_TIMEOUT_MS = 120 * 60_000;
interface PackageGates {
  names: string[];
  timeoutMs: ReadonlyMap<string, number>;
  scripts: Record<string, unknown>;
}

/** Read the package scripts declared as release gates from the checked-out workspace. */
export function readPackageGates(workspace: string): PackageGates | undefined {
  const file = path.join(workspace, 'package.json');
  if (!fs.lstatSync(file).isFile()) throw Error('Expected a regular workspace manifest');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  return parsePackageGates(manifest, fs.existsSync(path.join(workspace, 'scripts/gates.mjs')));
}

/** Lifecycle scripts can modify the checkout between installation and any subsequent gate. */
export function verifyPackageGates(workspace: string, committed: PackageGates | undefined, hasRunner: boolean): void {
  const runner = fs.lstatSync(path.join(workspace, 'scripts/gates.mjs'), { throwIfNoEntry: false });
  if (!!runner !== hasRunner || (runner && !runner.isFile()) || !isDeepStrictEqual(readPackageGates(workspace), committed))
    throw Error('Release gate policy or scripts changed after checkout');
}

/** The local preview and the isolated build use the same script declaration. */
export function parsePackageGates(
  manifest: { omnitron?: { release?: { gates?: unknown; gateTimeoutMinutes?: unknown } }; scripts?: Record<string, unknown> }, hasRunner: boolean,
): PackageGates | undefined {
  const gates: unknown = manifest.omnitron?.release?.gates;
  const limits = manifest.omnitron?.release?.gateTimeoutMinutes;
  if (gates === undefined) {
    if (limits !== undefined) throw Error('gateTimeoutMinutes requires package release gates');
    return undefined;
  }
  if (hasRunner)
    throw Error('Choose one release gate definition: package.json omnitron.release.gates or scripts/gates.mjs');
  if (!Array.isArray(gates) || !gates.length || gates.length > 64)
    throw Error('omnitron.release.gates must list 1–64 package script names');
  const seen = new Set<string>();
  for (const name of gates) {
    if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,63}$/.test(name) || seen.has(name))
      throw Error('Release gate script names must be unique, at most 64 characters, and contain no switches, paths or whitespace');
    if (!manifest.scripts || !Object.hasOwn(manifest.scripts, name) ||
        typeof manifest.scripts[name] !== 'string' || !manifest.scripts[name].trim())
      throw Error('Release gate names an undeclared or empty package script: ' + name);
    seen.add(name);
  }
  const timeoutMs = new Map<string, number>();
  if (limits !== undefined) {
    if (!limits || typeof limits !== 'object' || Array.isArray(limits))
      throw Error('gateTimeoutMinutes must map declared gates to whole minutes');
    for (const [name, minutes] of Object.entries(limits)) {
      if (!seen.has(name) || typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440)
        throw Error('gateTimeoutMinutes accepts only declared gates and integer values from 1 to 1440');
      timeoutMs.set(name, minutes * 60_000);
    }
  }
  return { names: [...seen], timeoutMs, scripts: manifest.scripts! };
}

/** The build's step runner owns its process group, deadline, cwd and logs. */
export async function runPackageGates(
  names: readonly string[],
  run: (name: string, index: number, timeoutMs: number) => Promise<{ code: number | null; timedOut: boolean }>,
  signal?: AbortSignal,
  limits?: ReadonlyMap<string, number>,
): Promise<GateOutcome[]> {
  const gates: GateOutcome[] = [];
  for (const [index, name] of names.entries()) {
    const timeoutMs = limits?.get(name) ?? DEFAULT_TIMEOUT_MS;
    if (signal?.aborted) {
      gates.push({ name, timeoutMs, status: 'not-run', detail: 'Build stopped before this package script ran' });
      continue;
    }
    const start = Date.now();
    const result = await run(name, index, timeoutMs);
    const status = result.timedOut ? 'timed-out' : result.code === null || signal?.aborted ? 'killed'
      : result.code === 0 ? 'passed' : 'failed';
    const detail = result.timedOut ? 'Package script exceeded its deadline' : status === 'killed' ? 'Package script was interrupted'
      : 'pnpm run ' + name + ' exited ' + result.code;
    gates.push({ name, status, detail, timeoutMs, durationMs: Date.now() - start });
  }
  return gates;
}
