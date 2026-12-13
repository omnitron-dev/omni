import assert from 'node:assert/strict';
import test from 'node:test';
import { packageIdentity, publicationMarker, publishedPlatform } from '../../.xec/release/published.js';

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

test('reject draft, moved tag, missing or duplicate marker, partial and divergent publications', async () => {
  for (const change of [{ tag: moved }, { github: { isDraft: true } }, { github: { publishedAt: null } },
    { github: { isPrerelease: true } }, { github: { body: '' } }, { github: { body: marker + '\n' + marker } },
    { npm: { gitHead: moved } }, { npm: { version: '2.0.0' } }, { npm: { dist: {} } },
    { npm: { dist: { integrity: artifacts[0].integrity } } }]) {
    await assert.rejects(publishedPlatform('.', version, provider(change)));
  }
});

test('only the configured providers are read and unsupported policy fails closed', async () => {
  for (const source of ['github', 'registry']) {
    const remote = provider();
    await publishedPlatform('.', version, { ...remote, publication: { require: [source] } });
    assert.ok(remote.calls.every(([cmd]) => cmd === (source === 'github' ? 'gh' : 'npm')));
  }
  for (const require of [[], ['gitlab'], ['github', 'github']])
    await assert.rejects(publishedPlatform('.', version, { publication: { require } }), /Invalid platform/);
});
