import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { gatewaySelection } from '../../src/infrastructure/gateway-handoff.js';
import { verifyGatewayRender, type GatewayRenderHost } from '../../src/infrastructure/gateway-render.js';
import { GATEWAY_STATIC_ROOT } from '../../src/services/static-carry-forward.js';

const scope = { project: 'shop', stack: 'example' };
const current = '/var/www/portal/current-shop-example';
const live = '/var/www/portal/live-shop-example';
const source = join(homedir(), '.omnitron/stack-config/shop/example/gateway');
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const script = 'GATEWAY_LIVE_ROUTES:=auto --check-live-route link_to "$live" "routes-$scope/$generation" upstream_dir="$live" keepalive_requests 1;';
const template = [
  'http {',
  '  # upstream inert { server ${UPSTREAM_UNUSED_ENDPOINT}; ${UPSTREAM_REQUEST_LIMIT} }',
  '  upstream stream { server ${UPSTREAM_FEED_WS_ENDPOINT}; ${UPSTREAM_REQUEST_LIMIT} }',
  '  upstream catalog {',
  '    server ${UPSTREAM_API_ENDPOINT};',
  '    ${UPSTREAM_REQUEST_LIMIT}',
  '  }',
  '  upstream images { server ${UPSTREAM_IMAGES_HOST}:${UPSTREAM_IMAGES_PORT}; }',
  '  server {',
  '    listen 80;',
  '    # proxy_next_upstream error;',
  '    proxy_next_upstream off;',
  '    include /usr/local/openresty/nginx/conf/listen-unix.conf;',
  '    add_header Content-Security-Policy "script-src ${CSP_SCRIPT_SRC}; worker-src ${CSP_WORKER_SRC};";',
  '    location /items { proxy_pass http://catalog/; }',
  '    location /live { proxy_pass http://stream/; }',
  '    include portal-frontend.conf;',
  '  }',
  '}',
].join('\n');
const rendered = template.replaceAll('${UPSTREAM_REQUEST_LIMIT}', 'keepalive_requests 1;')
  .replace('${UPSTREAM_API_ENDPOINT}', 'unix:' + live + '/api.sock')
  .replace('${UPSTREAM_FEED_WS_ENDPOINT}', 'unix:' + live + '/feed_ws.sock')
  .replace('${UPSTREAM_IMAGES_HOST}:${UPSTREAM_IMAGES_PORT}', 'images.local:8080')
  .replace('${CSP_SCRIPT_SRC}', "'self' 'wasm-unsafe-eval'").replace('${CSP_WORKER_SRC}', "'self' blob:");
const frontend = [
  'root ' + current + ';',
  'location = /generation.json { return 404; }',
  'location ~ "^/[^/]+[.]sock(?:/|$)" { return 404; }',
  'location ~ "^/(?:current|live|routes)-shop-example(?:/|$)" { return 404; }',
].join('\n');
const listeners = { api: 'inventory', feed_ws: 'subscriptions' };

function verify(options: { source?: string; main?: string; portal?: string; ingress?: string;
  changed?: 'current' | 'live'; roles?: Record<string, string> } = {}, stage: Parameters<typeof verifyGatewayRender>[3] = 'selected') {
  const config = options.source ?? template;
  const binding = { uid: 1003, container: sha('container'), volume: 'shop-example-gateway-upstreams',
    startedAt: '2026-01-01T00:00:00Z', entrypointSha256: sha(script), templateSha256: sha(config) };
  const selection = gatewaySelection(scope, { slot: 'a', owner: 'owner', inventory: sha('inventory'), tree: sha('tree'),
    manifestSha256: sha('manifest'), build: 'a'.repeat(16), listeners: options.roles ?? listeners });
  const files = new Map([
    ['/docker-entrypoint.sh', script],
    ['/etc/nginx/templates/nginx.conf', config],
    ['/usr/local/openresty/nginx/conf/nginx.conf', options.main ?? rendered],
    ['/usr/local/openresty/nginx/conf/listen-unix.conf', options.ingress ?? 'listen unix:/run/entry/http.sock;\n'],
    ['/usr/local/openresty/nginx/conf/portal-frontend.conf', options.portal ?? frontend],
    ['/usr/local/openresty/nginx/conf/portal-upstream.conf', 'disable_symlinks on from=$document_root;\nautoindex off;\n'],
  ]);
  const host: GatewayRenderHost = {
    inspect: async () => ({
      id: binding.container, name: '/shop-example-gateway', healthy: 'healthy', started: binding.startedAt,
      path: '/bin/sh', args: ['/docker-entrypoint.sh'], environment: [
        'PORTAL_ROOT=' + current, 'GATEWAY_UPSTREAM_TRANSPORT=unix', 'GATEWAY_UNIX_SOCKET=/run/entry/http.sock',
      ],
      mounts: [
        { Destination: '/docker-entrypoint.sh', Type: 'bind', RW: false, Source: join(source, 'docker-entrypoint.sh') },
        { Destination: '/etc/nginx/templates/nginx.conf', Type: 'bind', RW: false, Source: join(source, 'nginx.conf') },
        { Destination: '/var/www/portal', Type: 'bind', RW: false, Source: GATEWAY_STATIC_ROOT },
        { Destination: '/run/omnitron/upstreams', Type: 'volume', RW: false, Source: '/private', Name: binding.volume },
      ],
    }),
    read: async path => {
      const result = files.get(path);
      if (result === undefined) throw Error('Unexpected file');
      return result;
    },
    links: async () => [options.changed === 'current' ? 'direct' : 'live-shop-example/portal',
      'routes-shop-example/' + (options.changed === 'live' ? sha('other') : selection.id)],
  };
  return verifyGatewayRender(scope, binding, selection, stage, host);
}

it('checks the rendered template with opaque block names, separate TCP upstream and CSP values', async () => {
  await verify({}, 'adopt');
  await verify({}, 'attached');
  await verify({}, 'before');
  await verify();
});

it('checks both selectors after adoption before accepting any change of the serving generation', async () => {
  await verify({ main: 'previous render' }, 'attached');
  await expect(verify({ main: 'previous render' }, 'before')).rejects.toThrow('does not render');
  for (const changed of ['current', 'live'] as const)
    await expect(verify({ changed }, 'attached')).rejects.toThrow('not visible');
});

it.each([
  ['role exchange', rendered.replace(/api\.sock|feed_ws\.sock/g, name => name === 'api.sock' ? 'feed_ws.sock' : 'api.sock')],
  ['wrong proxy', rendered.replace('http://catalog/', 'http://stream/')],
  ['additional server', rendered.replace('/api.sock;', '/api.sock; server 127.0.0.1:9000 backup;')],
  ['additional server block', rendered + '\nserver { proxy_next_upstream off; }'],
  ['duplicate connection limit', rendered.replace('.sock; keepalive_requests 1;', '.sock; keepalive_requests 1; keepalive_requests 1;')],
  ['reused connection', rendered.replace('.sock; keepalive_requests 1;', '.sock; keepalive_requests 2;')],
  ['missing retry guard', rendered.replace('proxy_next_upstream off;', '')],
  ['location retry override', rendered.replace('location /items {', 'location /items { proxy_next_upstream error;')],
  ['additional host directive', rendered.replace('images.local:8080', 'images.local:8080; server localhost:9000')],
  ['invalid TCP port', rendered.replace('images.local:8080', 'images.local:90000')],
  ['CSP escape', rendered.replace("'self' blob:", 'x"; proxy_next_upstream error; #')],
])('rejects a rendered %s', async (_, main) => {
  await expect(verify({ main })).rejects.toThrow('does not render');
});

it.each([
  ['wrong role', template.replace('UPSTREAM_API_ENDPOINT', 'UPSTREAM_OTHER_ENDPOINT')],
  ['duplicate role', template.replace('UPSTREAM_API_ENDPOINT', 'UPSTREAM_FEED_WS_ENDPOINT')],
  ['duplicate upstream', template.replace('upstream catalog', 'upstream stream')],
  ['missing connection limit', template.replace('    ${UPSTREAM_REQUEST_LIMIT}', '')],
  ['extra endpoint', template.replace('    ${UPSTREAM_REQUEST_LIMIT}', '    ${UPSTREAM_REQUEST_LIMIT} server backup:80;')],
  ['commented retry guard', template.replace('proxy_next_upstream off;', '# proxy_next_upstream off;')],
  ['override', template.replace('location /items {', 'location /items { proxy_next_upstream timeout;')],
  ['location-only guard', template.replace('proxy_next_upstream off;', 'location /one { proxy_next_upstream off; }')],
  ['TCP shadow', template.replace('upstream images', 'upstream stream')],
])('rejects a sealed but ambiguous template at adoption, %s', async (_, source) => {
  await expect(verify({ source }, 'adopt')).rejects.toThrow('reviewed gateway template');
});

it('rejects colliding placeholder names and retry overrides from the portal include', async () => {
  await expect(verify({ roles: { ...listeners, 'feed-ws': 'other' } }, 'adopt')).rejects.toThrow('reviewed gateway template');
  await expect(verify({ portal: frontend + '\nlocation /api { proxy_next_upstream error; }' })).rejects.toThrow('does not render');
});

it.each(['', 'listen unix:/run/other.sock;', 'listen unix:/run/entry/http.sock;\nproxy_next_upstream error;'])(
  'checks the retained ingress before publication, %s', async ingress => {
    await expect(verify({ ingress }, 'adopt')).rejects.toThrow('retained gateway listener');
  });
