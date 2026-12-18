import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ExecutionEngine } from '@xec-sh/core';
import { stackDefinitionFingerprint } from '../project/node-stack-stop.js';
import { HOST_BINDING_NAMES, type HostBindingProfile } from '../shared/dto/host-bindings.js';
import { selectBareMetal, withMarker } from './bare-metal-plan.js';
import { HOST_BINDING_PROFILES } from './host-binding-review.js';
import { privateHostConfigEvidence, rootDirectories } from './private-host-config.js';
import { bindService } from './service-binding.js';
import type { IServiceOverride, IServiceRequirement } from './types.js';

type Services = Record<string, IServiceRequirement>;
type Overrides = Record<string, IServiceOverride>;
const properties = ['LoadState', 'UnitFileState', 'ActiveState', 'SubState', 'Job', 'NeedDaemonReload',
  'DropInPaths', 'FragmentPath', 'User', 'MainPID', 'InvocationID'] as const;
const nativeHost = {
  proof: privateHostConfigEvidence,
  async state(unit: string) {
    const engine = new ExecutionEngine({ defaultShell: false, preferLocal: false, quiet: true, enableEvents: false, retry: { retries: 0 } });
    const output = await engine.execute({ adapter: 'local', command: '/usr/bin/systemctl', shell: false, envMode: 'replace',
      args: ['show', '--all', '--no-pager', '--property=' + properties.join(','), unit],
      env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' }, signal: AbortSignal.timeout(5000), timeout: 0, nothrow: true, maxBuffer: 8192 });
    if (output.exitCode !== 0) throw Error('Host service unavailable');
    return output.stdout.trimEnd();
  },
  async readUnit(file: string) {
    await rootDirectories(dirname(file));
    const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const attr = await fd.stat();
      if (!attr.isFile() || attr.uid !== 0 || (attr.mode & 0o022) || attr.size > 128 * 1024 || attr.nlink !== 1)
        throw Error('Untrusted host unit');
      const content = await fd.readFile('utf8');
      const current = await lstat(file);
      if (current.dev !== attr.dev || current.ino !== attr.ino || current.ctimeMs !== attr.ctimeMs)
        throw Error('Host unit changed');
      return content;
    } finally { await fd.close(); }
  },
  async directory(path: string) {
    const stat = await lstat(path, { bigint: true });
    if (!stat.isDirectory()) throw Error('Host storage unavailable');
    return [String(stat.dev), String(stat.ino)];
  },
};

/** The controller checks symbolic references before sending anything. The receiver
 * independently admits only the same complete set of installed private profiles. */
export function preservedHostNames(declared: Services, overrides: Overrides = {}) {
  const selected = Object.entries(declared).filter(([name, service]) => {
    const { provisioning } = bindService(service, overrides[name]);
    if (provisioning === 'none') throw Error('An unbound service has no verifiable preservation identity');
    return provisioning === 'bareMetal';
  });
  if (!selected.length) return [];
  if (selected.length !== HOST_BINDING_NAMES.length || HOST_BINDING_NAMES.some(name =>
    !selected.some(([key]) => key === name) || Object.keys(overrides).some(key => key.endsWith('/' + name))))
    throw Error('Host service has no verifiable preservation identity');
  return [...HOST_BINDING_NAMES];
}

function invocation(raw: string, file: string, user: string) {
  const fields = new Map<string, string>();
  for (const row of raw.split('\n')) {
    const boundary = row.indexOf('=');
    const key = row.slice(0, boundary);
    if (boundary < 1 || fields.has(key)) throw Error('Unverifiable host state');
    fields.set(key, row.slice(boundary + 1));
  }
  const pid = fields.get('MainPID'), id = fields.get('InvocationID');
  if (properties.some(key => !fields.has(key)) || fields.get('LoadState') !== 'loaded' ||
      fields.get('UnitFileState') !== 'enabled' || fields.get('ActiveState') !== 'active' || fields.get('SubState') !== 'running' ||
      fields.get('NeedDaemonReload') !== 'no' || fields.get('DropInPaths') || !/^(?:0)?$/.test(fields.get('Job')!) ||
      fields.get('FragmentPath') !== file || fields.get('User') !== user || !pid || !/^[1-9]\d*$/.test(pid) ||
      !id || !/^(?!0{32}$)[0-9a-f]{32}$/.test(id)) throw Error('Host service is changing or unverified');
  return [pid, id];
}

/** Read-only. No declaration-supplied command, daemon reload, port probe or config read. */
export async function inspectPreservedHosts(declared: Services, overrides: Overrides = {}, host = nativeHost) {
  const names = preservedHostNames(declared, overrides);
  return Promise.all(names.map(async (name: HostBindingProfile) => {
    const expected = HOST_BINDING_PROFILES[name], unit = expected.unit + '.service';
    const file = '/etc/systemd/system/' + unit;
    const spec = selectBareMetal(name, declared[name]!, overrides[name]);
    if (bindService(declared[name]!, overrides[name]).networkMode !== 'mainnet' || !spec ||
        spec.systemdUnit?.replace(/\.service$/, '') !== expected.unit || spec.user !== expected.user ||
        spec.configFile !== expected.config || (spec.unitFile && spec.unitFile !== file) ||
        (expected.chainDataDir && spec.dataDir !== expected.chainDataDir) || !spec.configContent || spec.unresolved?.length || !spec.unitContent)
      throw Error('Host binding does not match the admitted profile');
    const state = async () => invocation(await host.state(unit), file, expected.user);
    const prior = await state();
    const [proof, contents, data] = await Promise.all([host.proof(spec), host.readUnit(file),
      expected.chainDataDir ? host.directory(expected.chainDataDir) : null]);
    if (proof?.state !== 'verified-private' || !/^[a-f0-9]{64}$/.test(proof.receipt) ||
        contents.trimEnd() !== withMarker(spec.unitContent).trimEnd() || prior.join('/') !== (await state()).join('/'))
      throw Error('Cannot confirm the running host service, private binding and unit');
    return { name, fingerprint: stackDefinitionFingerprint([name, prior, file, contents, data, proof.receipt]) };
  }));
}
