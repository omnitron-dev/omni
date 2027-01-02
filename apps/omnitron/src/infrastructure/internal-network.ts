import { createHash } from 'node:crypto';
import { createConnection } from 'node:net';
import { isDeepStrictEqual } from 'node:util';

import type { IDockerServiceConfig, ResolvedContainer } from './types.js';

const prefix = 'omni-internal-';
const groupLabel = 'omnitron.network-group';
const idLabel = 'omnitron.network-id';
const fullId = /^[a-f0-9]{64}$/;
type Labels = Record<string, string>;
type Run = (args: string[]) => Promise<string>;

/** Docker accepts abbreviated IDs in place of network names. Do not let a string opt a peer in. */
export function assertOrdinaryNetwork(name: string, inspection?: string) {
  if (name.includes(prefix)) throw Error('Internal network names are reserved');
  if (inspection === undefined || !/^[a-f0-9]{1,64}$/.test(name)) return;
  const rows: unknown = JSON.parse(inspection);
  if (!Array.isArray(rows) || rows.length !== 1 || !nativeRecord(rows[0]) ||
      typeof rows[0]['Name'] !== 'string' || rows[0]['Name'].startsWith(prefix) ||
      (nativeRecord(rows[0]['Labels']) && groupLabel in rows[0]['Labels']))
    throw Error('A network ID cannot select an internal group');
}

function identity(group: string, labels: Labels) {
  const project = labels['omnitron.project'], stack = labels['omnitron.stack'];
  if (labels['omnitron.managed'] !== 'true' || !project || !stack ||
      ![project, stack].every(part => typeof part === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(part)) ||
      typeof group !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,62}$/.test(group))
    throw Error('An internal network requires a managed stack and an explicit group');
  const hash = createHash('sha256').update(JSON.stringify([project, stack, group])).digest('hex');
  return { name: prefix + hash, group, labels: {
    'omnitron.managed': 'true', 'omnitron.project': project, 'omnitron.stack': stack, [groupLabel]: group,
  } };
}

type Identity = ReturnType<typeof identity>;

export function internalNetworkSpec(network: IDockerServiceConfig['network'], labels: Labels):
  Pick<ResolvedContainer, 'network' | 'internalNetwork'> {
  if (typeof network === 'string') {
    assertOrdinaryNetwork(network);
    return { network };
  }
  // Leave historical object declarations without the new opt-in unchanged.
  if (!network || !('internal' in network)) return {};
  if (network.internal !== true || (network.driver !== undefined && network.driver !== 'bridge') ||
      Object.keys(network).some(key => !['internal', 'name', 'driver'].includes(key)))
    throw Error('Only an explicitly internal named bridge is supported');
  return { network: identity(network.name, labels).name, internalNetwork: network.name };
}

export function validateInternalNetwork(spec: Pick<ResolvedContainer, 'network' | 'internalNetwork' | 'name' |
  'labels' | 'extraHosts' | 'critical' | 'image' | 'ports' | 'volumes' | 'restart' | 'internalProbeNetrc'>): Identity | undefined {
  if (spec.internalNetwork === undefined) {
    if (spec.internalProbeNetrc !== undefined) throw Error('The internal health account requires an internal group');
    if (spec.network) assertOrdinaryNetwork(spec.network);
    return undefined;
  }
  const owner = identity(spec.internalNetwork, spec.labels);
  const source = spec.name + '-probe-netrc';
  if (spec.internalProbeNetrc !== undefined || spec.volumes.some(v => v.source === source)) {
    const name = ['omnitron.project', 'omnitron.stack', 'omnitron.service'].map(key => spec.labels[key]).join('-');
    if (spec.internalProbeNetrc !== true || name !== spec.name || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(name) ||
        spec.volumes.filter(v => v.source === source).length !== 1 ||
        !spec.volumes.some(v => v.source === source && v.target === '/run/probe' && v.readonly === true) ||
        spec.volumes.some(v => v.source !== source && (v.target === '/' || v.target === '/run' ||
          /^\/run\/probe(?:\/|$)/.test(v.target) || /(?:^|\/)\.{1,2}(?:\/|$)|\/\/|\/$/.test(v.target))))
      throw Error('Expected one dedicated read-only internal probe-netrc volume and an exact container name');
  }
  if (spec.restart !== 'no') throw Error("Internal services require Docker restart 'no' so Omnitron can verify each launch");
  if (spec.network !== owner.name || spec.extraHosts?.length || spec.critical === false ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(spec.name) ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:/@-]*$/.test(spec.image) || !spec.labels['omnitron.service'] ||
      new Set(spec.volumes.map(v => v.target)).size !== spec.volumes.length ||
      spec.volumes.some(v => !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(v.source) ||
        !/^\/[^:,"\0\r\n]*$/.test(v.target) || /(?:^|\/)docker\.sock(?:\/|$)/.test(v.target)) ||
      spec.ports.some(p => p.bindHost !== '127.0.0.1' ||
        ![p.container, p.host].every(n => Number.isSafeInteger(n) && n > 0 && n <= 65535)))
    throw Error('Internal services require their own bridge, named volumes, loopback ports and no extra hosts');
  return owner;
}

export function internalGroups(specs: readonly ResolvedContainer[]): ResolvedContainer[][] {
  const groups = new Map<string, ResolvedContainer[]>();
  for (const spec of specs) {
    const owner = validateInternalNetwork(spec);
    if (!owner) continue;
    const entries = groups.get(owner.name) ?? [];
    entries.push(spec);
    groups.set(owner.name, entries);
  }
  return [...groups.values()];
}

export type InternalBridge = { id: string; owner: Identity; members: Map<string, { name: string; endpointId: string }> };

const networkFormat = `{"name":{{json .Name}},"id":{{json .Id}},"internal":{{json .Internal}},"driver":{{json .Driver}},
  "scope":{{json .Scope}},"labels":{{json .Labels}},"options":{{json .Options}},"members":{{json .Containers}}}`;

function nativeRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

async function inspect(run: Run, owner: Identity): Promise<InternalBridge> {
  const data: unknown = JSON.parse(await run(['network', 'inspect', '--format', networkFormat, '--', owner.name]));
  if (!nativeRecord(data) || data['name'] !== owner.name || data['internal'] !== true ||
      data['scope'] !== 'local' || data['driver'] !== 'bridge' || !isDeepStrictEqual(data['labels'], owner.labels) ||
      typeof data['id'] !== 'string' || !fullId.test(data['id']) ||
      !nativeRecord(data['options']) || Object.keys(data['options']).length || !nativeRecord(data['members']))
    throw Error('Docker did not confirm the dedicated internal bridge and its owner');
  const members: InternalBridge['members'] = new Map();
  for (const [id, endpoint] of Object.entries(data['members'])) {
    if (!fullId.test(id) || !nativeRecord(endpoint) || typeof endpoint['Name'] !== 'string' || !endpoint['Name'] ||
        typeof endpoint['EndpointID'] !== 'string' || !fullId.test(endpoint['EndpointID']))
      throw Error('Unconfirmed internal network membership');
    members.set(id, { name: endpoint['Name'], endpointId: endpoint['EndpointID'] });
  }
  return { id: data['id'], owner, members };
}

export async function readInternalBridge(run: Run, owner: Identity, create = false): Promise<InternalBridge> {
  const security: unknown = JSON.parse(await run(['info', '--format', '{{json .SecurityOptions}}']));
  if (!Array.isArray(security) || !security.includes('name=rootless'))
    throw Error('An internal group requires a verified rootless Docker engine');
  try { return await inspect(run, owner); }
  catch (error) {
    const failure = error as { code?: string; stderr?: string; signal?: string; aborted?: boolean };
    const reason = failure.stderr?.trim().replace(/^Error(?: response from daemon)?:\s*/i, '').toLowerCase();
    if (!create || failure.code !== 'COMMAND_FAILED' || failure.signal || failure.aborted ||
        !['no such network: ' + owner.name, 'network ' + owner.name + ' not found'].includes(reason ?? '')) throw error;
  }
  // A parallel creator is possible. Its network has to pass the same ownership proof.
  let created: string | undefined;
  try {
    created = (await run(['network', 'create', '--internal', '--driver', 'bridge',
      ...Object.entries(owner.labels).flatMap(([k, v]) => ['--label', k + '=' + v]), '--', owner.name])).trim();
    if (!fullId.test(created)) throw Error('Docker did not acknowledge an internal network ID');
  } catch (error) {
    const failure = error as { code?: string; stderr?: string; signal?: string; aborted?: boolean };
    if (failure.code !== 'COMMAND_FAILED' || failure.signal || failure.aborted ||
        !failure.stderr?.trim().endsWith('network with name ' + owner.name + ' already exists')) throw error;
  }
  const network = await inspect(run, owner);
  if (created && network.id !== created) throw Error('The internal network changed during creation');
  return network;
}

export function internalLabels(bridge: InternalBridge) {
  return { [idLabel]: bridge.id, [groupLabel]: bridge.owner.group };
}

export function observedInternalOwner(labels?: Labels): Identity | undefined {
  if (!labels || !(groupLabel in labels || idLabel in labels)) return undefined;
  if (!fullId.test(labels[idLabel] ?? '')) throw Error('Internal network ID is missing');
  return identity(labels[groupLabel]!, labels);
}

export interface InternalEndpoint {
  Id?: string;
  Name?: string;
  Config?: { Labels?: Labels };
  State?: { Status?: string };
  HostConfig?: Record<string, unknown>;
  NetworkSettings?: { Networks?: Record<string, unknown>; Ports?: unknown };
}

/** A commitment to the *effective* Docker overrides. An explicit --entrypoint
 * clears the image CMD, and every subsequent entrypoint word becomes a CMD argument.
 * Neither argv nor image defaults are persisted or returned to a consumer. */
export interface InternalProcessPin {
  defaults: 'image' | 'entrypoint' | 'none';
  digest: string;
}

function words(value: unknown): string[] {
  if (value === null) return [];
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string' || v.includes('\0')))
    throw Error('Invalid internal process declaration');
  return value;
}

function processDigest(entrypoint: string[], cmd: string[]) {
  return createHash('sha256').update(JSON.stringify(['internal-process-v1', entrypoint, cmd])).digest('hex');
}

export function internalProcessPin(spec: Pick<ResolvedContainer, 'entrypoint' | 'command'>): InternalProcessPin {
  const entry = spec.entrypoint === undefined ? [] : words(spec.entrypoint);
  if (spec.entrypoint !== undefined && !entry[0]) throw Error('An explicit entrypoint requires an executable');
  const args = [...entry.slice(1), ...words(spec.command ?? [])];
  return { defaults: entry.length ? 'none' : args.length ? 'entrypoint' : 'image',
    digest: processDigest(entry.slice(0, 1), args) };
}

const imageProcessFormat = `{"id":{{json .Id}},"cmd":{{json (index .Config "Cmd")}},
  "entrypoint":{{json (index .Config "Entrypoint")}},"user":{{json .Config.User}},"cwd":{{json .Config.WorkingDir}}}`;

/** Read only. Even a transport or JSON error may include private arguments, so never propagate it. */
export async function verifyInternalProcess(run: Run, pin: InternalProcessPin, image: string, raw: {
  Image?: string; Path?: string; Args?: unknown; ExecIDs?: unknown;
  Config?: { Cmd?: unknown; Entrypoint?: unknown; User?: string; WorkingDir?: string };
  HostConfig?: Record<string, unknown>;
}) {
  try {
    const cfg = raw.Config, host = raw.HostConfig;
    const restart = host?.['RestartPolicy'];
    const empty = (value: unknown) => value === null || Array.isArray(value) && !value.length;
    if (!cfg || !host || !nativeRecord(restart) || restart['Name'] !== 'no' || restart['MaximumRetryCount'] !== 0 ||
        !empty(raw.ExecIDs) || host['Privileged'] !== false || host['PublishAllPorts'] !== false ||
        !['CapAdd', 'Devices', 'DeviceRequests', 'ExtraHosts', 'VolumesFrom'].every(key => empty(host[key])) ||
        !['PidMode', 'UTSMode', 'IpcMode', 'UsernsMode'].every(key => ['', 'private'].includes(String(host[key]))) ||
        !empty(host['SecurityOpt']) || host['NetworkMode'] === 'host') throw Error();
    const defaults: unknown = JSON.parse(await run(['image', 'inspect', '--format', imageProcessFormat, '--', image]));
    if (!nativeRecord(defaults) || defaults['id'] !== raw.Image || typeof cfg.User !== 'string' || cfg.User !== defaults['user'] ||
        typeof cfg.WorkingDir !== 'string' || cfg.WorkingDir !== defaults['cwd']) throw Error();
    const entry = words(cfg.Entrypoint), args = words(cfg.Cmd);
    const argv = [...entry, ...args];
    if (!argv[0] || raw.Path !== argv[0] || !isDeepStrictEqual(words(raw.Args), argv.slice(1)) ||
        !['none', 'entrypoint', 'image'].includes(pin.defaults) ||
        (pin.defaults !== 'none' && !isDeepStrictEqual(entry, words(defaults['entrypoint']))) ||
        (pin.defaults === 'image' && !isDeepStrictEqual(args, words(defaults['cmd']))) ||
        pin.digest !== processDigest(pin.defaults === 'none' ? entry : [], pin.defaults === 'image' ? [] : args))
      throw Error();
  } catch {
    throw Error('Internal process, image or container privileges could not be verified');
  }
}

function loopbackPorts(bindings: unknown): string[] {
  if (bindings == null) return [];
  if (!nativeRecord(bindings)) throw Error('Invalid internal port bindings');
  return Object.entries(bindings).flatMap(([to, hosts]) => {
    if (hosts === null) return [];
    if (!Array.isArray(hosts) || !/^\d+\/tcp$/.test(to)) throw Error('Invalid internal port bindings');
    return hosts.map(item => {
      if (!nativeRecord(item) || item['HostIp'] !== '127.0.0.1' || typeof item['HostPort'] !== 'string' ||
          !/^[1-9][0-9]{0,4}$/.test(item['HostPort']) || Number(item['HostPort']) > 65535)
        throw Error('An internal service can only publish on loopback');
      return to + ':' + item['HostPort'];
    });
  }).sort();
}

/** Bind both ends of the Docker edge. A label alone cannot prove membership. */
export function verifyInternalEndpoint(bridge: InternalBridge, raw: InternalEndpoint, desired?: Pick<ResolvedContainer, 'ports'>) {
  const { id, owner, members } = bridge;
  const network = raw.NetworkSettings?.Networks, keys = Object.keys(network ?? {});
  const endpoint = network?.[owner.name] ?? network?.[id];
  const running = raw.State?.Status === 'running';
  const member = raw.Id && members.get(raw.Id);
  const ports = loopbackPorts(raw.HostConfig?.['PortBindings']);
  if (!raw.Id || !fullId.test(raw.Id) || raw.HostConfig?.['NetworkMode'] !== id ||
      !Object.entries({ ...owner.labels, [idLabel]: id }).every(([key, value]) => raw.Config?.Labels?.[key] === value) ||
      keys.length !== 1 || !nativeRecord(endpoint) ||
      (endpoint['NetworkID'] !== id && (running || endpoint['NetworkID'] !== '')) ||
      (running && (!member || raw.Name !== '/' + member.name || endpoint['EndpointID'] !== member.endpointId ||
        !isDeepStrictEqual(ports, loopbackPorts(raw.NetworkSettings?.Ports)))) ||
      (desired && !isDeepStrictEqual(ports, desired.ports.map(p => p.container + '/tcp:' + p.host).sort())))
    throw Error('Internal network endpoint, identity or port bindings differ');
  return { group: owner.group, id };
}

/** A successful TCP connection proves host reachability, never authority to issue an RPC. */
export async function probeInternalPort(port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const stop = (error?: Error) => {
      socket.destroy();
      if (error) reject(Error('The internal service is not reachable on loopback'));
      else resolve();
    };
    socket.setTimeout(1500, () => stop(Error('timeout')));
    socket.once('error', stop);
    socket.once('connect', () => stop());
  });
}
