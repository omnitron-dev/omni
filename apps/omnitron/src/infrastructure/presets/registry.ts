/**
 * Preset Registry — Maps preset names to IServicePreset implementations.
 *
 * Ships with built-in presets for common infrastructure.
 * Projects can register custom presets for specialized services.
 */

import type { IServicePreset, IPresetServiceConfig } from './types.js';
import type { IServiceRequirement, IDockerServiceConfig } from '../types.js';
import { renderTorrc, authorizedClientFiles } from './torrc.js';
import type { ITorPresetConfig } from './tor.js';

// A database declaration can carry a setup plan (databases) alongside the
// server's config. Only argv construction needs the server options. Keep the
// original setup plan intact for postProvision and reject ambiguous input.
function commandSettings(preset: string, settings: Record<string, unknown> = {}): Record<string, unknown> {
  if (preset !== 'redis' && preset !== 'postgres') return settings;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error(`Invalid ${preset} config`);
  }
  const { config, ...options } = settings;
  if (config === undefined) return { config: options };
  if (!config || typeof config !== 'object' || Array.isArray(config) || Object.hasOwn(config, 'config')) {
    throw new Error(`Invalid ${preset} server config`);
  }
  for (const [key, value] of Object.entries(config)) {
    if (Object.hasOwn(options, key) && options[key] !== value) {
      throw new Error(`Conflicting ${preset} config for ${key}`);
    }
  }
  return { config: { ...options, ...config } };
}

export class PresetRegistry {
  private readonly presets = new Map<string, IServicePreset>();

  register(preset: IServicePreset): void {
    this.presets.set(preset.name, preset);
  }

  get(name: string): IServicePreset | undefined {
    return this.presets.get(name);
  }

  has(name: string): boolean {
    return this.presets.has(name);
  }

  list(): string[] {
    return [...this.presets.keys()];
  }

  /**
   * Expand a preset shorthand into a full IServiceRequirement.
   * Merges: preset defaults ← user overrides.
   */
  expand(serviceName: string, config: IPresetServiceConfig): IServiceRequirement {
    const preset = this.presets.get(config.preset);
    if (!preset) {
      throw new Error(
        `Unknown service preset '${config.preset}' for service '${serviceName}'. ` +
        `Available presets: ${this.list().join(', ')}`
      );
    }

    // Merge secrets: preset defaults ← user overrides
    const mergedSecrets: Record<string, string> = { ...preset.defaultSecrets };
    if (config.secrets) {
      for (const [k, v] of Object.entries(config.secrets)) {
        mergedSecrets[k] = typeof v === 'string' ? v : v.secret;
      }
    }

    // A preset's port is the CONTAINER's; a configured port is the host's.
    //
    // These were merged as one, so writing `ports: { http: 8080 }` for the
    // openresty gateway declared that its nginx listens on 8080. It listens
    // on 80 — that is a fact about the image, not something a config can
    // change — so the container published 8080→8080 while the server was on
    // 80, and every connection to it was refused. Measured on the gateway,
    // where the health check reported unhealthy for a container that was
    // serving an onion address correctly through a different path.
    //
    // The same distinction is right for the others and was accidentally
    // harmless there: nobody changes the port Postgres listens on by editing
    // a stack config, they change the one it is published at. `9000` for
    // MinIO means "reach it at 9000", not "rebuild MinIO to listen
    // elsewhere".
    //
    // So: the container port comes from the preset, and anything the config
    // names becomes a host mapping — unless the preset never declared that
    // port, in which case the config is describing a container port the
    // preset does not know about, and it is one.
    const containerPorts: Record<string, number> = { ...preset.defaultPorts };
    const hostMappings: Record<string, number> = { ...config.docker?.portMappings };

    for (const [name, port] of Object.entries(config.ports ?? {})) {
      if (preset.defaultPorts[name] !== undefined) {
        // The preset knows this port: the config is naming where to publish
        // it. An explicit `portMappings` entry still wins — it says the same
        // thing more precisely.
        if (hostMappings[name] === undefined) hostMappings[name] = port;
      } else {
        containerPorts[name] = port;
      }
    }

    const mergedPorts = containerPorts;

    // Build Docker config: inject resolved secrets into environment
    const dockerEnv: Record<string, string> = { ...preset.defaultDocker.environment };
    // For postgres: POSTGRES_USER, POSTGRES_PASSWORD
    // For minio: MINIO_ROOT_USER, MINIO_ROOT_PASSWORD
    // These are preset-specific, already in defaultDocker.environment or set here
    if (preset.name === 'postgres') {
      dockerEnv['POSTGRES_USER'] = mergedSecrets['user'] ?? 'postgres';
      dockerEnv['POSTGRES_PASSWORD'] = mergedSecrets['password'] ?? 'postgres';
    } else if (preset.name === 'minio') {
      dockerEnv['MINIO_ROOT_USER'] = mergedSecrets['accessKey'] ?? 'minioadmin';
      dockerEnv['MINIO_ROOT_PASSWORD'] = mergedSecrets['secretKey'] ?? 'minioadmin';
    } else if (preset.name === 'tor') {
      // The finished torrc, rendered here.
      //
      // It used to travel as a JSON list that a `jq` loop inside the
      // container turned into torrc stanzas. That put the one file which
      // decides whether a service is anonymous behind a shell script nobody
      // could read without starting a container and nothing could test — and
      // a hardening line dropped by a quoting mistake looks exactly like one
      // that was never written.
      const torCfg = (config.config ?? {}) as Partial<ITorPresetConfig>;
      const services = Array.isArray(torCfg.hiddenServices) ? torCfg.hiddenServices : [];
      dockerEnv['OMNITRON_TORRC'] = renderTorrc({ services, extra: torCfg.extraTorrc });

      // Client-authorization keys go to files tor reads out of each service
      // directory, not into the torrc. A key that never reaches
      // `authorized_clients/` is a restriction that silently does not exist.
      const authFiles = authorizedClientFiles(services);
      if (authFiles.length > 0) {
        dockerEnv['OMNITRON_TOR_CLIENT_AUTH_JSON'] = JSON.stringify(authFiles);
      }
    }
    if (config.docker?.environment) {
      Object.assign(dockerEnv, config.docker.environment);
    }

    // Merge Docker config. The command comes from the preset's own builder
    // when it has one, so the `config` block actually reaches the container;
    // an explicit `docker.command` still wins, because a caller who spelled
    // out the command means it.
    const built = preset.buildCommand?.(commandSettings(preset.name, config.config));
    const docker: IDockerServiceConfig = {
      image: config.image ?? preset.defaultImage,
      ...preset.defaultDocker,
      ...(built ? { command: built } : {}),
      ...config.docker,
      // By key: a stack that adds a mount keeps the preset's. Spread whole,
      // `docker.volumes` replaced them — the Tor preset's `/var/lib/tor`, its
      // onion keys and so its address, would have gone the moment a stack
      // gave Tor the gateway's socket to reach.
      ...(preset.defaultDocker.volumes || config.docker?.volumes
        ? { volumes: { ...preset.defaultDocker.volumes, ...config.docker?.volumes } }
        : {}),
      environment: dockerEnv,
      // Where each port is published, after the config's ports were read as
      // host mappings rather than container ones.
      ...(Object.keys(hostMappings).length > 0 ? { portMappings: hostMappings } : {}),
    };

    // Docker passes command arguments directly. Keep configured credentials out of shell programs.
    if (preset.name === 'redis' && mergedSecrets['password']) {
      const password = mergedSecrets['password'];
      const command = [...(docker.command ?? ['redis-server'])];
      const index = command.indexOf('--requirepass');
      if (index >= 0 && (command[index + 1] !== password || command.indexOf('--requirepass', index + 1) >= 0))
        throw new Error('Redis command and service credential disagree');
      if (index < 0) command.push('--requirepass', password);
      docker.command = command;
      dockerEnv['REDISCLI_AUTH'] = password;
    }

    const result: IServiceRequirement = {
      type: preset.type,
      ports: mergedPorts,
      env: preset.generateEnvTemplates?.(config.config ?? {}) ?? {},
      healthCheck: preset.defaultHealthCheck,
      secrets: mergedSecrets,
      docker,
      _preset: config.preset,
    };
    const startupTimeout = config.startupTimeout === undefined ? preset.defaultStartupTimeout : config.startupTimeout;
    if (startupTimeout !== undefined) result.startupTimeout = startupTimeout;
    if (config.critical !== undefined) result.critical = config.critical;
    if (config.bareMetal) result.bareMetal = config.bareMetal;
    if (config.config) result._presetConfig = config.config;
    return result;
  }
}
