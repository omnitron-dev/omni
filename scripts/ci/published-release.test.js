import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { anonymousMetadata, packageIdentity, publicationMarker, publishedPlatform, verifyGithubBatch, verifyRegistryBatch } from '../../.xec/release/published.js';

const commit = 'a'.repeat(40), version = '1.2.3', moved = 'b'.repeat(40);
const artifacts = ['@omnitron-dev/omnitron', '@omnitron-dev/titan'].map((name, i) => ({
  name, version, file: '/never-publish/' + name, integrity: 'sha512-' + Buffer.alloc(64, i).toString('base64'),
}));
const batch = { commit, version, artifacts };
const marker = publicationMarker(batch);

function provider(change = {}) {
  const calls = [];
  const run = async (_, executable, args) => {
    calls.push([executable, args[0]]);
    if (args[0] === 'api') return change.tag ?? commit;
    if (args[0] === 'release') return JSON.stringify({
      tagName: 'v' + version, isDraft: false, isPrerelease: false, publishedAt: '2026-01-02T00:00:00Z',
      body: marker, ...change.github,
    });
    assert.equal(executable, 'npm');
    assert.equal(args[0], 'view');
    assert.ok(args.includes('--@omnitron-dev:registry=https://registry.omnitron.dev/'));
    const item = artifacts.find(a => a.name + '@' + version === args[1]);
    return JSON.stringify({ name: item.name, version, gitHead: commit, dist: { integrity: item.integrity },
      ...(item === artifacts[1] && change.npm) });
  };
  return { calls, run };
}

test('published marker binds every name and SHA-512 to one commit, independent of order and paths', async () => {
  const expected = packageIdentity(batch);
  assert.deepEqual(packageIdentity({ ...batch, artifacts: artifacts.toReversed() }), expected);
  assert.throws(() => publicationMarker({ ...batch, artifacts: [...artifacts, artifacts[0]] }), /Duplicate/);
  const remote = provider();
  const proof = await publishedPlatform('.', version, remote);
  assert.equal(proof.sha256, expected.sha256);
  assert.equal(proof.commit, commit);
  assert.equal(proof.packages, 2);
  assert.equal(remote.calls.filter(([cmd]) => cmd === 'npm').length, 2);
});

test('unsealed metadata uses an isolated home and never needs a controller account', async () => {
  const remote = provider();
  const homes = [];
  const run = async (cwd, executable, args, options) => {
    if (executable === 'npm') {
      assert.equal(options.envMode, 'replace');
      assert.equal(options.env.HOME, cwd);
      assert.equal(options.env.TMPDIR, cwd);
      assert.equal(options.env.npm_config_userconfig, join(cwd, 'user.ini'));
      assert.ok(!Object.keys(options.env).some(key => /token|password|auth/i.test(key)));
      homes.push(cwd);
    }
    return remote.run(cwd, executable, args);
  };
  await publishedPlatform('.', version, { managedRegistry: true, run });
  assert.equal(homes.length, artifacts.length);
  for (const home of homes) await assert.rejects(stat(home), { code: 'ENOENT' });
  const read = anonymousMetadata(run);
  await assert.rejects(read('.', 'npm', ['publish', 'not-an-archive', '--access', 'public',
    '--registry', 'https://registry.omnitron.dev/', '--@omnitron-dev:registry=https://registry.omnitron.dev/']), /metadata query/);
  assert.equal(homes.length, artifacts.length);
});

test('reject draft, moved tag, missing or duplicate marker, partial and divergent publications', async () => {
  for (const change of [{ tag: moved }, { github: { isDraft: true } }, { github: { publishedAt: null } },
    { github: { isPrerelease: true } }, { github: { body: '' } }, { github: { body: marker + '\n' + marker } },
    { npm: { gitHead: moved } }, { npm: { version: '2.0.0' } }, { npm: { dist: {} } },
    { npm: { dist: { integrity: artifacts[0].integrity } } }]) {
    await assert.rejects(publishedPlatform('.', version, provider(change)));
  }
});

test('an incomplete publication policy cannot authorize a release or host update', async () => {
  for (const require of [undefined, [], ['github'], ['registry'], ['gitlab'], ['github', 'github'], ['github', 'registry', 'github']]) {
    const remote = provider();
    await assert.rejects(publishedPlatform('.', version, { ...remote, publication: { require } }), /both registry and GitHub/);
    assert.deepEqual(remote.calls, []);
  }
});

test('registry callback verifies every accepted gitHead and integrity without GitHub or uploads', async () => {
  const accepted = packageIdentity(batch);
  for (const npm of [{ gitHead: moved }, { dist: { integrity: artifacts[0].integrity } }]) {
    await assert.rejects(verifyRegistryBatch('.', accepted, provider({ npm })), /Registry/);
  }
  const registry = provider();
  assert.equal(await verifyRegistryBatch('.', accepted, registry), undefined);
  assert.deepEqual(registry.calls, [['npm', 'view'], ['npm', 'view']]);
});

test('publisher independently decodes the accepted inventory and compares the complete release notes', async () => {
  const accepted = packageIdentity(batch);
  const notes = 'Release details\n\n' + marker + '\n';
  await assert.rejects(verifyGithubBatch('.', accepted, provider()), /Missing accepted/);
  const subset = publicationMarker({ ...batch, artifacts: artifacts.slice(0, 1) });
  // The remaining archive and the published inventory agree with each other.
  const stale = provider({ github: { body: subset } });
  assert.equal((await publishedPlatform('.', version, stale)).packages, 1);
  await assert.rejects(verifyGithubBatch('.', accepted, { ...stale, notes }), /GitHub inventory differs/);
  const alteredNames = { ...packageIdentity(batch), names: [artifacts[0].name, '@omnitron-dev/other'] };
  const body = '<!-- omnitron-release-v1 ' + Buffer.from(JSON.stringify(alteredNames)).toString('base64url') + ' -->';
  await assert.rejects(verifyGithubBatch('.', accepted, { ...provider({ github: { body } }), notes }), /GitHub inventory differs/);
  await assert.rejects(verifyGithubBatch('.', accepted, { ...provider(), notes }), /release notes differ/);
  const matching = provider({ github: { body: notes.replaceAll('\n', '\r\n') } });
  await verifyGithubBatch('.', accepted, { ...matching, notes });
  assert.deepEqual(matching.calls, [['gh', 'release'], ['gh', 'api']]);
});
