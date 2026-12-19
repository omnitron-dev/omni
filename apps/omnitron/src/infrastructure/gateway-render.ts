import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ExecutionEngine } from '@xec-sh/core';
import { GATEWAY_STATIC_ROOT, gatewayStaticLinkName } from '../services/static-carry-forward.js';
import type { GatewaySelection } from './gateway-handoff.js';

export interface GatewayRenderBinding {
  uid: number;
  container: string;
  startedAt: string;
  volume: string;
  entrypointSha256: string;
  templateSha256: string;
}

type Scope = { project: string; stack: string };
type Mount = { Destination: string; Type: string; Source: string; Name?: string; RW: boolean };
interface Observed {
  id: string; name: string; started: string; healthy: string;
  path: string; args: string[]; mounts: Mount[]; environment: string[];
}
export interface GatewayRenderHost {
  inspect(): Promise<Observed>;
  read(path: string): Promise<string>;
  links(paths: string[]): Promise<string[]>;
}

const portal = '/var/www/portal';
const upstreams = '/run/omnitron/upstreams';
const conf = '/usr/local/openresty/nginx/conf';
const template = '/etc/nginx/templates/nginx.conf';
const entrypoint = '/docker-entrypoint.sh';
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

function rootlessDocker(binding: GatewayRenderBinding): GatewayRenderHost {
  const { container, uid } = binding;
  if (process.platform !== 'linux' || !uid || uid !== process.getuid?.() || !/^[a-f0-9]{64}$/.test(container))
    throw Error('Gateway inspection requires the registered private container service');
  const engine = new ExecutionEngine({ defaultShell: false, preferLocal: false, quiet: true, enableEvents: false,
    retry: { retries: 0 } });
  const docker = async (args: string[]) => {
    const maxBuffer = 256 * 1024;
    const result = await engine.execute({ adapter: 'local', command: '/usr/bin/docker', args, shell: false,
      envMode: 'replace', env: { HOME: homedir(), LC_ALL: 'C', PATH: '/usr/bin:/bin',
        DOCKER_HOST: 'unix:///run/user/' + uid + '/docker.sock' },
      signal: AbortSignal.timeout(8000), timeout: 0, maxBuffer, nothrow: true });
    if (result.exitCode !== 0 || result.stderr.trim() || Buffer.byteLength(result.stdout) >= maxBuffer)
      throw Error('Gateway render inspection failed');
    return result.stdout;
  };
  return {
    async inspect() {
      const fields = ['Id', 'Name', 'State.StartedAt', 'State.Health.Status', 'Path', 'Args', 'Mounts'];
      // Keep credentials out of the child output, including on inspection errors.
      const format = fields.map(field => '{{json .' + field + '}}').join('\n') +
        '\n{{range .Config.Env}}{{ $name := index (split . "=") 0 }}' +
        '{{if or (eq $name "GATEWAY_LIVE_ROUTES") (eq $name "PORTAL_ROOT") (eq $name "PORTAL_DEV_UPSTREAM") ' +
        '(eq $name "GATEWAY_UPSTREAM_TRANSPORT")}}{{json .}}{{println}}{{end}}{{end}}';
      const raw = await docker(['inspect', '--type=container', '--format', format, container]);
      const [id, name, started, healthy, path, args, mounts, ...environment] = raw.trim().split('\n').map(row => JSON.parse(row));
      return { id, name, started, healthy, path, args, mounts, environment };
    },
    read: path => docker(['exec', container, '/bin/cat', path]),
    async links(paths) {
      const result: string[] = [];
      for (const path of paths) {
        const link = await docker(['exec', container, 'readlink', path]);
        if (!link.endsWith('\n')) throw Error('Gateway returned an incomplete link');
        result.push(link.slice(0, -1));
      }
      return result;
    },
  };
}

/** Never execute an unverified entrypoint as a test. Older generations ignore
 * the test flag, rewrite listener state and start another server. Inspect the
 * actual read-only mounts (including the file inode seen INSIDE the container). */
export async function verifyGatewayRender(scope: Scope, binding: GatewayRenderBinding, selection: GatewaySelection,
  stage: 'adopt' | 'before' | 'selected', host: GatewayRenderHost = rootlessDocker(binding)) {
  const suffix = scope.project + '-' + scope.stack;
  const live = portal + '/live-' + suffix;
  const current = join(portal, gatewayStaticLinkName(scope.project, scope.stack));
  const dir = join(homedir(), '.omnitron/stack-config', scope.project, scope.stack, 'gateway');
  const state = await host.inspect();
  const mounted = (path: string, value: string, volume = false) => {
    const entries = state.mounts.filter(mount => mount.Destination === path || mount.Destination.startsWith(path + '/'));
    const mount = entries[0];
    return entries.length === 1 && mount?.Destination === path && mount.RW === false &&
      (volume ? mount.Type === 'volume' && mount.Name === value : mount.Type === 'bind' && mount.Source === value);
  };
  const env = (key: string) => {
    const values = state.environment.filter(row => row.startsWith(key + '='));
    if (values.length > 1) throw Error('Duplicate gateway startup setting');
    return values[0]?.slice(key.length + 1);
  };
  if (!/^[a-zA-Z0-9_-]+$/.test(suffix) || live.length > 89 ||
      state.id !== binding.container || state.name !== '/' + suffix + '-gateway' || state.started !== binding.startedAt ||
      state.healthy !== 'healthy' || state.path !== '/bin/sh' || !isDeepStrictEqual(state.args, [entrypoint]) ||
      env('PORTAL_ROOT') !== current || env('GATEWAY_UPSTREAM_TRANSPORT') !== 'unix' ||
      (env('GATEWAY_LIVE_ROUTES') ?? 'auto') !== 'auto' || env('PORTAL_DEV_UPSTREAM') ||
      !mounted(portal, GATEWAY_STATIC_ROOT) || !mounted(upstreams, binding.volume, true) ||
      !mounted(entrypoint, join(dir, 'docker-entrypoint.sh')) || !mounted(template, join(dir, 'nginx.conf')))
    throw Error('Gateway startup or read-only mounts differ from the reviewed container');

  const [script, config] = await Promise.all([host.read(entrypoint), host.read(template)]);
  if (digest(script) !== binding.entrypointSha256 || digest(config) !== binding.templateSha256 ||
      !script.includes('GATEWAY_LIVE_ROUTES:=auto') || !script.includes('--check-live-route') ||
      !script.includes('link_to "$live" "routes-$scope/$generation"') || !script.includes('upstream_dir="$live"') ||
      !script.includes('keepalive_requests 1;') || !config.includes('$' + '{UPSTREAM_REQUEST_LIMIT}'))
    throw Error('The mounted gateway cannot retain live routing on restart');

  if (stage !== 'adopt') {
    const [main, frontend, upstream] = await Promise.all(['nginx.conf', 'portal-frontend.conf', 'portal-upstream.conf']
      .map(name => host.read(join(conf, name))));
    const sockets = [...main!.matchAll(/^\s*server\s+unix:([^;\s]+)\s*;\s*keepalive_requests\s+1\s*;/gm)].map(match => match[1]).sort();
    const roles = Object.keys(selection.generation.listeners).sort();
    const roots = [...frontend!.matchAll(/^\s*root\s+([^;\s]+)\s*;/gm)].map(match => match[1]);
    if (!isDeepStrictEqual(sockets, roles.map(role => live + '/' + role + '.sock').sort()) ||
        (main!.match(/^\s*server\s+unix:/gm) ?? []).length !== roles.length ||
        !/^\s*proxy_next_upstream\s+off\s*;/m.test(main!) || !roots.length || roots.some(root => root !== current) ||
        !frontend!.includes('location = /generation.json { return 404; }') ||
        !frontend!.includes('location ~ "^/[^/]+[.]sock(?:/|$)" { return 404; }') ||
        !frontend!.includes('location ~ "^/(?:current|live|routes)-' + suffix + '(?:/|$)" { return 404; }') ||
        upstream!.trim() !== 'disable_symlinks on from=$document_root;\nautoindex off;')
      throw Error('The running gateway does not render the reviewed live routes');
    if (stage === 'selected' && !isDeepStrictEqual(await host.links([current, live]), [
      'live-' + suffix + '/portal', 'routes-' + suffix + '/' + selection.id,
    ])) throw Error('The selected route is not visible inside the gateway');
  }
  if (!isDeepStrictEqual(state, await host.inspect())) throw Error('Gateway changed during the render check');
}
