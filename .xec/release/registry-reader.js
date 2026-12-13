// This file is also used by the bootstrap before package installation. Use Node built-ins only.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { writeFile, rm } from 'node:fs/promises';

export const registry = 'https://registry.omnitron.dev/';
const user = 'omni_ci';

export function requireTrustedRun(env) {
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_REF !== 'refs/heads/main' ||
      !['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME) ||
      env.GITHUB_REPOSITORY !== 'omnitron-dev/omni' || !env.RUNNER_TEMP || !env.GITHUB_ENV || !env.GITHUB_PATH)
    throw Error('The private registry reader is restricted to reviewed main builds');
}

export async function login() {
  requireTrustedRun(process.env);
  const password = process.env.OMNITRON_REGISTRY_READ_PASSWORD;
  delete process.env.OMNITRON_REGISTRY_READ_PASSWORD;
  if (!password) throw Error('Missing Actions registry reader');
  const token = await registryLogin(user, password);
  console.log('::add-mask::' + token);
  return token;
}

export async function registryLogin(account, password) {
  if (![user, 'reader', 'publisher'].includes(account)) throw Error('Unsupported registry account');
  const require = createRequire(join(dirname(process.execPath), '../lib/node_modules/npm/package.json'));
  const { token } = await require('npm-profile').loginCouch(account, password, {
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
