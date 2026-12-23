import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { verifyRecoveryConsumerSources } from '../../src/project/recovery-consumer-source.js';
import type { ReleaseManifest } from '../../src/release/manifest.js';

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-workspaces-')));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

type Inputs = {
  files: Record<string, string | Buffer>;
  project: { directory: string; workspace?: string };
  omni: ReleaseManifest['omni'];
};

/** Create immutable snapshots with one Git object store accessible only from the consumer checkout. */
function checkout() {
  const repo = fs.mkdtempSync(path.join(temp, 'repo-'));
  const root = path.join(repo, 'consumer');
  fs.mkdirSync(root);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  let previous: string[] = [];
  return ({ files, project, omni }: Inputs, executable?: string) => {
    for (const file of previous) fs.unlinkSync(path.join(repo, file));
    previous = Object.keys(files);
    for (const [file, content] of Object.entries(files)) {
      const target = path.join(repo, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
    git('add', '-Af');
    if (executable) git('update-index', '--chmod=+x', executable);
    git('commit', '--allow-empty', '-qm', 'Snapshot');
    const commit = git('rev-parse', 'HEAD');
    const manifest: ReleaseManifest = {
      id: 'snapshot-' + commit, project: { ...project, repo: 'fixture', commit }, omni, artifacts: [], gates: [],
      builtAt: new Date(0).toISOString(), builtBy: 'fixture', builtWith: { omnitron: '1.0.0', packages: [] },
    };
    return { root, manifest };
  };
}

const name = '@omnitron-dev/omnitron';
const nested = { directory: 'ws/config', workspace: 'ws' };
function vendored(major: number, project: Inputs['project'] = nested): Inputs {
  const prefix = project.workspace ?? project.directory;
  const version = major + '.0.0', commit = String(major).repeat(40);
  const bytes = Buffer.from([0xff, 0x00, major]);
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  const file = 'vendor/sdk-' + major + '.tgz', locator = 'file:' + file;
  const binding = { [name]: 'file:../../' + file };
  const files = {
    [file]: bytes,
    'vendor/framework-manifest.json': JSON.stringify([{ name, version, filename: path.basename(file),
      sourceRevision: commit, sourceDirty: false, integrity, sha256: createHash('sha256').update(bytes).digest('hex') }]),
    'apps/main/package.json': JSON.stringify({ name: 'main', dependencies: binding }),
    'pnpm-workspace.yaml': JSON.stringify({ overrides: { [name]: locator } }),
    'pnpm-lock.yaml': JSON.stringify({ overrides: { [name]: locator },
      importers: { 'apps/main': { dependencies: { [name]: { specifier: binding[name], version: locator } } } },
      packages: { [name + '@' + locator]: { version, resolution: { integrity, tarball: locator } } },
      snapshots: { [name + '@' + locator]: {} } }),
  };
  return {
    project, omni: { repo: 'sdk', commit, reproduced: { tree: commit, packages: [{ name, version, integrity, file }] } },
    files: { 'consumer/index.js': 'export default 1', 'sibling/package.json': '{}',
      ...Object.fromEntries(Object.entries(files).map(([key, value]) => [path.posix.join(prefix, key), value])) },
  };
}

const pin = 'consumer/declarations/producer.json';
function registry(ref: string): Inputs {
  return { project: { directory: 'consumer' }, files: { [pin]: ref, 'consumer/index.js': 'export default 1' },
    omni: { repo: 'sdk', commit: '1'.repeat(40), registry: { packages: [{ name, version: '1.0.0',
      integrity: 'sha512-' + createHash('sha512').update('sdk').digest('base64') }] } } };
}

describe('post-write recovery source comparison across workspace boundaries', () => {
  const locations: Inputs['project'][] = [nested, { directory: 'ws' }, { directory: 'consumer', workspace: '' }];
  it.each(locations)(
    'resolves the SDK lock and archive objects at the committed workspace %j', async project => {
      const issue = checkout();
      const from = issue(vendored(1, project)), to = issue(vendored(2, project));
      // The consumer is checked out later. Neither producer's SDK is available on disk.
      issue(registry('{}'));
      if (project.directory !== 'consumer') fs.renameSync(path.join(from.root, '..', 'ws'), path.join(from.root, '..', 'obsolete'));
      await expect(verifyRecoveryConsumerSources(from, to)).resolves.toBeUndefined();
    });

  it.each(['sibling/package.json', 'consumer/index.js', 'ws/vendor/sdk-2.tgz', 'ws/apps/main/package.json'])(
    'refuses unaccounted changes to %s', async file => {
      const issue = checkout(), from = issue(vendored(1)), changed = vendored(2);
      changed.files[file] = file === 'sibling/package.json' ? '{ }' : '{}';
      await expect(verifyRecoveryConsumerSources(from, issue(changed))).rejects.toThrow();
    });

  it('refuses selecting another workspace even with the same SDK and tree', async () => {
    const from = checkout()(vendored(1));
    const manifest = { ...from.manifest, project: { ...from.manifest.project, workspace: '' } };
    await expect(verifyRecoveryConsumerSources(from, { ...from, manifest })).rejects.toThrow('workspace changed');
  });

  it('requires an explicit check for changed pins, including with an identical registry SDK', async () => {
    const issue = checkout(), from = issue(registry('{"release":"before"}')), to = issue(registry('{"release":"after"}'));
    await expect(verifyRecoveryConsumerSources(from, to)).rejects.toThrow();
    await expect(verifyRecoveryConsumerSources(from, to, () => false)).rejects.toThrow();
    const confirm = vi.fn(() => true);
    await expect(verifyRecoveryConsumerSources(from, to, confirm)).resolves.toBeUndefined();
    expect(confirm).toHaveBeenCalledExactlyOnceWith(pin, '{"release":"before"}', '{"release":"after"}');
    const other = registry('{"release":"after"}');
    other.files['consumer/index.js'] = 'export default 2';
    await expect(verifyRecoveryConsumerSources(from, issue(other), file => file === pin)).rejects.toThrow('consumer/index.js');
    const changedSdk = { ...to, manifest: { ...to.manifest, omni: { ...to.manifest.omni, commit: '2'.repeat(40) } } };
    await expect(verifyRecoveryConsumerSources(from, changedSdk, confirm)).rejects.toThrow('reproduced vendored SDK');
  });

  it('allows an independently verified pin alongside a fully validated vendored SDK change', async () => {
    const issue = checkout(), previous = vendored(1), next = vendored(2);
    previous.files[pin] = '{"release":"before"}';
    next.files[pin] = '{"release":"after"}';
    const from = issue(previous), to = issue(next);
    await expect(verifyRecoveryConsumerSources(from, to, file => file === pin)).resolves.toBeUndefined();
    await expect(verifyRecoveryConsumerSources(from, to, () => false)).rejects.toThrow(pin);
  });

  it.each(['new', 'removed', 'renamed', 'executable'])('never delegates a %s pin to the callback', async change => {
    const issue = checkout(), before = registry('first'), after = registry('second');
    if (change === 'new') delete before.files[pin];
    if (change === 'removed' || change === 'renamed') delete after.files[pin];
    if (change === 'renamed') after.files['consumer/other.json'] = 'second';
    const from = issue(before), to = issue(after, change === 'executable' ? pin : undefined);
    const confirm = vi.fn(() => true);
    await expect(verifyRecoveryConsumerSources(from, to, confirm)).rejects.toThrow('consumer source');
    expect(confirm).not.toHaveBeenCalled();
  });
});
