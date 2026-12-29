import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { distributionTag, releaseCommand, releaseTag } from '@xec-sh/ops/release';
import { projectRegistry, projectReleaseCommand, releaseRegistry } from '../release-registry.js';
import policy from '../release-policy.mjs';

const core = '@omnitron-dev/omnitron';
const revision = /^[0-9a-f]{40}$/;
const integrity = /^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/;
const scoped = /^@omnitron-dev\/[a-z0-9][a-z0-9._-]*$/;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function publicationSources(publication = policy.publication) {
  const sources = publication?.require;
  if (!Array.isArray(sources) || sources.length !== 2 || !sources.includes('registry') || !sources.includes('github'))
    throw Error('Invalid platform release sources: both registry and GitHub are required');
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
  if (!names.includes(core) || names.length > 512) throw Error('Invalid platform package set');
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
  if (markers.length !== 1 || release.body.split('<!-- omnitron-release-v1').length !== 2)
    throw Error('Missing or ambiguous GitHub package inventory for ' + tag);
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

// Availability checks and --published can run without a local archive batch.
// Restrict those unsealed requests to anonymous metadata in an empty npm home.
export function anonymousMetadata(run = releaseCommand) {
  return projectReleaseCommand(projectRegistry, async (_root, executable, args) => {
    if (executable !== 'npm' || args[0] !== 'view') throw Error('Expected a registry metadata query');
    const home = await mkdtemp(join(tmpdir(), 'omnitron-public-metadata-'));
    let queryError;
    try {
      return await run(home, executable, args, {
        envMode: 'replace', timeoutMs: 120_000,
        // npm enables the Node compile cache on startup. Each query gets a
        // fresh home, so those writes at exit can never benefit another query.
        env: { HOME: home, TMPDIR: home, PATH: process.env.PATH, NODE_DISABLE_COMPILE_CACHE: '1',
          npm_config_globalconfig: join(home, 'global.ini'), npm_config_userconfig: join(home, 'user.ini'),
          npm_config_ignore_scripts: 'true', npm_config_update_notifier: 'false', npm_config_logs_max: '0' },
      });
    } catch (error) {
      queryError = error;
      throw error;
    } finally {
      // Retry transient directory contention only, never the registry operation.
      try { await rm(home, { recursive: true, force: true, maxRetries: 3 }); }
      catch (error) {
        if (!queryError) throw error;
        throw new AggregateError([queryError, error], 'Registry query and metadata cleanup failed', { cause: queryError });
      }
    }
  });
}

// npm view also drives the Xec preflight. Check provenance of any already
// visible member before Xec uploads a missing sibling, not just after all PUTs.
export function bindPublishedSource(prepared, run) {
  const specs = new Set(prepared.artifacts.map(item => item.name + '@' + prepared.version));
  return async (root, executable, args, options) => {
    const result = await run(root, executable, args, options);
    if (executable === 'npm' && args[0] === 'view' && specs.has(args[1]) && JSON.parse(result)?.gitHead !== prepared.commit)
      throw Error('Registry source differs for ' + args[1]);
    return result;
  };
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
export async function verifyRegistryBatch(root, expected, { registry, run = releaseCommand }) {
  const { version, commit, names, sha256 } = expected;
  const target = releaseRegistry(registry);
  const actual = await registryIdentity(root, version, names, target, projectReleaseCommand(target, run));
  if (actual.commit !== commit || actual.sha256 !== sha256)
    throw Error('Registry inventory differs from the accepted archives');
}

// Xec verifies the complete release body. Independently resolve the published
// tag and decode the platform inventory used for subsequent host updates.
export async function verifyGithubBatch(root, expected, { repository = policy.repository, run = releaseCommand, notes }) {
  const { version, commit, names, sha256 } = expected;
  if (typeof notes !== 'string' || !notes.trim()) throw Error('Missing accepted GitHub release notes');
  const github = await githubIdentity(root, version, repository, run);
  if (github.commit !== commit || github.sha256 !== sha256 || github.names.length !== names.length ||
      github.names.some(name => !names.includes(name)))
    throw Error('GitHub inventory differs from the accepted archives');
  const normalize = text => text.replaceAll('\r\n', '\n');
  if (normalize(github.body) !== normalize(notes))
    throw Error('GitHub release notes differ from the accepted changelog for ' + releaseTag(version));
}

// Every configured witness is mandatory. A missing release is never a reason
// to substitute a branch tip or an older registry channel.
export async function publishedPlatform(root, version, { run = releaseCommand,
  publication = policy.publication, repository = policy.repository } = {}) {
  releaseTag(version);
  const sources = publicationSources(publication);
  const github = await githubIdentity(root, version, repository, run);
  const target = releaseRegistry(publication.registry);
  const registry = await registryIdentity(root, version, github.names, target,
    target === projectRegistry ? anonymousMetadata(run) : projectReleaseCommand(target, run));
  if (github.commit !== registry.commit || github.sha256 !== registry.sha256)
    throw Error('GitHub and registry publication identities differ');
  return { version, commit: github.commit, sources, packages: github.names.length, sha256: github.sha256 };
}
