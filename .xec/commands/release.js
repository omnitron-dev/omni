import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCancel, password, text } from '@xec-sh/kit';
import { getExecutionSignal } from '@xec-sh/core';
import {
  acquireReleaseLock, assertCleanReleaseTree, assertReleaseHead, commitReleaseVersion,
  createGithubRelease, discoverReleasePackages, ensureReleaseTag, loadPreparedRelease,
  planRelease, prepareReleaseArtifacts, publishPreparedRelease,
  pushReleaseRefs, releaseCommand, ReleaseCommandError, verifyRemoteReleaseTag,
} from '@xec-sh/ops/release';
import semver from 'semver';
import policy, { assertBuildDependencies } from '../release-policy.mjs';
import { supersedeDraft } from '../supersede-draft.mjs';
import { qualifyRelease, verifyQualifiedRevision } from '../qualification.mjs';
import { assertReleaseVersionAvailable, authenticatedRegistryCommand, controllerSession, projectReleaseCommand, releaseRegistry } from '../release-registry.js';
import { login } from '../release/registry-reader.js';
import { confirmBatch, publicationSources, publishedPlatform } from '../release/published.js';
import { preparationDispatch, reconcileUploads, releaseProgress } from '../release/progress.js';
import { runStackProfile } from '../release/stack.js';
import { prepareVersionQualification } from '../version-qualification.js';
import { releaseBuildContext, finalizePreparationBuild, assertReleaseProducerApi, verifyPublicationPreparation } from '../release/build.js';
import { releasePreparation } from '../release/recipe.js';
import { projectReleaseNotes, releaseSection } from '../release/notes.js';
import { receivePreparation } from '../release/receive.js';
import { githubQualification } from '../github-qualification.mjs';
import { saveEvidence } from '../evidence.js';

const defaultRoot = fileURLToPath(new URL('../../', import.meta.url));
const repository = policy.repository;

/** Under the release lock, publish only the exact version commit to main.
 * The worker request survives a lost reply. An existing accepted batch is
 * never rebuilt just because the publisher lost its connection. */
async function prepareOnGitHub(root, version, commit, retained) {
  const ref = 'refs/heads/' + policy.branch;
  const context = { version, commit, signal: getExecutionSignal(), name: 'Source CI' };
  const provider = githubQualification({ root, policy, run: releaseCommand, progress: console.error });
  const { file, saved } = await preparationDispatch(root, version, commit);
  const head = () => releaseCommand(root, 'git', ['ls-remote', '--refs', 'origin', ref]);
  const expected = commit + '\t' + ref;
  if (await head() !== expected) {
    if (saved || retained) throw Error('The publication branch moved after preparation');
    await releaseCommand(root, 'git', ['-c', 'push.followTags=false', 'push', 'origin', commit + ':' + ref]);
  }
  if (await head() !== expected) throw Error('Remote did not confirm the exact release commit');
  const prepared = !retained && await provider.prepare(context, saved, request => saveEvidence(file, request));
  await provider.ci(context);
  if (await head() !== expected || await releaseCommand(root, 'git', ['rev-parse', 'HEAD']) !== commit)
    throw Error('The release source changed during CI');
  await assertCleanReleaseTree(root);
  if (prepared) await receivePreparation(root, { ...await planRelease(root, version), preparation: prepared }, String(prepared.id));
  await verifyPublicationPreparation(root, version);
  await ensureReleaseTag(root, version);
}

function publicationError(error) {
  if (!(error?.cause instanceof ReleaseCommandError)) return error;
  let detail;
  try { detail = JSON.parse(error.cause.stdout).error; } catch { return error; }
  if (typeof detail?.code !== 'string' || !/^E[A-Z0-9_]+$/.test(detail.code)) return error;
  return new Error(`${error.message}\nnpm ${detail.code}`, { cause: error });
}

async function runRelease(version, operation, values, root = defaultRoot) {
  const intake = [values.issuer, values.out, values.destination];
  if (intake.some(value => value !== undefined) && (!values.profile || operation !== 'ship'))
    throw Error('Issuer intake requires a stack profile and --ship');
  if (values.profile !== undefined) {
    if (!['plan', 'finish', 'published', 'ship'].includes(operation) || values.registry || values.managedRegistry ||
        values.previous || values.pushSource || values.fromQualified || process.env.OMNITRON_REGISTRY_READ_PASSWORD !== undefined)
      throw Error('Stack profiles accept only --dry-run, --ship, --finish or --published');
    if (operation === 'ship') {
      if (!version || !intake.every(Boolean)) throw Error('Supply a release ID, --issuer, --out and --destination for application shipping');
      const { collectCommand } = await import('../release/intake.js');
      const expected = await collectCommand(values.profile, ...intake, version);
      return runStackProfile(values.profile, version, 'finish', { expected });
    }
    return runStackProfile(values.profile, version, operation, values);
  }
  const registry = releaseRegistry(values.registry ?? policy.publication.registry);
  const sources = publicationSources();
  const ci = process.env.OMNITRON_REGISTRY_READ_PASSWORD !== undefined;
  if (ci && (operation !== 'prepare' || values.managedRegistry || registry !== releaseRegistry()))
    throw Error('Actions reader is only available to private preparation');
  // Consume the Actions password before the first subprocess.
  const reader = ci ? await login() : values.managedRegistry && ['plan', 'prepare', 'prepareSource', 'github', 'ship'].includes(operation)
    ? await controllerSession(root, registry, 'reader') : undefined;
  if (values.pushSource && !['prepare', 'qualify'].includes(operation)) throw Error('--push-source requires --prepare or --qualify');
  if (values.previous && !['prepare', 'qualify'].includes(operation)) throw Error('--previous requires --prepare or --qualify');
  if (values.fromQualified && (!['prepare', 'qualify'].includes(operation) || values.previous || values.pushSource))
    throw Error('--from-qualified requires --prepare or --qualify, without --previous or --push-source');
  if (values.fromQualified && !/^[a-f0-9]{40}$/.test(values.fromQualified))
    throw Error('--from-qualified requires the exact original qualified commit');
  if (values.pushSource && !values.previous) throw Error('--push-source requires --previous');
  if (operation === 'list') {
    const packages = await discoverReleasePackages(root);
    for (const pkg of packages) console.log(`${pkg.name}@${pkg.version}  ${pkg.path}`);
    console.log(`${packages.length} public packages`);
    return;
  }

  if (!version) {
    const cli = JSON.parse(await readFile(path.join(root, 'apps/omnitron/package.json'), 'utf8'));
    if (operation === 'plan') version = semver.inc(cli.version, 'patch');
    else if (process.stdin.isTTY) {
      const answer = await text({ message: 'Release version', placeholder: semver.inc(cli.version, 'patch') });
      if (isCancel(answer)) return;
      version = answer;
    }
  }
  if (!version || semver.valid(version) !== version) throw new Error('Supply an exact semantic version; see xec release --help');
  if (operation === 'published') {
    if (values.registry) throw Error('Publication reads use the configured release sources');
    console.log(JSON.stringify(await publishedPlatform(root, version, values), null, 2));
    return;
  }
  if (operation === 'supersede') {
    console.log(JSON.stringify(await supersedeDraft(root, version, values.supersede), null, 2));
    return;
  }
  // Refuse unsupported installed build dependencies before changing versions or
  // starting costly qualification. Sealed resume/publication does not rebuild.
  const versioning = ['prepare', 'prepareSource', 'ship'].includes(operation);
  if (operation === 'ship' && (values.registry || process.env.GITHUB_ACTIONS === 'true'))
    throw Error('Ship from the publisher with the reviewed registry policy');
  if (versioning || operation === 'plan' && reader) { await assertBuildDependencies(root); assertReleaseProducerApi(); }
  const plan = await planRelease(root, version);
  if (plan.blockers.length) throw new Error(plan.blockers.join('\n'));
  if (operation === 'status') {
    console.log(JSON.stringify(await releaseProgress(root, plan, registry), null, 2));
    return;
  }
  console.log(`${plan.tag} · ${plan.npmTag} · ${plan.packages.length} packages · ${plan.commit}`);
  const pending = plan.packages.some(pkg => pkg.version !== version);
  if (operation === 'plan') await releaseSection(root, plan.commit, version, pending);
  if (operation === 'plan' && reader) {
    if (await releaseCommand(root, 'git', ['branch', '--show-current']) !== policy.branch)
      throw new Error('Prepare from a clean ' + policy.branch + ' branch');
    await verifyRemoteReleaseTag(root, version);
    await assertReleaseVersionAvailable(root, plan.packages, version, { registry, run: authenticatedRegistryCommand(reader) });
    console.log(`${registry} confirmed availability for all ${plan.packages.length} packages`);
  }
  if (operation === 'plan') return;

  const unlock = await acquireReleaseLock(root);
  try {
    await assertCleanReleaseTree(root);
    const qualify = async () => {
      if (values.fromQualified) return prepareVersionQualification(root, version, {
        baseCommit: values.fromQualified, prepared: await loadPreparedRelease(root, version),
        verifyBase: base => verifyQualifiedRevision(root, base),
      });
      if (values.pushSource) {
        if (await releaseCommand(root, 'git', ['branch', '--show-current']) !== policy.branch) throw Error('Push the reviewed release branch: ' + policy.branch);
        const commit = await releaseCommand(root, 'git', ['rev-parse', 'HEAD']);
        await releaseCommand(root, 'git', ['-c', 'push.followTags=false', 'push', 'origin', commit + ':refs/heads/' + policy.branch]);
      }
      return qualifyRelease(root, version, { previous: values.previous });
    };
    if (operation === 'qualify') {
      console.log(JSON.stringify(await qualify(), null, 2));
      return;
    }
    if (versioning) {
      if (await releaseCommand(root, 'git', ['branch', '--show-current']) !== policy.branch) {
        throw new Error('Prepare from a clean ' + policy.branch + ' branch');
      }
      if (await releaseCommand(root, 'git', ['rev-parse', 'HEAD']) !== plan.commit)
        throw Error('Release source changed before preparation');
      await releaseSection(root, plan.commit, version, pending);
      // An occupied historical version must fail before a build, version commit
      // or local release tag. Existing sealed archives use the resume path.
      const existing = path.join(root, '.release-artifacts', version, plan.commit, 'release.json');
      const sealed = await readFile(existing, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
      if (operation === 'ship') await verifyRemoteReleaseTag(root, version);
      if (!sealed) await assertReleaseVersionAvailable(root, plan.packages, version,
        { registry, run: authenticatedRegistryCommand(reader) });
      await commitReleaseVersion(root, version);
      const commit = await releaseCommand(root, 'git', ['rev-parse', 'HEAD']);
      await releaseSection(root, commit, version);
      if (operation === 'ship') {
        await prepareOnGitHub(root, version, commit, !!sealed);
        operation = 'finish';
      }
      if (operation === 'prepareSource') {
        console.log(`Source ${commit} is ready for preparation of ${version}.`);
        return;
      }
      if (operation === 'prepare') {
        const buildContext = await releaseBuildContext(root, commit);
        const prepared = await prepareReleaseArtifacts(root, version, await releasePreparation(root, commit, buildContext, reader));
        await finalizePreparationBuild(root, version, buildContext);
        const notes = await projectReleaseNotes(root, prepared, repository);
        await writeFile(path.join(root, '.release-artifacts', version, prepared.commit, 'NOTES.md'), notes);
        await ensureReleaseTag(root, version);
        if (values.previous || values.fromQualified) await qualify();
        console.log(`Accepted ${prepared.artifacts.length} archives. Publish with xec release ${version} --finish.`);
        if (!values.previous && !values.fromQualified)
          console.log(`Runtime activation is separate: xec release ${version} --qualify --previous <commit>.`);
        return;
      }
    }

    if (operation === 'receive') {
      await releaseSection(root, plan.commit, version);
      const { prepared } = await receivePreparation(root, plan, values.receive);
      await ensureReleaseTag(root, version);
      console.log(`Accepted ${prepared.artifacts.length} archives from GitHub run ${values.receive}. Publish with xec release ${version} --finish.`);
      return;
    }
    const { prepared } = await verifyPublicationPreparation(root, version);
    if (!await assertReleaseHead(root, version)) throw new Error('Missing local release tag; finish --prepare first');
    const notes = await projectReleaseNotes(root, prepared, repository);
    if (operation === 'push') { await pushReleaseRefs(root, version); return; }

    const session = values.managedRegistry && ['finish', 'publish'].includes(operation)
      ? await controllerSession(root, registry, 'publisher') : reader;
    if (operation !== 'finish') await verifyRemoteReleaseTag(root, version, true);
    if (operation !== 'github') await publishPreparedRelease(root, version, {
      registry, progress: console.log,
      run: await reconcileUploads(root, prepared, registry,
        projectReleaseCommand(registry, authenticatedRegistryCommand(session))),
      beforeUpload: operation === 'finish' ? async () => {
        await pushReleaseRefs(root, version);
        await verifyRemoteReleaseTag(root, version, true);
      } : undefined,
      otp: async () => {
        if (!process.stdin.isTTY) throw new Error('An npm one-time password requires an interactive terminal');
        const answer = await password({ message: 'npm one-time password' });
        if (isCancel(answer)) throw new Error('Publication interrupted. Preserve the archives and repeat the same command');
        return answer;
      },
    }).catch(error => { throw publicationError(error); });
    const github = operation === 'github' || (operation === 'finish' && sources.includes('github'));
    const observer = values.managedRegistry && operation !== 'github' ? await controllerSession(root, registry, 'reader') : reader;
    const observe = authenticatedRegistryCommand(observer);
    const proof = await confirmBatch(root, prepared, { registry, run: observe, notes,
      submitGithub: github ? body => createGithubRelease(root, version, repository, body, observe) : undefined,
    });
    console.log(JSON.stringify(proof, null, 2));
  } finally { await unlock(); }
}


/** Native project command; Xec owns parsing, conflicts, generated help and errors. */
export function command(program, options = {}) {
  const release = program.command('release [version-or-id]')
    .description('Prepare and publish accepted Omnitron archives; qualify runtime activation separately')
    .allowExcessArguments(false);
  const operations = [
    ['--list', 'List public workspaces in dependency order', 'list'],
    ['--dry-run', 'Print the release plan without preparation or publication (default)', 'plan'],
    ['--ship', 'Build and publish with GitHub and the registry, or deliver and tag a reviewed stack build', 'ship'],
    ['--prepare', 'Commit versions, build and verify archives, then create a local tag', 'prepare'],
    ['--prepare-source', 'Commit package versions for preparation on an independent builder', 'prepareSource'],
    ['--receive <run-id>', 'Verify accepted archives from the GitHub npm preparation run and tag locally', 'receive'],
    ['--qualify', 'Qualify runtime activation: independent builds, CI and native transition/rollback', 'qualify'],
    ['--status', 'Read local preparation, workflow and registry receipts as JSON, even during a run', 'status'],
    ['--published', 'Verify the remote tag, published release and configured registry inventory', 'published'],
    ['--finish', 'Verify accepted archives and npm access, push the tag and publish', 'finish'],
    ['--push', 'Push the prepared commit and its single annotated tag atomically', 'push'],
    ['--publish', 'Publish sealed archives from the exact remotely tagged commit', 'publish'],
    ['--resume', 'Resume registry publication only. For a complete shipment repeat --ship', 'publish'],
    ['--github', 'Create the GitHub release after verifying every npm archive', 'github'],
    ['--supersede <directory>', 'Archive an unsubmitted local draft from its preserved checkout', 'supersede'],
  ];
  const choices = operations.map(([flags, description, operation]) => ({
    option: program.createOption(flags, description), operation,
  }));
  for (const choice of choices) {
    release.addOption(choice.option.conflicts(choices
      .filter(other => other !== choice).map(other => other.option.attributeName())));
  }
  release.option('--previous <commit>', 'Exact previous backend for transition/rollback qualification')
    .option('--from-qualified <commit>', 'Reuse qualified code after an exact metadata-only version change')
    .option('--push-source', 'Push the exact source branch for CI before qualification, without tags')
    .option('--registry <url>', 'Private Omnitron registry or an isolated loopback test registry')
    .option('--managed-registry', 'Use the controller reader for preparation and publisher only for publication')
    .option('--profile <file>', 'Publish a verified application build to its registered project Git remote')
    .option('--issuer <file>', 'Reviewed application intake request for --ship')
    .option('--out <file>', 'Retain the application issuer receipt used for recovery planning')
    .option('--destination <path>', 'Stage a qualified build through Files in the serving node’s releases directory')
    .addHelpText('after', `
Prepare accepted npm bytes: xec release VERSION --prepare
Publish accepted bytes: xec release VERSION --finish
Complete publisher workflow: xec release VERSION --ship --managed-registry
Ship a private stack: xec release RELEASE_ID --profile FILE --ship --issuer INPUT --out RECEIPT --destination PATH
Publish an already prepared stack: xec release RELEASE_ID --profile FILE --finish
Qualify runtime activation: xec release VERSION --qualify --previous COMMIT --push-source
Check local progress: xec release VERSION --status
Verify published inventory: xec release VERSION --published --managed-registry
Repeat the original --ship or --finish on the same commit after interruption.
Accepted archives are retained under .release-artifacts/ and never rebuilt.
Npm acceptance does not qualify a runtime transition or activate applications.
`)
    .action((version, values) => runRelease(version,
      choices.find(choice => values[choice.option.attributeName()])?.operation ?? 'plan',
      values, options.root ?? defaultRoot));
}
