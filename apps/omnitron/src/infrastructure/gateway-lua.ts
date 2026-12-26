import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { configFilesHash, validatePayload, type ConfigFile } from './config-payload.js';
import { gatewayLuaModule } from './gateway-lua-pair.js';

export function luaFingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function gatewayFiles(files: ConfigFile[]) {
  if (!Array.isArray(files) || !files.length || validatePayload({ gateway: files }).length ||
      new Set(files.map(f => f.path)).size !== files.length ||
      files.some(f => !/^0[67][045][045]$/.test(f.mode) || f.content.includes('\0') ||
        Buffer.from(f.content).toString() !== f.content))
    throw Error('Expected an unambiguous public gateway configuration');
  return files.map(({ path, mode, content }) => ({ path, mode, content }))
    .sort((a, b) => a.path < b.path ? -1 : a.path === b.path ? 0 : 1);
}

// The projection must reproduce mountedConfigDigest, including non-ASCII text.
export function gatewayMount(files: ConfigFile[]) {
  const mounted = files.filter(f => f.path.startsWith('lua/') ||
    ['nginx.conf', 'docker-entrypoint.sh', 'maintenance.html'].includes(f.path));
  return configFilesHash(mounted.map(f => ({
    path: f.path, mode: f.mode.slice(1), content: Buffer.from(f.content).toString('latin1'),
  })));
}

/** A module may be replaced, never removed. Test assets are not mounted. */
export function gatewayDelta(source: ConfigFile[], target: ConfigFile[]) {
  const previous = gatewayFiles(source), next = gatewayFiles(target);
  const old = new Map(previous.map(f => [f.path, f])), current = new Map(next.map(f => [f.path, f]));
  const paths = [...new Set([...old.keys(), ...current.keys()])].filter(p => !isDeepStrictEqual(old.get(p), current.get(p)));
  const modules = paths.filter(p => gatewayLuaModule.test(p));
  const file = modules[0];
  if (!file || modules.length !== 1 || old.get(file)?.mode !== '0644' || current.get(file)?.mode !== '0644' ||
      !current.get(file)?.content.trim() || !old.get(file)?.content.trim() ||
      paths.some(p => p !== file && !/^test\/[A-Za-z0-9_-]+(?:[.-][A-Za-z0-9_-]+)*\.(sh|lua)$/.test(p)))
    throw Error('Only one existing read-only gateway Lua module and unmounted tests can change');
  return { file, previous, next, paths, from: luaFingerprint(previous), to: luaFingerprint(next),
    before: gatewayMount(previous), after: gatewayMount(next) };
}
