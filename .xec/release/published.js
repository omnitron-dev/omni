import { createHash } from 'node:crypto';
import { distributionTag, releaseCommand, releaseTag } from '@xec-sh/ops/release';
import { authenticatedRegistryCommand, controllerSession, projectReleaseCommand, releaseRegistry } from '../release-registry.js';
import policy from '../release-policy.mjs';

const core = '@omnitron-dev/omnitron';
const revision = /^[0-9a-f]{40}$/;
const integrity = /^sha512-[A-Za-z0-9+/]{86}==$/;
const scoped = /^@omnitron-dev\/[a-z0-9][a-z0-9._-]*$/;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function publicationSources(publication = policy.publication) {
  const sources = publication.require;
  if (!Array.isArray(sources) || !sources.length || sources.some(source => !['registry', 'github'].includes(source)) ||
      new Set(sources).size !== sources.length) throw Error('Invalid platform release sources');
  return sources;
}

// Only immutable names and content identifiers cross the publication boundary.
// Signing paths, response bodies, operator credentials and local filenames stay out.
export function packageIdentity({ version, commit, artifacts }) {
  releaseTag(version);
  if (!revision.test(commit) || !Array.isArray(artifacts) || !artifacts.length) throw Error('Invalid release identity');
  const packages = artifacts.map(item => {
    if (item.version !== version || !scoped.test(item.name) || !integrity.test(item.integrity))
      throw Error('Invalid package in published inventory');
    return [item.name, item.integrity];
  }).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const names = packages.map(([name]) => name);
  if (new Set(names).size !== names.length) throw Error('Duplicate published package');
  return { version, commit, names, sha256: hash([version, commit, packages]) };
}

export function publicationMarker(prepared) {
  return '<!-- omnitron-release-v1 ' + Buffer.from(JSON.stringify(packageIdentity(prepared))).toString('base64url') + ' -->';
}

async function githubIdentity(root, version, repository, run) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw Error('Invalid release repository');
  const tag = releaseTag(version);
  const gh = args => run(root, 'gh', args);
  const release = JSON.parse(await gh(['release', 'view', tag, '--repo', repository, '--json',
    'tagName,isDraft,isPrerelease,publishedAt,body']));
  if (release?.tagName !== tag || release.isDraft !== false || release.isPrerelease !== (distributionTag(version) !== 'latest') ||
      !Number.isFinite(Date.parse(release.publishedAt)) || typeof release.body !== 'string')
    throw Error('Expected a published GitHub release for ' + tag);
  const markers = [...release.body.matchAll(/^<!-- omnitron-release-v1 ([A-Za-z0-9_-]+) -->\r?$/gm)];
  if (markers.length !== 1) throw Error('Missing or ambiguous GitHub package inventory for ' + tag);
  const index = JSON.parse(Buffer.from(markers[0][1], 'base64url').toString('utf8'));
  if (!index || index.version !== version || !revision.test(index.commit) || !/^[a-f0-9]{64}$/.test(index.sha256) ||
      !Array.isArray(index.names) || !index.names.includes(core) || index.names.length > 512 ||
      !index.names.every(name => typeof name === 'string' && scoped.test(name)) ||
      new Set(index.names).size !== index.names.length) throw Error('Invalid GitHub publication inventory');
  // target_commitish can be a branch. Resolve the real tag to a commit on this repository.
  const actual = await gh(['api', 'repos/' + repository + '/commits/' + encodeURIComponent('refs/tags/' + tag), '--jq', '.sha']);
  if (actual !== index.commit) throw Error('GitHub tag no longer selects the published commit');
  return { version, commit: actual, names: index.names, sha256: index.sha256, body: release.body };
}

async function registryIdentity(root, version, names, registry, run) {
  const artifacts = [];
  let cursor = 0, failure;
  await Promise.all(Array.from({ length: Math.min(names.length, 4) }, async () => {
    while (!failure && cursor < names.length) {
      const name = names[cursor++];
      try {
        const data = JSON.parse(await run(root, 'npm', ['view', name + '@' + version, '--json', '--prefer-online',
          '--registry', registry, '--@omnitron-dev:registry=' + registry]));
        if (data?.name !== name || data.version !== version || !revision.test(data.gitHead) || !integrity.test(data.dist?.integrity))
          throw Error('Registry did not confirm the requested archive for ' + name);
        artifacts.push({ name, version, commit: data.gitHead, integrity: data.dist.integrity });
      } catch (error) { failure ??= error; }
    }
  }));
  if (failure) throw failure;
  const commit = artifacts[0].commit;
  if (artifacts.some(artifact => artifact.commit !== commit)) throw Error('Registry packages came from different commits');
  return packageIdentity({ version, commit, artifacts });
}

// A publisher has stronger evidence than a downstream consumer. A GitHub
// release covering just a subset of the accepted archives can agree with the
// registry for that subset and still be an incomplete publication.
export async function confirmBatch(root, prepared, { registry, run = releaseCommand,
  repository = policy.repository, submitGithub, notes }) {
  const expected = packageIdentity(prepared);
  const { version, commit, names, sha256 } = expected;
  const target = releaseRegistry(registry);
  const actual = await registryIdentity(root, version, names, target, projectReleaseCommand(target, run));
  if (actual.commit !== commit || actual.sha256 !== sha256)
    throw Error('Registry inventory differs from the accepted archives');
  const sources = ['registry'];
  let url;
  if (submitGithub) {
    if (typeof notes !== 'string' || !notes.trim()) throw Error('Missing accepted GitHub release notes');
    url = await submitGithub(notes);
    const github = await githubIdentity(root, version, repository, run);
    if (github.commit !== commit || github.sha256 !== sha256 || github.names.length !== names.length ||
        github.names.some(name => !names.includes(name)))
      throw Error('GitHub inventory differs from the accepted archives');
    const normalize = text => text.replaceAll('\r\n', '\n').trimEnd();
    if (normalize(github.body) !== normalize(notes))
      throw Error('GitHub release notes differ from the accepted changelog for ' + releaseTag(version));
    sources.push('github');
  }
  return { version, commit, sources, packages: names.length, sha256, url };
}

// Every configured witness is mandatory. A missing release is never a reason
// to substitute a branch tip or an older registry channel.
export async function publishedPlatform(root, version, { managedRegistry, run = releaseCommand,
  publication = policy.publication, repository = policy.repository } = {}) {
  releaseTag(version);
  const sources = publicationSources(publication);
  const github = sources.includes('github') ? await githubIdentity(root, version, repository, run) : undefined;
  let registry;
  if (sources.includes('registry')) {
    const target = releaseRegistry(publication.registry);
    const token = managedRegistry ? await controllerSession(root, target, 'reader', run) : undefined;
    registry = await registryIdentity(root, version, github?.names ?? [core], target,
      projectReleaseCommand(target, authenticatedRegistryCommand(token, run)));
    if (github && (github.commit !== registry.commit || github.sha256 !== registry.sha256))
      throw Error('GitHub and registry publication identities differ');
  }
  const proof = github ?? registry;
  return { version, commit: proof.commit, sources, packages: proof.names.length, sha256: proof.sha256 };
}
