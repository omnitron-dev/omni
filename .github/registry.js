// Node performs the one dependency installation required before Xec is available.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { transferEnvironment } from '../.xec/release/registry-transfer.js';
import { login, registry, withRegistrySession } from '../.xec/release/registry-reader.js';

export function managerPin(spec, lock, platform = process.platform, arch = process.arch) {
  const match = /^pnpm@(\d+\.\d+\.\d+)$/.exec(spec);
  if (!match) throw Error('Expected an exact pnpm version');
  const version = match[1];
  const base = 'exe.' + platform + '-' + arch;
  const name = '@pnpm/' + base;
  const metadata = lock.replaceAll('\r\n', '\n').split('\n---\n')[0];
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

async function checkedDownload(pin, token) {
  const response = await fetch(pin.url, {
    headers: { authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(120000),
  });
  if (!response.ok) throw Error('Registry archive download failed: ' + response.status);
  const bytes = Buffer.from(await response.arrayBuffer());
  checkArchive(bytes, pin);
  return bytes;
}

export async function provisionManager(dir, pin, token) {
  const bytes = await checkedDownload(pin, token);
  const bin = join(dir, 'bin');
  await mkdir(bin, { mode: 0o700 });
  const archive = join(dir, 'pnpm.tgz');
  await writeFile(archive, bytes, { flag: 'wx', mode: 0o600 });
  execFileSync('tar', ['-xzf', archive, '-C', bin, '--strip-components=1', 'package/pnpm'], { timeout: 30000 });
  await rm(archive);
  const pnpm = join(bin, 'pnpm');
  if (execFileSync(pnpm, ['--config.pmOnFail=ignore', '--version'], { cwd: dir, encoding: 'utf8', timeout: 30000 }).trim() !== pin.version)
    throw Error('Unexpected pnpm executable version');
  return pnpm;
}

// Keep the ephemeral registry session away from all dependency lifecycle scripts.
export async function installFrozen(dir, pnpm, token, env, execute = execFileSync) {
  await withRegistrySession(dir, token, file => {
    execute(pnpm, ['install', '--frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile', '--registry', registry],
      { env: { ...env, NPM_CONFIG_USERCONFIG: file }, stdio: 'inherit', timeout: 900000 });
  });
  execute(pnpm, ['--recursive', '--include-workspace-root', 'rebuild', '--pending'],
    { env, stdio: 'inherit', timeout: 600000 });
}

async function main() {
  const { RUNNER_TEMP, GITHUB_PATH, GITHUB_ENV } = process.env;
  const spec = JSON.parse(await readFile('package.json', 'utf8')).packageManager;
  const lock = await readFile('pnpm-lock.yaml', 'utf8');
  const pin = managerPin(spec, lock);
  const token = await login();
  if (process.argv[2] === '--tree-verifier') {
    if (process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
        process.env.GITHUB_WORKFLOW !== 'Qualify an isolated system service transition')
      throw Error('The receiver archive belongs to the isolated system transition workflow');
    const release = JSON.parse(await readFile(new URL('../.xec/host-update/linux-fs.json', import.meta.url), 'utf8'));
    if (!/^\d+\.\d+\.\d+$/.test(release.version)) throw Error('Expected an exact Xec release');
    const url = registry + '@xec-sh/linux-fs/-/linux-fs-' + release.version + '.tgz';
    const bytes = await checkedDownload({ url, integrity: release.integrity }, token);
    if (bytes.length !== release.bytes) throw Error('Unexpected Xec archive size');
    const file = join(RUNNER_TEMP, 'linux-fs.tgz');
    await writeFile(file, bytes, { mode: 0o600, flag: 'wx' });
    await appendFile(GITHUB_ENV, 'XEC_LINUX_FS_ARCHIVE=' + file + '\n');
  }
  const dir = await mkdtemp(join(RUNNER_TEMP, 'omni-pnpm-'));
  const pnpm = await provisionManager(dir, pin, token);
  const settings = {
    PNPM_CONFIG_STORE_DIR: join(RUNNER_TEMP, 'omni-store'),
    NPM_CONFIG_REGISTRY: registry,
    ...transferEnvironment(lock),
  };
  await installFrozen(dir, pnpm, token, { ...process.env, ...settings, PATH: dirname(pnpm) + ':' + process.env.PATH });
  await appendFile(GITHUB_PATH, dirname(pnpm) + '\n');
  for (const [key, value] of Object.entries(settings)) await appendFile(GITHUB_ENV, key + '=' + value + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
