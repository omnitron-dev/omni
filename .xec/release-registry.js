import semver from 'semver';
import { controllerEnvironment } from './controller-cli.js';
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { registry as projectRegistry, registryLogin, withRegistrySession } from './release/registry-reader.js';
import { distributionTag, registryAddress, releaseCommand, ReleaseCommandError, releaseTag } from '@xec-sh/ops/release';

const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export { projectRegistry };

// Use the installed CLI for local selection only. The tools checkout may
// have no dist, and neither the project nor a workspace shim chooses code.
async function installedReaderClient(root, run, signal) {
  const home = process.env.OMNITRON_HOME ?? join(homedir(), '.omnitron');
  const socket = join(home, 'daemon.sock');
  if (!isAbsolute(home) || (process.env.OMNITRON_SOCKET !== undefined && process.env.OMNITRON_SOCKET !== socket))
    throw Error('Unexpected controller endpoint');
  const { ok, data } = JSON.parse(await run(root, 'omnitron', ['--json', 'backend', 'installation'],
    { timeoutMs: readerDeadlineMs, env: controllerEnvironment(), signal }));
  signal.throwIfAborted();
  const id = data?.selection?.current;
  if (ok !== true || data?.directory !== join(home, 'runtime') || data.activation !== null ||
      typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw Error('No stable controller selection');
  const dist = join(data.directory, 'releases', id, 'packages/0/dist');
  const directory = join(dist, 'daemon');
  const selector = join(directory, 'runtime-installation.js');
  const entry = join(directory, 'daemon-client.js');
  if (await realpath(directory) !== directory) throw Error('Invalid controller client path');
  for (const file of [directory, selector, entry]) {
    const stat = await lstat(file);
    if (!(file === directory ? stat.isDirectory() : stat.isFile()) || (stat.mode & 0o022) ||
        (process.getuid && stat.uid !== process.getuid())) throw Error('Invalid controller client');
  }
  signal.throwIfAborted();
  const { selectedControlClient } = await import(pathToFileURL(selector).href);
  signal.throwIfAborted();
  const selected = await selectedControlClient(home, 'control');
  if (selected?.runtimeHash !== id || selected.cliEntry !== join(dist, 'cli/omnitron.js'))
    throw Error('Controller selection changed');
  signal.throwIfAborted();
  const { createDaemonClient } = await import(pathToFileURL(entry).href);
  return () => createDaemonClient(socket, readerDeadlineMs, 30_000);
}

// One budget includes selection, connection and the read. Never retry via
// the CLI: its short reachability probe can switch to local file access.
const readerDeadlineMs = 240_000;
async function readBundleAccount(root, run, signal) {
  const timeout = AbortSignal.timeout(readerDeadlineMs);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  stop.throwIfAborted();
  const cancelled = Promise.withResolvers();
  const abort = () => cancelled.reject(Error('Reader request cancelled'));
  const bounded = promise => Promise.race([promise, cancelled.promise]);
  stop.addEventListener('abort', abort, { once: true });
  try {
    const connect = await bounded(installedReaderClient(root, run, stop));
    stop.throwIfAborted();
    const client = connect();
    try {
      const service = await bounded(client.service('OmnitronSecrets'));
      stop.throwIfAborted();
      const result = await bounded(service.get({ key: 'OMNITRON_REGISTRY_READER' }));
      return result?.value;
    } finally {
      await bounded(client.disconnect());
    }
  } finally {
    stop.removeEventListener('abort', abort);
  }
}

// Explicit opt-in on a controller. CI uses its separate reader and can never
// obtain the operator's publishing identity. Do not retain CLI output on errors.
export async function controllerSession(root, target, role, run = releaseCommand, { bundleReader = false, signal } = {}) {
  if (target !== projectRegistry || !['reader', 'publisher'].includes(role) || process.env.GITHUB_ACTIONS === 'true')
    throw Error('Controller accounts require the managed private registry outside Actions');
  if (bundleReader && role !== 'reader') throw Error('Registry bundles require the reader role');
  const name = 'OMNITRON_REGISTRY_' + role.toUpperCase();
  const password = await (bundleReader ? readBundleAccount(root, run, signal) :
    run(root, 'omnitron', ['secret', 'get', name], { timeoutMs: 120000, env: controllerEnvironment() }))
    .catch(() => { throw Error('Controller could not supply the registry ' + role); });
  signal?.throwIfAborted();
  if (typeof password !== 'string' || !password.trim() || /[\r\n]/.test(password)) throw Error('Missing controller registry account');
  const token = await registryLogin(role, password);
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(20000);
  const identity = await fetch(target + '-/whoami', {
    headers: { authorization: 'Bearer ' + token }, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!identity.ok || (await identity.json()).username !== role) throw Error('Private registry account does not match the requested role');
  return token;
}

/** Only the particular registry subprocess receives an isolated configuration.
 * Git, package scripts, producer builds and gh must never inherit that file. */
export function authenticatedRegistryCommand(token, run = releaseCommand) {
  if (!token) return run;
  return async (cwd, executable, args, options) => {
    const install = executable === 'pnpm' && args[0] === 'install' && args.includes('--ignore-scripts');
    if (!install && executable !== 'npm') return run(cwd, executable, args, options);
    if (!install && (!['view', 'publish', 'pack', 'whoami'].includes(args[0]) ||
        !args.includes('--registry') || args[args.indexOf('--registry') + 1] !== projectRegistry ||
        args.filter(arg => /^--registry(?:=|$)/.test(arg)).length !== 1))
      throw Error('Refusing to send registry credentials outside the private registry');
    const dir = await mkdtemp(join(tmpdir(), 'omni-release-'));
    try {
      return await withRegistrySession(dir, token, file => run(cwd, executable, args, {
        ...options, env: { ...options?.env, npm_config_userconfig: file, NPM_CONFIG_USERCONFIG: file },
      }));
    } finally { await rm(dir, { recursive: true, force: true }); }
  };
}

/** Project publication is private. Loopback is reserved for isolated acceptance. */
export function releaseRegistry(value = projectRegistry) {
  const registry = registryAddress(value);
  if (registry !== projectRegistry && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(registry).hostname))
    throw Error('Omnitron releases require ' + projectRegistry);
  return registry;
}

// The pinned shared release driver defaults to public access. Bind both the
// scope and registry for every read and write before it reaches npm.
export function projectReleaseCommand(registry, run = releaseCommand) {
  const target = releaseRegistry(registry);
  return (cwd, executable, args, options) => {
    if (executable !== 'npm') return run(cwd, executable, args, options);
    const position = args.indexOf('--registry');
    const scopes = args.filter(arg => arg.includes(':registry='));
    if (position < 0 || args[position + 1] !== target ||
        args.filter(arg => /^--registry(?:=|$)/.test(arg)).length !== 1 ||
        scopes.length !== 1 || scopes[0] !== '--@omnitron-dev:registry=' + target)
      throw Error('Unbound Omnitron registry operation');
    if (args[0] !== 'publish') return run(cwd, executable, args, options);
    const access = args.indexOf('--access');
    if (access < 0 || !['public', 'restricted'].includes(args[access + 1]) ||
        args.filter(arg => /^--access(?:=|$)/.test(arg)).length !== 1)
      throw Error('Invalid npm access policy');
    return run(cwd, executable, args.with(access + 1, 'restricted'), options);
  };
}

/** Admission for a new release, before changing versions or building anything.
 * Prepared-release resumption uses its existing archive identity checks instead.
 * Availability is an observation, not a reservation; publication rechecks npm. */
export async function assertReleaseVersionAvailable(root, packages, version, options = {}) {
  releaseTag(version);
  const registry = releaseRegistry(options.registry), channel = distributionTag(version);
  if (!Array.isArray(packages) || !packages.length) throw Error('Release registry preflight requires a nonempty package inventory');
  const names = new Set();
  for (const pkg of packages) {
    if (!pkg || typeof pkg.name !== 'string' || !packageName.test(pkg.name) || names.has(pkg.name))
      throw Error('Invalid or duplicate release package identity');
    releaseTag(pkg.version);
    names.add(pkg.name);
  }
  const run = options.run ?? releaseCommand;
  const inspect = async pkg => {
    const args = ['view', pkg.name, 'name', 'versions', 'dist-tags', '--json', '--prefer-online', '--registry', registry];
    if (pkg.name.startsWith('@')) args.push(`--${pkg.name.split('/')[0]}:registry=${registry}`);
    let text;
    try { text = await run(root, 'npm', args, { env: options.env }); }
    catch (error) {
      if (error instanceof ReleaseCommandError) {
        try { if (JSON.parse(error.stdout)?.error?.code === 'E404') return; }
        catch { /* A malformed error never proves that the version is available. */ }
      }
      throw Error(`Cannot verify registry availability of ${pkg.name}@${version}; no release preparation admitted`, { cause: error });
    }
    let metadata;
    try { metadata = JSON.parse(text); }
    catch (error) { throw Error(`Invalid npm metadata for ${pkg.name}`, { cause: error }); }
    const versions = metadata?.versions, tags = metadata?.['dist-tags'];
    if (!object(metadata) || metadata.name !== pkg.name || !Array.isArray(versions) || !versions.length ||
        versions.some(value => typeof value !== 'string' || semver.valid(value) !== value) ||
        new Set(versions).size !== versions.length || !object(tags) ||
        Object.values(tags).some(value => typeof value !== 'string' || semver.valid(value) !== value || !versions.includes(value)))
      throw Error(`Invalid npm metadata for ${pkg.name}`);
    if (versions.includes(version))
      throw Error(`Cannot prepare ${pkg.name}@${version}: this version already exists in ${registry}. Select an unused version; npm versions cannot be overwritten`);
    const current = tags[channel];
    if (current !== undefined && semver.gt(current, version))
      throw Error(`Cannot prepare ${pkg.name}@${version}: ${channel} is already ${current}; refusing a registry channel downgrade`);
  };
  let next = 0, failure;
  await Promise.all(Array.from({ length: Math.min(4, packages.length) }, async () => {
    while (!failure && next < packages.length) {
      const pkg = packages[next++];
      try { await inspect(pkg); }
      catch (error) { failure ??= error; }
    }
  }));
  if (failure) throw failure;
}
