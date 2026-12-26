// This file is also used by the bootstrap before package installation. Use Node built-ins only.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { realpath, writeFile, rm } from 'node:fs/promises';

export const registry = 'https://registry.omnitron.dev/';

// Only the anonymous dependency checks accept PR merge refs. Preparation
// and native qualification still require the reviewed main branch.
export function requireRegistryRun(env, { allowPullRequest = false } = {}) {
  const main = env.GITHUB_REF === 'refs/heads/main' && ['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME);
  const pull = allowPullRequest && env.GITHUB_EVENT_NAME === 'pull_request' && env.GITHUB_BASE_REF === 'main' &&
    /^refs\/pull\/[1-9]\d*\/merge$/.test(env.GITHUB_REF);
  if (env.GITHUB_ACTIONS !== 'true' || !(main || pull) ||
      env.GITHUB_REPOSITORY !== 'omnitron-dev/omni' || !env.RUNNER_TEMP || !env.GITHUB_ENV || !env.GITHUB_PATH)
    throw Error('Unexpected Actions source for registry access');
  const secret = /^(?:OMNITRON_REGISTRY_(?:READER|PUBLISHER|.*(?:TOKEN|PASSWORD))|NODE_AUTH_TOKEN|NPM_TOKEN|NPM_AUTH_TOKEN|(?:NPM|PNPM)_CONFIG_(?:.*:)?(?:_?AUTH(?:_?TOKEN)?|_?PASSWORD|TOKEN))$/i;
  if (Object.keys(env).some(key => secret.test(key) && env[key]))
    throw Error('Actions must read the public registry without credentials');
}

// Homebrew installs npm outside Node's prefix. Follow the adjacent launcher
// and use only npm's bundled client for explicitly managed controller sessions.
export async function registryClient() {
  const cli = await realpath(join(dirname(process.execPath), 'npm'));
  const base = dirname(dirname(cli));
  if (cli !== join(base, 'bin', 'npm-cli.js')) throw Error('Expected the bundled npm launcher beside Node');
  const require = createRequire(cli);
  const profile = require.resolve('npm-profile');
  if (!profile.startsWith(join(base, 'node_modules', 'npm-profile') + '/'))
    throw Error('Expected the registry client bundled with npm');
  return require(profile);
}

export async function registryLogin(account, password) {
  if (process.env.GITHUB_ACTIONS === 'true') throw Error('Registry login is unavailable in Actions');
  if (!['reader', 'publisher'].includes(account)) throw Error('Unsupported registry account');
  const { token } = await (await registryClient()).loginCouch(account, password, {
    registry, cache: false, retry: { retries: 1 }, timeout: 30000,
  }).catch(() => { throw Error('Registry authentication failed'); });
  if (typeof token !== 'string' || !/^[A-Za-z0-9._-]{24,8192}$/.test(token))
    throw Error('Invalid registry session');
  return token;
}

export async function withRegistrySession(dir, token, install) {
  const file = join(dir, 'auth.ini');
  await writeFile(file, 'registry=' + registry + '\n//registry.omnitron.dev/:_authToken=' + token + '\n',
    { flag: 'wx', mode: 0o600 });
  try {
    return await install(file);
  } finally {
    await rm(file, { force: true });
  }
}
