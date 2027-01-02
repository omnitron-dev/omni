import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdtemp, readFile, realpath, rename, rm, statfs } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { getExecutionSignal } from '@xec-sh/core';
import { releaseCommand } from '@xec-sh/ops/release';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { sdkReproduction } from '../../apps/omnitron/data/operations/sdk-reproduction.js';
import { saveEvidence } from '../evidence.js';
import { stackProfile } from './stack.js';
import { deliver } from './deliver.js';

const parts = ['artifacts', 'gate-logs', 'logs', 'manifest.json', 'scripts', 'statics'];
const simple = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/.test(value) && !value.includes('..');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const absolute = value => typeof value === 'string' && isAbsolute(value) && resolve(value) === value && value !== '/';
const inside = (parent, file) => absolute(parent) && absolute(file) && file.startsWith(parent + '/');
const read = async file => JSON.parse(await readFile(file, 'utf8'));
const exists = file => lstat(file).then(() => true, error => { if (error.code !== 'ENOENT') throw error; return false; });

async function hash(file) {
  if (!(await lstat(file)).isFile()) throw Error('Expected regular file ' + basename(file));
  const h = createHash('sha256');
  for await (const bytes of createReadStream(file)) h.update(bytes);
  return h.digest('hex');
}

export function producerReceipt(run, input) {
  if (!simple(input.runId) || !simple(input.pipelineId) || !simple(input.step) || !simple(input.role) ||
      !digest(input.revision) || !sha(input.commit) || !sha(input.sdk) || !Array.isArray(run?.steps) || run.id !== input.runId ||
      run.pipelineId !== input.pipelineId || run.review?.definitionRevision !== input.revision || run.status !== 'success')
    throw Error('Expected the successful reviewed issuer Pipeline');
  if (run.steps.some(step => step.remoteOutcome === 'unconfirmed'))
    throw Error('Issuer Pipeline contains unconfirmed remote work');
  const steps = run.steps.filter(step => step.name === input.step);
  if (steps.length !== 1 || steps[0].status !== 'success') throw Error('Issuer step did not succeed');
  const matches = String(steps[0].output).split('\n').flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  }).filter(item => item?.phase === 'qualified' && item.role === input.role);
  const proof = matches[0];
  if (matches.length !== 1 || !simple(proof.releaseId) || !digest(proof.manifest) || !digest(proof.declarations) ||
      ![proof.apps, proof.gates, proof.statics].every(n => Number.isSafeInteger(n) && n >= 0) || !proof.apps || !proof.gates)
    throw Error('Expected one complete issuer qualification');
  return proof;
}

export function verifyMembers(members, types, id, declaration) {
  if (!simple(id) || !/^\.remote-sources\/[0-9a-f]{64}\.json$/.test(declaration) ||
      members.length !== types.length || !members.includes(id + '/manifest.json') || !members.includes(declaration))
    throw Error('Incomplete issuer archive');
  const seen = new Set();
  for (const [i, entry] of members.entries()) {
    const member = entry.replace(/\/$/, '');
    if (!['-', 'd'].includes(types[i]) || seen.has(member) || /[\\\r\n]/.test(member) ||
        member.split('/').some(part => !part || part === '.' || part === '..') ||
        (member !== declaration && (!member.startsWith(id + '/') || !parts.includes(member.split('/')[1]))))
      throw Error('Unapproved issuer archive entry');
    seen.add(member);
  }
}

// A dedicated Lima issuer is an artifact source only. All application changes
// still go through Files, the registered project and its release admission.
async function checkedGuest(input, execute) {
  const { issuer, store, sourceRoot } = input;
  const { cli, home, instance, mount, uuid, releases, exchange, volumeId, backing } = issuer;
  if (![cli, home, mount, exchange, backing].every(absolute) || ![instance, uuid, volumeId].every(simple) ||
      !inside(mount, releases) || !inside(exchange, store) || !inside(exchange, sourceRoot) ||
      !/^[a-zA-Z0-9_./-]+$/.test(releases) || !/^[a-zA-Z0-9_./-]+$/.test(exchange))
    throw Error('Invalid Lima issuer paths or volume identity');
  for (const file of [exchange, store, sourceRoot, backing]) if (await realpath(file) !== file)
    throw Error('Physical issuer directories required');
  const info = await execute('/usr/sbin/diskutil', ['info', '-plist', exchange]);
  if (info.match(/<key>VolumeUUID<\/key>\s*<string>([^<]+)<\/string>/)?.[1] !== volumeId ||
      (await lstat(exchange)).dev !== (await lstat(store)).dev) throw Error('Inactive release volume');
  const guest = args => execute(cli, ['shell', '--workdir', '/tmp', instance, '--', 'sudo', '-n', ...args], {
    envMode: 'replace', env: { HOME: process.env.HOME, LIMA_HOME: home, LIMA_CACHE_HOME: join(dirname(home), 'cache'),
      TMPDIR: join(dirname(home), 'tmp'), PATH: dirname(cli) + ':/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' },
  });
  const device = await guest(['findmnt', '-n', '-M', mount, '-o', 'SOURCE']);
  if (!/^\/dev\/[a-zA-Z0-9_-]+$/.test(device) || await guest(['blkid', '-s', 'UUID', '-o', 'value', device]) !== uuid)
    throw Error('Unexpected guest issuer volume');
  const marker = join(exchange, 'STORE.json');
  if (await hash(marker) !== issuer.markerSha256 || (await guest(['sha256sum', marker])).split(' ')[0] !== issuer.markerSha256)
    throw Error('Shared release store identity changed');
  return guest;
}

// The exchange and the guest staging filesystem have different reserves.
// Check the retained checkout and rule out even partial publisher output
// before allocating the one successor of a failed source-space admission.
export async function checkRetrySpace(config, input, predecessor, profile, tree, run = releaseCommand) {
  const { mount, releases } = input.issuer;
  const attempt = 'return-' + input.commit.slice(0, 12) + '-' + predecessor.runId.replaceAll('-', '');
  if (config.issuer.kind !== 'lima' || input.role !== 'return' || input.step !== 'build-return' ||
      input.runId !== predecessor.runId || releases !== join(mount, attempt, 'releases') ||
      !simple(attempt) || !sha(tree) || !Number.isSafeInteger(predecessor.required) || predecessor.required <= 0)
    throw Error('Invalid return capacity request');
  const guest = await checkedGuest(input, (command, args, options) => run(profile.repository, command, args,
    { timeoutMs: 30000, signal: getExecutionSignal(), ...options }));
  if (await guest(['realpath', '-e', mount]) !== mount ||
      await guest(['find', mount, '-mindepth', '1', '-maxdepth', '1', '-name', attempt, '-print']) ||
      await guest(['systemctl', 'list-units', '--plain', '--no-legend', '--state=activating,running,deactivating',
        '*-candidate-*.service', '*-return-*.service', '*-publisher-*.service']))
    throw Error('Issuer busy or previous return attempt directory present');
  const checkout = join(mount, 'sources', 'release-' + input.commit.slice(0, 12), 'project');
  if (await guest(['realpath', '-e', checkout]) !== checkout ||
      await guest(['findmnt', '-n', '-T', checkout, '-o', 'TARGET']) !== mount ||
      await guest(['/usr/bin/git', '--no-optional-locks', '--no-replace-objects', '-c', 'safe.directory=' + checkout,
        '-C', checkout, 'rev-parse', 'HEAD', 'HEAD^{tree}']) !== input.commit + '\n' + tree)
    throw Error('Previously verified return checkout changed');
  const result = await guest(['df', '-B1', '--output=avail', mount]);
  const bytes = result.split('\n').at(-1)?.trim();
  if (!/^\d+$/.test(bytes) || !Number.isSafeInteger(Number(bytes)) || Number(bytes) < predecessor.required)
    throw Error('Insufficient space on the return producer volume');
}

async function exportLima(input, proof, directory, execute) {
  const { issuer: { releases, backing }, store } = input;
  const guest = await checkedGuest(input, execute);
  const id = proof.releaseId, declaration = '.remote-sources/' + proof.declarations + '.json';
  const names = [...parts.map(part => id + '/' + part), declaration];
  const paths = names.map(name => join(releases, name));
  const actual = await guest(['realpath', '-e', ...paths]);
  if (actual !== paths.join('\n') || await guest(['find', ...paths, '-xdev', '!', '-type', 'f', '!', '-type', 'd', '-print', '-quit']))
    throw Error('Issuer contains indirect or nonregular files');
  const expected = (await guest(['du', '-sb', '--', ...paths])).split('\n')
    .reduce((total, row) => total + Number(row.split(/\s/)[0]), 0);
  if (!Number.isSafeInteger(expected) || expected < 1) throw Error('Unmeasured issuer archive');
  for (const location of [backing, store]) {
    const space = await statfs(location, { bigint: true });
    if (space.bavail * space.bsize < 2n * BigInt(expected) + 4n * 1024n ** 3n)
      throw Error('Insufficient free space on the release volume or its backing disk');
  }
  // The mount root can belong to root after reattachment. Keep the transport
  // under the verified writable store, separate from the release being admitted.
  const transfer = await mkdtemp(join(store, '.issuer-'));
  try {
    const file = join(transfer, 'release.tar');
    await guest(['tar', '-cf', file, '-C', releases, ...names]);
    if (await hash(file) !== (await guest(['sha256sum', file])).split(' ')[0]) throw Error('Issuer transport changed the archive');
    const members = (await execute('/usr/bin/tar', ['-tf', file])).split('\n');
    const types = (await execute('/usr/bin/tar', ['-tvf', file])).split('\n').map(line => line[0]);
    verifyMembers(members, types, id, declaration);
    await execute('/usr/bin/tar', ['--no-same-owner', '-xf', file, '-C', directory]);
  } finally { await rm(transfer, { recursive: true, force: true }); }
}

export async function inspectStore(root, input, proof) {
  const dir = join(root, proof.releaseId);
  const descriptor = join(dir, 'manifest.json');
  const declaration = join(root, '.remote-sources', proof.declarations + '.json');
  if (await realpath(descriptor) !== descriptor || await realpath(declaration) !== declaration ||
      await hash(descriptor) !== proof.manifest || await hash(declaration) !== proof.declarations)
    throw Error('Issuer manifest or declarations differ from the Pipeline');
  const manifest = await read(descriptor), capture = await read(declaration);
  const prior = manifest.omni?.reproduced?.verifiedManifestSha256;
  if (prior !== undefined && (!digest(prior) || !input.sdkReceipt ||
      sdkReproduction(prior, manifest.omni, manifest.builtWith.target) !== input.sdkReceipt))
    throw Error('Issuer SDK reproduction was not admitted for these archives');
  if (manifest.id !== proof.releaseId || manifest.project.commit !== input.commit || manifest.omni.commit !== input.sdk ||
      manifest.artifacts.length !== proof.apps || manifest.statics.files !== proof.statics ||
      capture.release !== manifest.id || capture.commit !== input.commit || capture.manifestSha256 !== proof.manifest ||
      manifest.gates.length !== proof.gates || manifest.gates.some(g => g.status !== 'passed' || !/^[a-zA-Z0-9:_-]+$/.test(g.name)) ||
      new Set(manifest.gates.map(g => g.name)).size !== proof.gates) throw Error('Producer identity or acceptance differs');
  for (const file of ['logs/gates.log', ...manifest.gates.map(g => 'gate-logs/' + g.name.replaceAll(':', '_') + '.log')])
    if (await realpath(join(dir, file)) !== join(dir, file) || !(await lstat(join(dir, file))).isFile()) throw Error('Missing producer log');
}

export async function collect(profile, input, pipelines, run = releaseCommand) {
  stackProfile(profile);
  if (!simple(input.runId) || ![input.store, input.sourceRoot].every(absolute) || !['store', 'lima'].includes(input.issuer?.kind))
    throw Error('Select a reviewed build run, physical store and isolated issuer');
  const proof = producerReceipt(await pipelines.getRunStatus({ runId: input.runId }), input);
  const directory = join(input.store, 'qualified-' + proof.releaseId);
  const execute = (command, args, options) => run(profile.repository, command, args, {
    timeoutMs: 480000, signal: getExecutionSignal(), ...options,
  });
  if (await realpath(input.store) !== input.store || await realpath(input.sourceRoot) !== input.sourceRoot ||
      await execute('git', ['--no-replace-objects', '-C', input.sourceRoot, 'rev-parse', 'HEAD']) !== input.commit ||
      await execute('git', ['--no-replace-objects', '-C', input.sourceRoot, 'status', '--porcelain']) ||
      await execute('git', ['--no-replace-objects', 'rev-parse', input.commit + '^{commit}']) !== input.commit)
    throw Error('Issuer source differs from registered Git');
  return withKernelFileLock(directory + '.lock', async () => {
    const fresh = !await exists(directory);
    if (fresh && input.issuer.kind === 'store') throw Error('Expected the immutable qualified release store');
    const stage = fresh ? await mkdtemp(join(input.store, '.intake-')) : directory;
    try {
      if (fresh) await exportLima(input, proof, stage, execute);
      await inspectStore(stage, input, proof);
      const review = JSON.parse(await execute('omnitron', ['--json', 'release', 'show', proof.releaseId],
        { env: { OMNITRON_RELEASES_DIR: stage } }));
      if (!review.ok || review.data?.manifestSha256 !== proof.manifest || review.data?.id !== proof.releaseId)
        throw Error('Omnitron could not verify the exact collected release');
      if (fresh) await rename(stage, directory);
      return { role: input.role, release: proof.releaseId, commit: input.commit, sdk: input.sdk,
        manifestSha256: proof.manifest, declarationsSha256: proof.declarations, sourceRoot: input.sourceRoot,
        storeRoot: directory, buildRun: input.runId, gates: proof.gates, apps: proof.apps, statics: proof.statics };
    } finally { if (fresh && await exists(stage)) await rm(stage, { recursive: true, force: true }); }
  });
}

export async function collectCommand(profileFile, request, out, destination, expectedRelease) {
  const profile = stackProfile(await read(profileFile)), input = await read(request);
  const { createDaemonClient } = await import('../../apps/omnitron/dist/daemon/daemon-client.js');
  const client = createDaemonClient(undefined, 180000);
  try {
    const projects = await client.service('OmnitronProject');
    const registration = await projects.getProject({ name: profile.project });
    if (registration.name !== profile.project || await realpath(registration.path) !== await realpath(profile.repository))
      throw Error('Expected the registered project checkout');
    const receipt = await collect(profile, input, await client.service('OmnitronPipelines'));
    if (expectedRelease !== undefined && (expectedRelease !== receipt.release || receipt.role !== 'candidate'))
      throw Error('Only the requested candidate can be published');
    if (await exists(out)) {
      if (JSON.stringify(await read(out)) !== JSON.stringify(receipt)) throw Error('Output already contains a different receipt');
    } else await saveEvidence(out, receipt);
    const publication = destination === undefined ? undefined : await deliver(profile, receipt, destination,
      { projects, files: await client.service('OmnitronFiles') }, event => console.error(JSON.stringify(event)));
    if (expectedRelease !== undefined) return { receipt, publication };
    console.log(JSON.stringify({ ...receipt, publication }, null, 2));
  } finally { await client.disconnect(); }
}
