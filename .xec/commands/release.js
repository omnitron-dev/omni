import { readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCancel, text } from '@xec-sh/kit';
import { getExecutionSignal } from '@xec-sh/core';
import {
  acquireReleaseLock, assertCleanReleaseTree, assertReleaseHead, commitReleaseVersion,
  discoverReleasePackages, ensureReleaseTag, loadPreparedRelease,
  planRelease, preflightPreparedRelease, prepareReleaseArtifacts, publishPreparedRelease,
  pushReleaseRefs, releaseCommand, ReleaseCommandError, verifyRemoteReleaseTag,
} from '@xec-sh/ops/release';
import semver from 'semver';
import policy, { assertBuildDependencies } from '../release-policy.mjs';
import { supersedeDraft } from '../supersede-draft.mjs';
import { qualifyRelease, verifyQualifiedRevision } from '../qualification.mjs';
import { assertReleaseVersionAvailable, projectRegistry, projectReleaseCommand, releaseRegistry } from '../release-registry.js';
import { requireRegistryRun } from '../release/registry-reader.js';
import { anonymousMetadata, bindPublishedSource, packageIdentity, publicationSources, publishedPlatform, verifyGithubBatch, verifyRegistryBatch } from '../release/published.js';
import { preparationDispatch, releaseProgress } from '../release/progress.js';
import { prepareVersionQualification } from '../version-qualification.js';
import { releaseBuildContext, finalizePreparationBuild, assertReleaseProducerApi, checkPreparedSourceMaps, verifyPublicationPreparation } from '../release/build.js';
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
async function prepareOnGitHub(root, version, commit, retained, run) {
  const ref = 'refs/heads/' + policy.branch;
  const context = { version, commit, signal: getExecutionSignal(), name: 'Source CI', monitorSource: true };
  const provider = githubQualification({ root, policy, run, progress: console.error });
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
  if (prepared) await receivePreparation(root, { ...await planRelease(root, version), preparation: prepared }, String(prepared.id), run);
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

/** Versioning may advance HEAD by exactly one commit from the reviewed plan. */
export async function versionSource(root, planned, pending) {
  const [commit, parent] = (await releaseCommand(root, 'git', ['log', '-1', '--format=%H%n%P', 'HEAD'])).split('\n');
  if ((pending ? parent : commit) !== planned)
    throw Error('Release version does not match the planned source');
  return commit;
}

async function assertPreparedCheckout(root, commit) {
  const git = (...args) => releaseCommand(root, 'git', args);
  const remote = await git('remote', 'get-url', '--all', 'origin');
  if (await realpath(root) !== root || await git('rev-parse', '--show-toplevel') !== root ||
      await git('rev-parse', 'HEAD') !== commit || await git('branch', '--show-current') !== policy.branch ||
      ![`https://github.com/${repository}.git`, `git@github.com:${repository}.git`].includes(remote) ||
      await git('remote', 'get-url', '--push', '--all', 'origin') !== remote)
    throw Error('Prepared checkout must match the reviewed commit, branch and repository');
}

async function runRelease(version, operation, values, source = defaultRoot, githubRun = releaseCommand, preparedReleaseOps) {
  const actions = process.env.GITHUB_ACTIONS === 'true';
  // Actions may prepare archives but cannot publish or confirm a release.
  if (actions && (!['plan', 'list', 'status', 'prepare'].includes(operation) || values.managedRegistry ||
      values.registry || values.pushSource || values.previous || values.fromQualified || values.profile !== undefined))
    throw Error('Publishing or confirming a release requires the operator');
  const pinnedReceipt = operation === 'receive' && values.preparedCommit !== undefined;
  const ancestor = operation === 'finish' && values.preparedCommit !== undefined;
  if (values.preparedCommit !== undefined && ((!ancestor && !pinnedReceipt) || !version ||
      (pinnedReceipt ? values.managedRegistry || !/^[1-9][0-9]*$/.test(values.receive) : !values.managedRegistry) || values.registry !== undefined ||
      values.profile !== undefined || !/^[a-f0-9]{40}$/.test(values.preparedCommit) ||
      !values.workspace || !path.isAbsolute(values.workspace)))
    throw Error('--prepared-commit requires a full commit, an absolute --workspace and either --receive ID or --finish --managed-registry');
  if (values.workspace !== undefined && !ancestor && !pinnedReceipt &&
      (operation !== 'github' || !values.workspace.trim() || !version || values.profile !== undefined))
    throw Error('--workspace requires --github-only or --prepared-commit with --receive or --finish');
  const root = path.resolve(values.workspace ?? source);
  const intake = [values.issuer, values.out, values.destination];
  if (intake.some(value => value !== undefined) && (!values.profile || operation !== 'ship'))
    throw Error('Issuer intake requires a stack profile and --ship');
  if (values.profile !== undefined) {
    if (!['plan', 'finish', 'published', 'ship'].includes(operation) || values.registry || values.managedRegistry ||
        values.previous || values.pushSource || values.fromQualified)
      throw Error('Stack profiles accept only --dry-run, --ship, --finish or --published');
    const { runStackProfile } = await import('../release/stack.js');
    if (operation === 'ship') {
      if (!version || !intake.every(Boolean)) throw Error('Supply a release ID, --issuer, --out and --destination for application shipping');
      const { collectCommand } = await import('../release/intake.js');
      const expected = await collectCommand(values.profile, ...intake, version);
      return runStackProfile(values.profile, version, 'finish', { expected });
    }
    return runStackProfile(values.profile, version, operation, values);
  }
  const registry = releaseRegistry(values.registry ?? policy.publication.registry);
  publicationSources();
  // Refuse an older driver before credentials, version edits, CI or tag pushes.
  // --resume uses the same operation as --publish. Both require a pushed tag.
  const shipping = ['ship', 'finish', 'publish', 'github'].includes(operation);
  const managed = registry === projectRegistry;
  if (values.managedRegistry && !managed) throw Error('A loopback test cannot use --managed-registry');
  if (shipping && managed && operation !== 'github') {
    if (!values.managedRegistry) throw Error('Publishing to Verdaccio requires --managed-registry');
    if (process.env.CI || process.env.GITHUB_ACTIONS) throw Error('Managed publication requires a local operator outside CI');
  }
  const { shipRelease, verifyPublishedRelease, omnitronRegistryCommand, omnitronRegistry } =
    shipping ? await import('@xec-sh/ops/release') : {};
  if (shipping && (typeof shipRelease !== 'function' || typeof verifyPublishedRelease !== 'function' ||
      typeof omnitronRegistryCommand !== 'function' || omnitronRegistry !== projectRegistry))
    throw Error('Complete publication requires the @xec-sh/ops 0.13.11 release API. Install the reviewed lockfile first.');
  // A qualified operator may supply its own public Ops namespace. It owns
  // only the tag preflight. The original publisher still verifies every PUT.
  const tagOps = ancestor ? preparedReleaseOps ?? await import('@xec-sh/ops/release') : undefined;
  if (ancestor && (typeof tagOps.pushPreparedReleaseTag !== 'function' ||
      typeof tagOps.omnitronRegistryCommand !== 'function' || tagOps.omnitronRegistry !== projectRegistry))
    throw Error('Finishing a prepared ancestor requires Xec Ops with pushPreparedReleaseTag');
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
  if (shipping && managed && operation !== 'github' && !/^\d+\.\d+\.\d+$/.test(version))
    throw Error('Managed publication requires a stable version');
  if (operation === 'published') {
    if (values.registry) throw Error('Publication reads use the configured release sources');
    console.log(JSON.stringify(await publishedPlatform(root, version, values), null, 2));
    return;
  }
  if (operation === 'supersede') {
    console.log(JSON.stringify(await supersedeDraft(root, version, values.supersede), null, 2));
    return;
  }
  const recover = operation === 'github';
  if (values.workspace !== undefined) {
    if (ancestor || pinnedReceipt) await assertPreparedCheckout(root, values.preparedCommit);
    await assertCleanReleaseTree(root);
    // The receipt creates the tag. Publication and historical recovery require that tag.
    if (!pinnedReceipt && !await assertReleaseHead(root, version)) throw Error('Historical recovery requires the exact local tag at HEAD');
  }
  // Refuse unsupported installed build dependencies before changing versions or
  // starting costly qualification. Sealed resume/publication does not rebuild.
  const versioning = ['prepare', 'prepareSource', 'ship'].includes(operation);
  if (operation === 'ship' && values.registry)
    throw Error('Ship from the publisher with the reviewed registry policy');
  const managedPlan = operation === 'plan' && values.managedRegistry;
  if (versioning || managedPlan) { await assertBuildDependencies(root); assertReleaseProducerApi(); }
  if (actions && versioning) requireRegistryRun(process.env);
  const plan = await planRelease(root, version);
  if (plan.blockers.length) throw new Error(plan.blockers.join('\n'));
  if (operation === 'status') {
    console.log(JSON.stringify(await releaseProgress(root, plan, registry), null, 2));
    return;
  }
  console.log(`${plan.tag} · ${plan.npmTag} · ${plan.packages.length} packages · ${plan.commit}`);
  const pending = plan.packages.some(pkg => pkg.version !== version);
  if (operation === 'plan') await releaseSection(root, plan.commit, version, pending);
  const checkAvailability = () => assertReleaseVersionAvailable(root, plan.packages, version,
    { registry, run: managed ? anonymousMetadata() : projectReleaseCommand(registry) });
  if (managedPlan) {
    if (await releaseCommand(root, 'git', ['branch', '--show-current']) !== policy.branch)
      throw new Error('Prepare from a clean ' + policy.branch + ' branch');
    await verifyRemoteReleaseTag(root, version);
    await checkAvailability();
    console.log(`${registry} confirmed availability for all ${plan.packages.length} packages`);
  }
  if (operation === 'plan') return;

  const unlock = await acquireReleaseLock(root);
  try {
    await assertCleanReleaseTree(root);
    let publicationCommit = plan.commit;
    const qualify = async prepared => {
      if (values.fromQualified) return prepareVersionQualification(root, version, {
        baseCommit: values.fromQualified, prepared,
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
      const prepared = await loadPreparedRelease(root, version);
      await checkPreparedSourceMaps(prepared);
      console.log(JSON.stringify(await qualify(prepared), null, 2));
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
      if (!sealed) await checkAvailability();
      await commitReleaseVersion(root, version);
      const commit = await versionSource(root, plan.commit, pending);
      await releaseSection(root, commit, version);
      if (operation === 'ship') {
        await prepareOnGitHub(root, version, commit, !!sealed, githubRun);
        publicationCommit = commit;
        operation = 'finish';
      }
      if (operation === 'prepareSource') {
        console.log(`Source ${commit} is ready for preparation of ${version}.`);
        return;
      }
      if (operation === 'prepare') {
        const buildContext = await releaseBuildContext(root, commit);
        const prepared = await prepareReleaseArtifacts(root, version, await releasePreparation(root, commit, buildContext));
        await finalizePreparationBuild(root, version, buildContext);
        const notes = await projectReleaseNotes(root, prepared, repository);
        await writeFile(path.join(root, '.release-artifacts', version, prepared.commit, 'NOTES.md'), notes);
        await ensureReleaseTag(root, version);
        if (values.previous || values.fromQualified) await qualify(prepared);
        console.log(`Accepted ${prepared.artifacts.length} archives. Publish with xec release ${version} --finish --managed-registry.`);
        if (!values.previous && !values.fromQualified)
          console.log(`Runtime activation is separate: xec release ${version} --qualify --previous <commit>.`);
        return;
      }
    }

    if (operation === 'receive') {
      if (pinnedReceipt) {
        await assertPreparedCheckout(root, values.preparedCommit);
        if (plan.commit !== values.preparedCommit) throw Error('Preparation plan changed');
      }
      await releaseSection(root, plan.commit, version);
      const { prepared } = await receivePreparation(root, plan, values.receive, githubRun);
      if (pinnedReceipt) {
        await assertPreparedCheckout(root, values.preparedCommit);
        await assertCleanReleaseTree(root);
        if (prepared.commit !== values.preparedCommit) throw Error('Prepared commit changed during receipt');
      }
      await ensureReleaseTag(root, version);
      console.log(`Accepted ${prepared.artifacts.length} archives from GitHub run ${values.receive}. Publish with xec release ${version} --finish --managed-registry.`);
      return;
    }
    const { prepared } = await verifyPublicationPreparation(root, version, releaseCommand, { githubOnly: recover });
    if (prepared.commit !== publicationCommit) throw Error('Prepared source changed after planning');
    const tagObject = await assertReleaseHead(root, version);
    if (!tagObject) throw new Error('Missing local release tag; finish --prepare first');
    if (ancestor && prepared.commit !== values.preparedCommit) throw Error('Prepared commit changed during verification');
    const notes = await projectReleaseNotes(root, prepared, repository);
    const acceptedNotes = await readFile(path.join(root, '.release-artifacts', version, prepared.commit, 'NOTES.md'), 'utf8');
    if (acceptedNotes !== notes) throw Error('Accepted release notes differ from the tagged changelog');
    if (operation === 'push') { await pushReleaseRefs(root, version); return; }

    const accepted = packageIdentity(prepared);
    if (operation !== 'finish') await verifyRemoteReleaseTag(root, version, true);
    // Source CI must cover the candidate even on a separately prepared host.
    // Historical GitHub recovery never calls the publisher or starts a build.
    if (!recover && !versioning) {
      const provider = githubQualification({ root, policy, run: githubRun });
      await provider.ci({ commit: accepted.commit, name: 'Source CI', observeOnly: true });
    }
    // The shared transport admits only the sealed files. Loopback fixtures
    // use their own npm configuration and never select the controller.
    const transport = readOnly => managed
      ? omnitronRegistryCommand(root, prepared, { scope: '@omnitron-dev', readOnly })
      : projectReleaseCommand(registry);
    const upload = recover ? undefined : {
      registry, progress: console.log, run: bindPublishedSource(prepared, transport(false)), interactive: false,
      beforeUpload: async () => {
        await verifyRemoteReleaseTag(root, version, true);
        if (await releaseCommand(root, 'git', ['rev-parse', 'HEAD']) !== accepted.commit)
          throw Error('Release source changed before registry upload');
      },
    };
    const publish = async () => {
      if (!upload) return; // --github has no publisher session or upload path.
      await publishPreparedRelease(root, version, upload).catch(error => { throw publicationError(error); });
    };
    const verifyRegistry = async () => {
      const run = transport(true);
      await verifyPublishedRelease(root, prepared, { registry, run });
      await verifyRegistryBatch(root, accepted, { registry, run });
    };
    if (ancestor) {
      await assertPreparedCheckout(root, accepted.commit);
      const reader = tagOps.omnitronRegistryCommand(root, prepared, { scope: '@omnitron-dev', readOnly: true });
      await tagOps.pushPreparedReleaseTag(root, prepared, {
        branch: policy.branch, tagObject, registry, interactive: false, run: bindPublishedSource(prepared, reader),
      });
      await verifyRemoteReleaseTag(root, version, true);
    } else if (operation === 'finish') {
      // Preserve the all-archive preflight before exposing a tag. The shared
      // publisher repeats it against the pushed source before any registry PUT.
      const checked = await preflightPreparedRelease(root, version, upload).catch(error => { throw publicationError(error); });
      if (packageIdentity(checked).sha256 !== accepted.sha256) throw Error('Prepared archives changed before tag push');
      await pushReleaseRefs(root, version);
    }
    const proof = await shipRelease(root, {
      version, commit: accepted.commit, repository, notes, publish, verifyRegistry, run: githubRun,
      requiredCI: recover ? undefined : {
        workflow: policy.qualification.workflow, branch: policy.branch, jobs: policy.qualification.jobs
      },
      artifacts: prepared.artifacts,
    });
    await verifyGithubBatch(root, accepted, { repository, notes, run: githubRun });
    console.log(JSON.stringify({ ...proof, sha256: accepted.sha256, complete: true }, null, 2));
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
    ['--finish', 'Verify accepted archives, push the tag, publish and confirm both registry and GitHub', 'finish'],
    ['--push', 'Push the prepared commit and its single annotated tag atomically', 'push'],
    ['--publish', 'Publish to the registry and GitHub from the exact remote tag', 'publish'],
    ['--resume', 'Resume publication to the registry and GitHub from the exact remote tag', 'publish'],
    ['--github', 'Verify every registry archive and complete the GitHub release without uploading packages', 'github'],
    ['--github-only', 'Alias for --github, matching the shared Xec workspace command', 'github'],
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
    .option('--registry <url>', 'Omnitron registry or an isolated loopback test registry')
    .option('--workspace <directory>', 'Use a clean checkout for --github-only or --receive / --finish with --prepared-commit')
    .option('--prepared-commit <sha>', 'Receive archives or finish a verified release without updating the branch')
    .option('--managed-registry', 'Check public availability on dry run and authorize the local publisher for uploads')
    .option('--profile <file>', 'Publish a verified application build to its registered project Git remote')
    .option('--issuer <file>', 'Reviewed application intake request for --ship')
    .option('--out <file>', 'Retain the application issuer receipt used for recovery planning')
    .option('--destination <path>', 'Stage a qualified build through Files in the serving node’s releases directory')
    .addHelpText('after', `
Prepare accepted npm bytes: xec release VERSION --prepare
Publish accepted bytes: xec release VERSION --finish --managed-registry
Receive an interrupted download: xec release VERSION --receive RUN_ID --workspace ABSOLUTE_DIR --prepared-commit SHA
Finish an earlier preparation: xec release VERSION --finish --managed-registry --workspace ABSOLUTE_DIR --prepared-commit SHA
Resume after the tag is pushed: xec release VERSION --resume --managed-registry
Recover only the GitHub release: xec release VERSION --github-only --workspace DIR
Complete publisher workflow: xec release VERSION --ship --managed-registry
Ship a private stack: xec release RELEASE_ID --profile FILE --ship --issuer INPUT --out RECEIPT --destination PATH
Publish an already prepared stack: xec release RELEASE_ID --profile FILE --finish
Qualify runtime activation: xec release VERSION --qualify --previous COMMIT --push-source
Check local progress: xec release VERSION --status
Verify published inventory: xec release VERSION --published
Repeat the original --ship or --finish on the same commit after interruption.
Accepted archives are retained under .release-artifacts/ and never rebuilt.
Npm acceptance does not qualify a runtime transition or activate applications.
`)
    .action((version, values) => runRelease(version,
      choices.find(choice => values[choice.option.attributeName()])?.operation ?? 'plan',
      values, options.root ?? defaultRoot, undefined, options.preparedReleaseOps));
}
