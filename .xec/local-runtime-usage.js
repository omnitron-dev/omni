import path from 'node:path';
import fs from 'node:fs/promises';

const hash = /^[a-f0-9]{64}$/;
const invalid = () => { throw Error('Cannot confirm local runtime consumers'); };

// Consult live handles and the mounts of *all* containers, even stopped ones.
// Keep Docker IDs inside the observation. Neither they nor the paths of
// unrelated open files belong in a retirement report.
export async function inspectRuntimeUsage(releases, run, signal, env = process.env) {
  const pins = new Set(), consoles = new Map();
  const command = async (program, args) => {
    let incomplete = false;
    try {
      const output = await run(releases, program, args, {
        signal, timeoutMs: 30_000, outputLimit: 32 * 1024 * 1024,
        onEvent(event) {
          if (event.outputTruncated || event.type === 'command-output' && event.stream === 'stderr') incomplete = true;
        },
      });
      if (!incomplete) return output;
    } catch { signal?.throwIfAborted(); }
    invalid();
  };
  const pin = file => {
    if (!file.startsWith(releases + path.sep)) return;
    const id = file.slice(releases.length + 1).split(path.sep)[0];
    if (!hash.test(id)) invalid();
    pins.add(id);
  };
  const bind = async value => {
    if (typeof value !== 'string' || !path.isAbsolute(value)) invalid();
    const source = path.resolve(value);
    // Some managed mounts are paths inside the VM. Retain explicit references
    // even where the host cannot resolve the mount.
    const actual = await fs.realpath(source).catch(error => {
      if (error.code !== 'ENOENT') invalid();
      return source;
    });
    for (const file of [source, actual]) {
      const relative = path.relative(file, releases);
      if (!relative || (relative !== '..' && !relative.startsWith('..' + path.sep))) invalid();
      pin(file);
    }
  };
  const host = (!env.DOCKER_CONTEXT && env.DOCKER_HOST) ||
    await command('docker', ['context', 'inspect', '--format', '{{(index .Endpoints "docker").Host}}']);
  if (!/^unix:\/\/\/[^\s?#]+$/.test(host)) invalid();
  const docker = args => command('docker', ['--host', host, ...args]);
  const listing = async () => {
    const ids = (await docker(['ps', '--all', '--quiet', '--no-trunc'])).split('\n').filter(Boolean).sort();
    if (!ids.every(id => hash.test(id)) || new Set(ids).size !== ids.length) invalid();
    return ids;
  };
  const ids = await listing();
  const volumes = new Set();
  for (let i = 0; i < ids.length; i += 64) {
    const batch = ids.slice(i, i + 64);
    const lines = (await docker(['container', 'inspect', '--format', '{{.Id}} {{json .Mounts}}', '--', ...batch])).split('\n');
    if (lines.length !== batch.length) invalid();
    for (const [index, line] of lines.entries()) {
      if (!line.startsWith(batch[index] + ' ')) invalid();
      let mounts;
      try { mounts = JSON.parse(line.slice(65)); } catch { invalid(); }
      if (!Array.isArray(mounts)) invalid();
      for (const mount of mounts) {
        if (mount.Type === 'tmpfs') continue;
        if (mount.Type === 'bind') {
          await bind(mount.Source);
          if (mount.Destination === '/usr/share/nginx/html' && mount.RW === false)
            consoles.set(batch[index], mount.Source);
        }
        else if (mount.Type === 'volume' && typeof mount.Name === 'string' && /^[\w][\w.-]*$/.test(mount.Name))
          volumes.add(mount.Name);
        else invalid();
      }
    }
  }
  // Docker's local volume driver can hide a bind behind a VM _data path.
  // Read only its device, never the rest of the driver options.
  const names = [...volumes].sort();
  const format = '{{.Name}} {{.Driver}} {{if .Options}}{{json (index .Options "device")}}{{else}}null{{end}}';
  for (let i = 0; i < names.length; i += 64) {
    const batch = names.slice(i, i + 64);
    const lines = (await docker(['volume', 'inspect', '--format', format, '--', ...batch])).split('\n');
    if (lines.length !== batch.length) invalid();
    for (const [index, line] of lines.entries()) {
      const prefix = batch[index] + ' local ';
      if (!line.startsWith(prefix)) invalid();
      const device = line.slice(prefix.length);
      if (device !== 'null') {
        let file;
        try { file = JSON.parse(device); } catch { invalid(); }
        await bind(file);
      }
    }
  }
  const handles = await command('lsof', ['-nP', '-a', '-u', String(process.getuid()), '-F0n']);
  if (!handles.startsWith('p') || !handles.endsWith('\0') || !handles.includes('\0n/')) invalid();
  for (const field of handles.split('\0')) if (field.startsWith('n/')) pin(field.slice(1));
  if (ids.join() !== (await listing()).join()) invalid();
  const complete = new Set(ids);
  return { artifacts: [...pins].sort(), containsContainer: id => complete.has(id),
    mountsConsole: (id, artifact) => consoles.get(id) === path.join(releases, artifact, 'packages/0/webapp/dist') };
}
