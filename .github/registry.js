// Node performs the one dependency installation required before Xec is available.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { transferEnvironment } from '../.xec/release/registry-transfer.js';
import { registry, requireRegistryRun } from '../.xec/release/registry-reader.js';

export function managerPin(spec, lock, platform = process.platform, arch = process.arch) {
  const match = /^pnpm@(\d+\.\d+\.\d+)$/.exec(spec);
  if (!match) throw Error('Expected an exact pnpm version');
  const version = match[1];
  const base = 'exe.' + platform + '-' + arch;
  const name = '@pnpm/' + base;
  const metadata = lock.replaceAll('\r\n', '\n').split('\n---\n')[0];
  const manager = metadata.split('    packageManagerDependencies:\n');
  const expected = '      pnpm:\n        specifier: ' + version + '\n        version: ' + version + '\n';
  if (manager.length !== 2 || !manager[1].startsWith(expected) || metadata.split('      pnpm:\n').length !== 2)
    throw Error('Missing or ambiguous package manager version');
  const parts = metadata.split("\n  '" + name + '@' + version + "':\n    resolution: {integrity: ");
  const integrity = parts[1]?.split('}')[0];
  if (parts.length !== 2 || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity))
    throw Error('Missing or ambiguous package manager integrity');
  return { version, integrity, url: registry + name + '/-/' + base + '-' + version + '.tgz' };
}

export function checkArchive(bytes, pin) {
  if ('sha512-' + createHash('sha512').update(bytes).digest('base64') !== pin.integrity)
    throw Error('Package manager integrity mismatch');
}

// Xec provisions the checkout manager. Only the separately pinned receiver
// archive and different historical managers need an additional registry GET.
export async function checkedDownload(pin, request = fetch, wait = delay) {
  if (!pin.url.startsWith(registry)) throw Error('Unexpected archive registry');
  const signal = AbortSignal.timeout(120000);
  for (let attempt = 0; ; attempt++) {
    const response = await request(pin.url, { credentials: 'omit', redirect: 'error', signal });
    if (response.ok) {
      const bytes = Buffer.from(await response.arrayBuffer());
      checkArchive(bytes, pin);
      return bytes;
    }
    await response.body?.cancel();
    if (attempt >= 3 || ![502, 503, 504].includes(response.status))
      throw Error('Registry archive download failed: ' + response.status);
    await wait(1000 * 2 ** attempt + Math.floor(Math.random() * 1000), undefined, { signal });
  }
}

export function sharedManager(pin, env, cwd) {
  if (!env.PNPM_CONFIG_HOME || !env.OMNI_PNPM_PIN || env.PNPM_CONFIG_REGISTRY !== registry)
    throw Error('Expected the verified Xec manager');
  if (env.OMNI_PNPM_PIN === pin.version + ':' + pin.integrity)
    return join(env.PNPM_CONFIG_HOME, 'bin', 'pnpm');
  if (resolve(cwd) === resolve(env.GITHUB_WORKSPACE) || env.OMNI_PNPM_PIN.startsWith(pin.version + ':'))
    throw Error('Package manager pin changed after preflight');
  // A separate source tree may require an earlier, independently locked pnpm.
  return undefined;
}

async function provisionManager(dir, pin) {
  const bytes = await checkedDownload(pin);
  const bin = join(dir, 'bin');
  await mkdir(bin, { mode: 0o700 });
  const archive = join(dir, 'pnpm.tgz');
  await writeFile(archive, bytes, { flag: 'wx', mode: 0o600 });
  execFileSync('tar', ['-xzf', archive, '-C', bin, '--strip-components=1', 'package/pnpm'], { timeout: 30000 });
  await rm(archive);
  return join(bin, 'pnpm');
}

// Use dedicated, credential-free config files for this job, including all
// subsequent clean builds and npm consumer checks. Never inherit ~/.npmrc.
export async function registrySettings(dir) {
  const user = join(dir, 'public.npmrc');
  const global = join(dir, 'global.npmrc');
  const settings = ['registry', '@xec-sh:registry', '@kysera:registry', '@omnitron-dev:registry'];
  await writeFile(user, settings.map(key => key + '=' + registry + '\n').join(''), { flag: 'wx', mode: 0o600 });
  await writeFile(global, '', { flag: 'wx', mode: 0o600 });
  return { NPM_CONFIG_USERCONFIG: user, NPM_CONFIG_GLOBALCONFIG: global, NPM_CONFIG_REGISTRY: registry };
}

// Download the complete pinned graph before executing approved build scripts.
export function installFrozen(pnpm, env, execute = execFileSync) {
  execute(pnpm, ['install', '--frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile', '--registry', registry],
    { env, stdio: 'inherit', timeout: 900000 });
  execute(pnpm, ['--recursive', '--include-workspace-root', 'rebuild', '--pending'],
    { env, stdio: 'inherit', timeout: 600000 });
}

async function main() {
  const verifier = process.argv[2] === '--tree-verifier';
  requireRegistryRun(process.env, { allowPullRequest: !verifier });
  const { RUNNER_TEMP, GITHUB_PATH, GITHUB_ENV } = process.env;
  const spec = JSON.parse(await readFile('package.json', 'utf8')).packageManager;
  const lock = await readFile('pnpm-lock.yaml', 'utf8');
  const pin = managerPin(spec, lock);
  if (process.argv[2] === '--preflight') {
    await appendFile(GITHUB_ENV, 'OMNI_PNPM_PIN=' + pin.version + ':' + pin.integrity + '\n');
    return;
  }
  const shared = sharedManager(pin, process.env, process.cwd());
  if (verifier) {
    if (process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
        process.env.GITHUB_WORKFLOW !== 'Qualify an isolated system service transition')
      throw Error('The receiver archive belongs to the isolated system transition workflow');
    const release = JSON.parse(await readFile(new URL('../.xec/host-update/linux-fs.json', import.meta.url), 'utf8'));
    if (!/^\d+\.\d+\.\d+$/.test(release.version)) throw Error('Expected an exact Xec release');
    const url = registry + '@xec-sh/linux-fs/-/linux-fs-' + release.version + '.tgz';
    const bytes = await checkedDownload({ url, integrity: release.integrity });
    if (bytes.length !== release.bytes) throw Error('Unexpected Xec archive size');
    const file = join(RUNNER_TEMP, 'linux-fs.tgz');
    await writeFile(file, bytes, { mode: 0o600, flag: 'wx' });
    await appendFile(GITHUB_ENV, 'XEC_LINUX_FS_ARCHIVE=' + file + '\n');
  }
  const dir = await mkdtemp(join(RUNNER_TEMP, 'omni-pnpm-'));
  const settings = {
    PNPM_CONFIG_STORE_DIR: join(RUNNER_TEMP, 'omni-store'),
    ...await registrySettings(dir),
    ...transferEnvironment(lock),
  };
  const env = { ...process.env, ...settings };
  const pnpm = shared ?? await provisionManager(dir, pin);
  if (execFileSync(pnpm, ['--config.pmOnFail=ignore', '--version'], { cwd: dir, env, encoding: 'utf8', timeout: 30000 }).trim() !== pin.version)
    throw Error('Unexpected pnpm executable version');
  installFrozen(pnpm, { ...env, PATH: dirname(pnpm) + ':' + process.env.PATH });
  await appendFile(GITHUB_PATH, dirname(pnpm) + '\n');
  for (const [key, value] of Object.entries(settings)) await appendFile(GITHUB_ENV, key + '=' + value + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
