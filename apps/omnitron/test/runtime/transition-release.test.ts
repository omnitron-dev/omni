import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { it } from 'vitest';
import { loadEcosystemConfig } from '../../src/config/loader.js';
import { ArtifactBuilder } from '../../src/project/artifact-builder.js';
import { assembleManifest } from '../../src/release/builder.js';
import { definitionInputs } from '../../src/release/definition-inputs.js';
import { extractFrozenArchive, verifyFrozenApplication } from '../../src/release/frozen-installation.js';
import { importReleaseArtifacts, producerGateRequirements } from '../../src/release/import-artifacts.js';
import { readInstalledReleaseReceipt } from '../../src/release/installed-origin.js';
import { loadRelease, treeEqualsCommit } from '../../src/release/load.js';
import { inspectLocalReleaseInstallation, LocalReleaseNotPreparedError } from '../../src/release/local-installation.js';
import { decideStackRelease } from '../../src/release/manifest.js';
import { releaseFileHashes } from '../../src/release/portable-archive.js';
import { RELEASE_RECEIPT, releaseTreeDigest } from '../../src/release/runtime-provenance.js';
import { targetRuntime } from '../../src/release/target-runtime.js';
import { buildTransitionPayload, transitionImport } from './transition-release-build.js';

const execute = promisify(execFile);
async function git(cwd: string, ...args: string[]) {
  const result = await execute('git', ['-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, env: { PATH: process.env['PATH'], LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  return result.stdout.trim();
}

it('prepares the imported transition worker from the sealed producer with no checkout dependency at launch', async () => {
  const temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'transition-import-'));
  try {
    const ownerPackage = await fs.realpath(fileURLToPath(new URL('../../', import.meta.url)));
    const { version } = JSON.parse(await fs.readFile(path.join(ownerPackage, 'package.json'), 'utf8'));
    const framework = await git(ownerPackage, 'rev-parse', 'HEAD');
    const { producer, consumer, checkout, entry, scratch } = await buildTransitionPayload({
      ArtifactBuilder, assembleManifest, loadRelease, importReleaseArtifacts, extractFrozenArchive, verifyFrozenApplication,
    }, {
      temp, instance: path.join(temp, 'instance'), version, framework, target: await targetRuntime(),
      async checkout(name, source, files) {
        const directory = path.join(temp, name);
        await fs.mkdir(directory, { mode: 0o700 });
        for (const file of files) await fs.copyFile(path.join(source, file), path.join(directory, file));
        await git(directory, 'init', '-q');
        await git(directory, 'add', '--', ...files);
        await git(directory, '-c', 'user.name=Transition fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', name);
        return { directory, commit: await git(directory, 'rev-parse', 'HEAD'),
          manifestBlob: await git(directory, 'rev-parse', 'HEAD:package.json') };
      },
    });
    assert.equal(consumer.files[0]?.sha256, producer.files[0]?.sha256);
    assert.equal(consumer.manifest.imports?.[0]?.manifestJson, await fs.readFile(path.join(producer.root, 'manifest.json'), 'utf8'));
    const inputs = await definitionInputs(checkout, [], [], true);
    assert.ok(inputs.includes('omnitron.config.js'));
    assert.deepEqual(await treeEqualsCommit(checkout, consumer.manifest.project.commit, inputs), { equal: true });
    const config = await loadEcosystemConfig(checkout);
    assert.equal(config.project, transitionImport);
    assert.deepEqual(producerGateRequirements(config, 'local').get('worker'), ['frozen-worker']);
    assert.equal(decideStackRelease(consumer.manifest, config.stacks?.['local']?.release, ['worker']).action, 'promote');
    assert.equal(config.apps.length, 1);
    assert.deepEqual(config.apps[0]?.releaseFrom, entry.releaseFrom);
    assert.equal(config.apps[0]?.cwd, undefined);

    const payload = await releaseFileHashes(scratch);
    for (const relative of Object.keys(payload)) {
      const bytes = await fs.readFile(path.join(scratch, relative));
      assert.ok(!bytes.includes(temp) && !bytes.includes(ownerPackage), 'Leaked source path in ' + relative);
    }
    assert.deepEqual(Object.keys(payload).sort(), ['.omnitron-closure.json', 'input.txt', 'package.json', 'worker.js']);
    const inspect = (prepare: boolean) => inspectLocalReleaseInstallation(consumer, 'local', config.apps,
      { prepare, ownerPid: process.pid, ownerPackage });
    await assert.rejects(inspect(false), LocalReleaseNotPreparedError);
    const [app] = await inspect(true);
    assert.ok(app?.releaseRoot);
    const root = app.releaseRoot;
    assert.equal(app.cwd, root);
    assert.equal(app.script, path.join(root, 'worker.js'));
    assert.equal(app.watch, false);
    assert.equal(app.releaseFrom, undefined);
    assert.deepEqual(await inspect(false), [app]);
    const receipt = await readInstalledReleaseReceipt(root);
    assert.equal(receipt.ownerPackage, ownerPackage);
    assert.equal(receipt.treeSha256, await releaseTreeDigest(root));
    assert.equal(receipt.origin.artifactSha256, producer.files[0]?.sha256);
    assert.equal(receipt.origin.releaseId, producer.id);
    assert.equal(receipt.origin.manifestSha256, producer.manifestSha256);
    assert.deepEqual(receipt.origin.runtimeOrigin, { projectCommit: producer.manifest.project.commit, producerApp: 'source-worker',
      consumer: { releaseId: consumer.id, manifestSha256: consumer.manifestSha256, app: 'worker' },
      entry: { relativeFile: 'worker.js', mode: 'script' } });
    const files = await releaseFileHashes(root);
    assert.ok(files[RELEASE_RECEIPT]);
    delete files[RELEASE_RECEIPT];
    assert.deepEqual(files, payload);
    await fs.writeFile(path.join(root, 'input.txt'), 'changed\n');
    await assert.rejects(inspect(false), /Frozen release files differ/);
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
}, 60_000);
