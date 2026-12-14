import { fs, path, tmpdir } from '@xec-sh/ops';
import * as release from '@xec-sh/ops/release';
import { login } from '../release/registry-reader.js';
import { checkPackageArchives } from '../release/packages.js';
import { assertReleaseProducerApi, prepareReleaseArchive } from '../release/build.js';

/** Never rebuild when acceptance names a retained archive batch or a qualified build. */
export async function checkPackages(root, values = {}) {
  // Consume the Actions password before any pack, verification or lifecycle subprocess.
  const reader = process.env.OMNITRON_REGISTRY_READ_PASSWORD !== undefined ? await login() : undefined;
  const sources = [values.archives, values.revision, values.qualification].filter(value => value !== undefined);
  if (sources.length > 1) throw Error('--qualification, --archives and --revision are mutually exclusive');
  if (sources.some(value => typeof value !== 'string' || !value.trim())) throw Error('Empty package verification source');
  const revision = values.archives ? undefined : await release.releaseCommand(root, 'git', ['rev-parse', 'HEAD']);
  if (!values.archives && (!/^[a-f0-9]{40}$/.test(revision) || values.revision && values.revision !== revision))
    throw Error('Package producer source revision differs from HEAD');
  let temporary;
  try {
    let artifacts;
    if (values.archives) {
      artifacts = await fs.readJson(path.resolve(values.archives));
    } else if (values.qualification) {
      const { verifyQualifiedBuild } = await import('../qualification.mjs');
      const build = await verifyQualifiedBuild(path.resolve(values.qualification), revision, process.version);
      artifacts = build.artifacts;
    } else {
      assertReleaseProducerApi();
      temporary = await fs.mkdtemp(path.join(tmpdir(), 'omnitron-package-check-'));
      artifacts = await release.packReleaseArtifacts(root, temporary, await release.discoverReleasePackages(root), {
        prepareArchive: context => prepareReleaseArchive(context, revision),
      });
    }
    if (!Array.isArray(artifacts) || artifacts.some(artifact => !artifact ||
      typeof artifact.name !== 'string' || typeof artifact.version !== 'string' ||
      typeof artifact.file !== 'string' || !path.isAbsolute(artifact.file) ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(artifact.integrity)))
      throw Error('Invalid release archive inventory');
    await checkPackageArchives(root, artifacts, { consumer: values.installConsumer, reader });
  } finally { if (temporary) await fs.remove(temporary); }
}

export function command(program) {
  program.command('check-packages').description('Verify package exports and consumers against one exact archive batch')
    .addOption(program.createOption('--archives <manifest>', 'JSON inventory from the retained producer; never repack').conflicts('revision'))
    .addOption(program.createOption('--qualification <directory>', 'Verify and consume the two-build output for HEAD').conflicts(['archives', 'revision']))
    .option('--revision <sha>', 'Exact source provenance for a fresh CI archive batch')
    .option('--install-consumer <directory>', 'Create and verify an independent npm runtime consumer')
    .allowExcessArguments(false)
    .action(values => checkPackages(process.cwd(), values));
}
