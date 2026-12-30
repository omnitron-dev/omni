import { describe, expect, it } from 'vitest';
import { DEFAULT_ECOSYSTEM } from '../../src/config/defaults.js';
import type { IAppDefinition, IEcosystemConfig, IStackConfig } from '../../src/config/types.js';
import { resolveStack, resolvedConfigToEnv } from '../../src/project/config-resolver.js';
import { NODE_STACK, selectNodeApps } from '../../src/project/node-app-config.js';
import { resolveNodePlacements } from '../../src/project/stack-placement.js';
import { resolveStackApps } from '../../src/release/stack-installation.js';
import { ProjectService } from '../../src/services/project.service.js';

const definition = (name: string, config: Pick<IAppDefinition, 'omnitronConfig' | 'requires'>): IAppDefinition => ({
  name,
  version: '1.0.0',
  processes: [{ name: 'http', module: 'http.js' }],
  ...config,
});

// Admitted release definitions are sufficient. No registry, daemon or bootstrap
// loader is available to reconstruct a missing peer on the other placement.
const controller: ProjectService = Object.create(ProjectService.prototype);
const environment = controller['resolveNodeAppEnv'].bind(controller);

describe('Redis bindings delivered to a node', () => {
  it('allocates once across both placements, then delivers only the selected apps on loopback', async () => {
    const stack: IStackConfig = {
      type: 'cluster',
      apps: ['main', 'pricing', 'reader', 'tail'],
      nodes: [
        { host: 'one.example', role: 'app', apps: ['main', 'pricing'] },
        { host: 'two.example', role: 'worker', apps: ['reader', 'tail'] },
      ],
      settings: { redisDbOffset: 2 },
      infrastructure: {
        redis: { port: 16379, password: 'fixture', databases: { pricing: 2, gateway: 4, 'main:notifications': 9 } },
        services: { gateway: { preset: 'openresty' } },
      },
      serviceOverrides: { 'reader/catalog': { external: { host: 'index.example', ports: { api: 9191 } } } },
    };
    const definitions = new Map([
      ['excluded', definition('excluded', { omnitronConfig: { redis: true } })],
      ['main', definition('main', { omnitronConfig: { redis: true, services: { notifications: true } } })],
      ['pricing', definition('pricing', { omnitronConfig: { redis: true } })],
      [
        'reader',
        definition('reader', {
          omnitronConfig: {
            redis: true,
            services: { discovery: true, pricing: true },
            infrastructure: { catalog: { ports: { api: 8181 }, env: { CATALOG: '${host}:${port:api}' } } },
          },
        }),
      ],
      ['tail', definition('tail', { omnitronConfig: { redis: true } })],
    ]);
    const config: IEcosystemConfig = {
      ...DEFAULT_ECOSYSTEM,
      project: 'sample',
      apps: [...definitions.keys()].map((name) => ({
        name,
        env: { CUSTOM: name },
        releaseFrom: { release: 'bundle', manifestSha256: 'a'.repeat(64), app: name },
      })),
      infrastructure: stack.infrastructure!,
    };
    const placements = resolveNodePlacements(stack, resolveStackApps(stack, config));
    const local = resolveStack(config, 'sample', NODE_STACK, { ...stack, type: 'local' }, definitions);
    const [first, second] = await Promise.all(
      placements.map(async ({ apps }) => {
        const appEnv = await environment(config, 'sample', stack, apps, config.infrastructure, definitions);
        expect(Object.keys(appEnv)).toEqual(apps.map((app) => app.name));
        for (const app of apps) {
          expect(appEnv[app.name]).toEqual(resolvedConfigToEnv(local.appConfigs.get(app.name)!, app.name, NODE_STACK));
        }
        const delivered = selectNodeApps({
          project: 'sample',
          artifactRoot: '/artifacts',
          apps,
          appEnv,
          artifacts: apps.map(({ name }) => ({
            app: name,
            version: '1.0.0',
            launch: { mode: 'script', file: 'dist/server.js', closureSha256: 'b'.repeat(64) },
          })),
        });
        for (const app of delivered)
          expect(app['env']).toEqual({ ...appEnv[String(app['name'])], CUSTOM: app['name'] });
        return appEnv;
      })
    );
    const endpoint = (db: number) => 'redis://:fixture@127.0.0.1:16379/' + db;
    expect(first).toMatchObject({
      main: { REDIS_URL: endpoint(3), GATEWAY_REDIS_URL: endpoint(4), NOTIFICATIONS_REDIS_URL: endpoint(9) },
      pricing: { REDIS_URL: endpoint(2) },
    });
    expect(second).toMatchObject({
      reader: {
        REDIS_URL: endpoint(5),
        DISCOVERY_REDIS_URL: endpoint(7),
        PRICING_REDIS_URL: endpoint(2),
        CATALOG: 'index.example:9191',
      },
      tail: { REDIS_URL: endpoint(6) },
    });
  });

  it('keeps relative preferences and explicitly shared DBs on the legacy path', async () => {
    const config: IEcosystemConfig = { ...DEFAULT_ECOSYSTEM, apps: ['a', 'b', 'c', 'd'].map((name) => ({ name })) };
    const stack: IStackConfig = { type: 'cluster', settings: { redisDbOffset: 3 } };
    const definitions = new Map(
      config.apps.map(({ name }) => [
        name,
        definition(name, {
          requires: { redis: name === 'b' || name === 'd' ? { db: 1 } : {} },
        }),
      ])
    );
    const assigned = await environment(
      config,
      'sample',
      stack,
      config.apps.slice(1),
      { redis: { port: 16379, password: 'fixture' } },
      definitions
    );
    expect(Object.values(assigned).map((env) => new URL(env['REDIS_URL']!).pathname)).toEqual(['/4', '/5', '/4']);
  });

  it('refuses a gateway DB inherited by the lock but absent from stack allocation before opening the mesh', async () => {
    const config: IEcosystemConfig = {
      ...DEFAULT_ECOSYSTEM,
      apps: [{ name: 'main' }],
      infrastructure: { services: { gateway: { preset: 'openresty' } }, redis: { databases: { gateway: 8 } } },
    };
    const stack: IStackConfig = { type: 'remote', nodes: [{ role: 'app', host: 'one.example' }] };
    await expect(
      controller['deployRemoteStack']('sample', 'test', stack, config, { enter() {}, done() {} })
    ).rejects.toThrow('infrastructure.redis.databases.gateway');
  });
});
