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
        '(eq $name "GATEWAY_UPSTREAM_TRANSPORT") (eq $name "GATEWAY_UNIX_SOCKET")}}{{json .}}{{println}}{{end}}{{end}}';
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

const withoutComments = (text: string) => text.replace(/^[ \t]*#.*$/gm, '');

/** A socket set cannot distinguish two backends whose destinations were
 * exchanged. Derive the exact endpoints in place from the sealed template.
 * Only a dedicated, single-server upstream may carry a managed socket. */
function liveTemplate(config: string, live: string, roles: string[]) {
  const endpoints = new Map(roles.map(role => [
    role.toUpperCase().replaceAll('-', '_'), 'unix:' + live + '/' + role + '.sock',
  ]));
  const remaining = new Set(endpoints.keys());
  const blocks = new Set<string>();
  const reject = () => { throw Error('Invalid live upstream or retry policy in the reviewed gateway template'); };
  if (!roles.length || remaining.size !== roles.length) reject();
  const directives = withoutComments(config);
  const other = directives.replace(
    /\bupstream\s+([\w.-]+)\s*\{\s*server\s+\$\{UPSTREAM_([A-Z0-9_]+)_ENDPOINT\}\s*;\s*\$\{UPSTREAM_REQUEST_LIMIT\}\s*\}/g,
    (_, block: string, role: string) => {
      if (!remaining.delete(role) || blocks.has(block)) reject();
      blocks.add(block);
      return '';
    },
  );
  // A separately declared TCP service may use its own host and port.
  // It must not shadow a managed block or its socket role.
  const rest = other.replace(
    /\bupstream\s+([\w.-]+)\s*\{\s*server\s+\$\{UPSTREAM_([A-Z0-9_]+)_HOST\}:\$\{UPSTREAM_\2_PORT\}\s*;\s*\}/g,
    (_, block: string, role: string) => {
      if (endpoints.has(role) || blocks.has(block)) reject();
      blocks.add(block);
      return '';
    },
  );
  if (remaining.size || /\bupstream\s+|\bkeepalive(?:_requests)?\b|\$\{UPSTREAM_(?:REQUEST_LIMIT|\w+_ENDPOINT)\}/.test(rest) ||
      (rest.match(/\bserver\s*\{/g) ?? []).length !== 1 || (rest.match(/\bproxy_next_upstream\b/g) ?? []).length !== 1 ||
      !/\bserver\s*\{\s*(?:listen\s+[^;{}]+;\s*)*proxy_next_upstream\s+off\s*;/.test(rest)) reject();
  return directives.replace(/\$\{UPSTREAM_([A-Z0-9_]+)_ENDPOINT\}/g, (_, role: string) => endpoints.get(role) ?? reject())
    .replaceAll('${UPSTREAM_REQUEST_LIMIT}', 'keepalive_requests 1;');
}

/** Match blocks and proxy_pass destinations exactly. The remaining
 * substitutions must not introduce directives or line breaks. */
function matchesRender(expected: string, actual: string) {
  let source = 0, output = 0;
  for (const token of expected.matchAll(/\$\{([A-Z0-9_]+)\}/g)) {
    const literal = expected.slice(source, token.index);
    if (!actual.startsWith(literal, output)) return false;
    output += literal.length;
    const name = token[1]!;
    const tail = actual.slice(output);
    const value = /^UPSTREAM_\w+_HOST$/.test(name) ? /^(?:[\w.-]+|\[[0-9a-fA-F:]+\])(?=:)/.exec(tail) :
      /^UPSTREAM_\w+_PORT$/.test(name) ? /^[1-9]\d{0,4}(?=\s*;)/.exec(tail) :
      /^CSP_\w+$/.test(name) ? /^[\w.:*/' -]+(?=;)/.exec(tail) : null;
    if (!value || (name.endsWith('_PORT') && Number(value[0]) > 65535)) return false;
    source = token.index + token[0].length;
    output += value[0].length;
  }
  return expected.slice(source) === actual.slice(output);
}

/** Never execute an unverified entrypoint as a test. Older generations ignore
 * the test flag, rewrite listener state and start another server. Inspect the
 * actual read-only mounts (including the file inode seen INSIDE the container). */
export async function verifyGatewayRender(scope: Scope, binding: GatewayRenderBinding, selection: GatewaySelection,
  stage: 'adopt' | 'attached' | 'before' | 'selected', host: GatewayRenderHost = rootlessDocker(binding)) {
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

  const expected = liveTemplate(config, live, Object.keys(selection.generation.listeners));
  const ingress = env('GATEWAY_UNIX_SOCKET');
  const listener = join(conf, 'listen-unix.conf');
  const includes = [...expected.matchAll(/\binclude\s+([^;\s]+)\s*;/g)].map(match => match[1]);
  if (includes.includes(listener) || ingress) {
    // This server-level file is retained during the reload. It cannot
    // introduce a location that changes the route or enables retries.
    if (includes.filter(path => path === listener).length !== 1 ||
        (ingress && !/^\/[\w./-]+$/.test(ingress)) ||
        (await host.read(listener)).trim() !== (ingress ? 'listen unix:' + ingress + ';' : ''))
      throw Error('The retained gateway listener differs from its startup setting');
  }
  if (stage === 'before' || stage === 'selected') {
    const [main, frontend, upstream] = await Promise.all(['nginx.conf', 'portal-frontend.conf', 'portal-upstream.conf']
      .map(name => host.read(join(conf, name))));
    const roots = [...frontend!.matchAll(/^\s*root\s+([^;\s]+)\s*;/gm)].map(match => match[1]);
    if (!matchesRender(expected, withoutComments(main!)) || !roots.length || roots.some(root => root !== current) ||
        /\b(?:proxy_next_upstream|keepalive_requests|keepalive|proxy_pass|include|upstream)\s/.test(withoutComments(frontend!)) ||
        !frontend!.includes('location = /generation.json { return 404; }') ||
        !frontend!.includes('location ~ "^/[^/]+[.]sock(?:/|$)" { return 404; }') ||
        !frontend!.includes('location ~ "^/(?:current|live|routes)-' + suffix + '(?:/|$)" { return 404; }') ||
        upstream!.trim() !== 'disable_symlinks on from=$document_root;\nautoindex off;')
      throw Error('The running gateway does not render the reviewed live routes');
  }
  // Attachment is to the incumbent. No live-render claim is made until
  // the gateway has loaded the new configuration and passed the next check.
  if ((stage === 'selected' || stage === 'attached') && !isDeepStrictEqual(await host.links([current, live]), [
    'live-' + suffix + '/portal', 'routes-' + suffix + '/' + selection.id,
  ])) throw Error('The selected route is not visible inside the gateway');
  if (!isDeepStrictEqual(state, await host.inspect())) throw Error('Gateway changed during the render check');
}
