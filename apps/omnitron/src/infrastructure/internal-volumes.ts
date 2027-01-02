import { createHash, randomUUID } from 'node:crypto';
import { lstat, opendir, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { validateInternalNetwork } from './internal-network.js';
import { internalProbeVolume } from './internal-probe-netrc.js';
import { ownedContainerId } from './owned-container.js';
import type { ContainerState, ResolvedContainer } from './types.js';

type Run = (args: string[]) => Promise<string>;
type Spec = Parameters<typeof validateInternalNetwork>[0];
const receipt = 'omnitron.internal-volumes';
const ownerLabel = 'omnitron.volume-owner';
const nonceLabel = 'omnitron.volume-creation';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const infoFormat = '{"root":{{json .DockerRootDir}},"security":{{json .SecurityOptions}}}';
const volumeFormat = `{"name":{{json .Name}},"driver":{{json .Driver}},"scope":{{json .Scope}},"labels":{{json .Labels}},
  "options":{{if .Options}}true{{else}}false{{end}},"created":{{json .CreatedAt}},"path":{{json .Mountpoint}}}`;

class VolumeError extends Error {}

function declarations(spec: Spec) {
  const { labels } = spec;
  if (!validateInternalNetwork(spec) || receipt in labels ||
      new Set(spec.volumes.map(v => v.source)).size !== spec.volumes.length)
    throw new VolumeError('Internal volumes require dedicated names and a managed owner');
  return spec.volumes.map(({ source, target, readonly }) => {
    const owner = digest([labels['omnitron.project'], labels['omnitron.stack'], labels['omnitron.service'],
      labels['omnitron.app'], labels['omnitron.internal'], spec.name, spec.internalNetwork, spec.network, source, target, !!readonly]);
    return { source, target, readOnly: !!readonly, owner };
  }).sort((a, b) => a.source < b.source ? -1 : a.source === b.source ? 0 : 1);
}

async function assertUnallocated(root: string, sources: string[], run: Run) {
  const names = new Set((await run(['volume', 'ls', '--format', '{{.Name}}'])).trim().split(/\r?\n/));
  for (const source of sources) {
    // Docker's inventory can be empty while an orphaned directory still exists.
    if (!names.has(source)) {
      try { await lstat(join(root, 'volumes', source)); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
    }
    throw new VolumeError('An internal volume name is already allocated');
  }
}

/** Use the local rootless daemon's actual backing directory. The device number
 * can change on reboot. Creation time and inode survive ordinary data writes. */
async function directory(root: string, source: string, empty: boolean) {
  const path = join(root, 'volumes', source, '_data');
  const parent = await lstat(join(root, 'volumes'), { bigint: true });
  const before = await lstat(path, { bigint: true });
  if (!parent.isDirectory() || !before.isDirectory() || before.dev !== parent.dev ||
      before.birthtimeNs <= 0n || before.ino <= 0n || await realpath(path) !== path)
    throw new VolumeError('Cannot verify the local internal volume directory');
  if (empty) {
    const handle = await opendir(path);
    try {
      if (await handle.read()) throw new VolumeError('New internal volume is not empty');
    } finally { await handle.close(); }
    const after = await lstat(path, { bigint: true });
    if (after.ino !== before.ino || after.dev !== before.dev || after.ctimeNs !== before.ctimeNs)
      throw new VolumeError('New internal volume changed during inspection');
  }
  return [path, String(before.ino), String(before.birthtimeNs)];
}

/** No adoption by name. A new volume must echo our fresh nonce even if another
 * creator wins between the inventory and Docker's idempotent volume create. */
async function measure(spec: Spec, run: Run, create: boolean, empty: boolean, actual?: ContainerState, activate = false) {
  const volumes = declarations(spec);
  const id = actual && ownedContainerId(spec, actual);
  if (actual && (!actual.mounts || actual.mounts.length !== volumes.length))
    throw new VolumeError('Internal volume mounts could not be confirmed');
  if (!volumes.length) return undefined;
  try {
    const { root, security } = JSON.parse(await run(['info', '--format', infoFormat]));
    if (!Array.isArray(security) || !security.includes('name=rootless') || typeof root !== 'string' ||
        !isAbsolute(root) || await realpath(root) !== root)
      throw new VolumeError('Internal volumes require a local rootless Docker engine');
    if (create) {
      await assertUnallocated(root, volumes.map(v => v.source), run);
      if (spec.internalProbeNetrc) await internalProbeVolume(spec.name);
    }
    const identities: unknown[] = [];
    let probe: string | undefined;
    for (const { source, target, readOnly, owner } of volumes) {
      const nonce = create ? randomUUID() : undefined;
      if (nonce && (await run(['volume', 'create', '--driver', 'local', '--label', ownerLabel + '=' + owner,
        '--label', nonceLabel + '=' + nonce, '--', source])).trim() !== source)
        throw new VolumeError('Internal volume creation was not confirmed');
      const volume = JSON.parse(await run(['volume', 'inspect', '--format', volumeFormat, '--', source]));
      const creation = volume.labels?.[nonceLabel];
      if (volume.name !== source || volume.driver !== 'local' || volume.scope !== 'local' || volume.options !== false ||
          volume.path !== join(root, 'volumes', source, '_data') || typeof volume.created !== 'string' ||
          !Number.isFinite(Date.parse(volume.created)) || typeof creation !== 'string' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(creation) ||
          !isDeepStrictEqual(volume.labels, { [ownerLabel]: owner, [nonceLabel]: nonce ?? creation }))
        throw new VolumeError('Internal volume allocation or owner is unconfirmed');
      if (actual && !actual.mounts!.some(m => m.type === 'volume' && m.source === volume.path &&
          m.name === source && m.target === target && m.readOnly === readOnly))
        throw new VolumeError('Internal volume mount differs from its allocation');
      const users = await run(['container', 'ls', '--all', '--no-trunc', '--filter', 'volume=' + source, '--format', '{{.ID}}']);
      if (users.trim() !== (id ?? '')) throw new VolumeError('Cannot verify exclusive internal volume use');
      const account = spec.internalProbeNetrc && source === spec.name + '-probe-netrc';
      const path = await directory(root, source, empty && (create || !account));
      if (account) probe = path[0]!;
      identities.push([owner, creation, Date.parse(volume.created), path]);
    }
    if (probe) {
      return await internalProbeVolume(spec.name, {
        path: probe, access: create ? 'reserve' : activate ? 'activate' : 'verify',
        approve(pin) {
          const allocation = digest([...identities, pin]);
          if (actual && actual.labels?.[receipt] !== allocation)
            throw new VolumeError('Internal probe volume receipt does not match');
          return allocation;
        },
      });
    }
    return digest(identities);
  } catch (error) {
    if (error instanceof VolumeError) throw error;
    // Never propagate local paths, Docker metadata or filenames to an application.
    throw new VolumeError('Could not verify internal volume allocation');
  }
}

/** A replacement may carry forward only the receipt read from its verified predecessor. */
export async function prepareInternalVolumes(spec: ResolvedContainer, retained: string | undefined, run: Run): Promise<Record<string, string>> {
  const allocation = await measure(spec, run, retained === undefined, retained === undefined);
  if (retained !== undefined && retained !== allocation) throw new VolumeError('Retained internal volume changed');
  return allocation ? { [receipt]: allocation } : {};
}

export async function verifyInternalVolumes(spec: Spec, actual: ContainerState, phase: 'created' | 'running',
  retained: string | undefined, run: Run, firstAllocation = false): Promise<string | undefined> {
  const fresh = phase === 'created' && retained === undefined;
  const allocation = await measure(spec, run, false, fresh, actual, firstAllocation && fresh && actual.status === 'created');
  if (actual.labels?.[receipt] !== allocation || (retained !== undefined && retained !== allocation))
    throw new VolumeError('Internal volume receipt does not match the allocation');
  return allocation;
}
