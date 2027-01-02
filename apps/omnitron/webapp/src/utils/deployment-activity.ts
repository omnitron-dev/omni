import type { BuildRecord, PipelineRun, PipelineRunSummary, IProjectRpcService, IStackInfo } from '@omnitron-dev/omnitron/dto/services';
type RemoteReleasePreparationAttempt = Awaited<ReturnType<IProjectRpcService['listRemoteReleasePreparations']>>[number];
type StackDeploymentProgress = NonNullable<IStackInfo['deploymentOperation']>;
type DeploymentRun = PipelineRunSummary & Partial<Pick<PipelineRun, 'steps'>>;

export const launchPhase: Record<StackDeploymentProgress['phase'], string> = {
  stopping: 'Stopping previous release', stopped: 'Previous release stopped',
  selecting: 'Selecting release', selected: 'Release selected', starting: 'Starting applications', confirmed: 'Launch confirmed',
};

/** History summaries omit steps. Never let a reported unknown exit attest a build or deployment. */
export function hasUnconfirmedExit(run: DeploymentRun) {
  return run.steps?.some(step => step.remoteOutcome === 'unconfirmed') ?? false;
}

/** The issuer is the build host. Only captureFor identifies the registered recipient. */
export function capturedBuild(run: DeploymentRun | undefined, scope: { project: string; stack: string }, nodeId?: string) {
  const a = run?.activity;
  if (!run?.id || run.status !== 'success' || hasUnconfirmedExit(run) || a?.kind !== 'build' || a.project !== scope.project || a.stack !== scope.stack ||
    !a.releaseId || !nodeId || nodeId === 'local' || a.captureFor !== nodeId || !a.manifestSha256 || !a.declarationsSha256 ||
    !a.testScope || ![a.manifestSha256, a.declarationsSha256, a.testScope].every(value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)) ||
    ![a.projectCommit, a.omniCommit].every(value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value))) return null;
  return {
    runId: run.id, issuer: a.nodeId, project: a.project, stack: a.stack, release: a.releaseId, nodeId,
    projectCommit: a.projectCommit, omniCommit: a.omniCommit, manifestSha256: a.manifestSha256,
    declarationsSha256: a.declarationsSha256, testScope: a.testScope,
  };
}
export type CapturedBuild = NonNullable<ReturnType<typeof capturedBuild>>;

export interface DeploymentActivityChoice {
  key: string;
  aliases: Set<string>;
  releaseId?: string;
  manifestSha256?: string;
  at: string;
  build?: BuildRecord;
  producer?: PipelineRunSummary;
  rehearsal?: PipelineRunSummary;
  preparation?: RemoteReleasePreparationAttempt;
  operation?: StackDeploymentProgress;
  confirmation?: IStackInfo['launchConfirmation'];
}

/** Each unfinished producer remains selectable by its own ID after a manifest is issued. */
export function deploymentActivityChoices(builds: BuildRecord[], runs: PipelineRunSummary[],
  preparations: RemoteReleasePreparationAttempt[], operation?: StackDeploymentProgress, selected?: string | null,
  confirmation?: IStackInfo['launchConfirmation']) {
  const choices = new Map<string, DeploymentActivityChoice>();
  function entry(id: string, at: string, releaseId?: string | null, digest?: string) {
    const key = releaseId && digest ? releaseId + '/' + digest : id;
    const group: DeploymentActivityChoice = choices.get(key) ?? { key, at, aliases: new Set<string>(), ...(releaseId && { releaseId }), ...(digest && { manifestSha256: digest }) };
    group.aliases.add(id);
    if (at > group.at) group.at = at;
    choices.set(key, group);
    return group;
  }
  // The native services order records newest first. An explicitly reviewed QA run wins over later retries.
  for (const job of builds) {
    const group = entry('build/' + job.buildId, job.finishedAt ?? job.startedAt, job.releaseId, job.manifestSha256);
    if (!group.build || selected === 'build/' + job.buildId) group.build = job;
  }
  for (const run of runs) {
    const activity = run.activity;
    if (!activity) continue;
    const group = entry('run/' + run.id, run.completedAt ?? run.startedAt, activity.releaseId, activity.manifestSha256);
    if (activity.kind !== 'rehearsal') {
      if (!group.producer || selected === 'run/' + run.id) group.producer = run;
    } else if (!group.rehearsal || operation?.recoveryRunId === run.id || selected === 'run/' + run.id) group.rehearsal = run;
  }
  for (const attempt of preparations) {
    const group = entry('preparation/' + attempt.attemptId, attempt.finishedAt ?? attempt.startedAt, attempt.release, attempt.manifestSha256);
    if (!group.preparation || selected === 'preparation/' + attempt.attemptId) group.preparation = attempt;
  }
  if (operation) {
    const qualification = runs.find(run => run.id === operation.recoveryRunId)?.activity;
    const digest = operation.manifestSha256 ?? (qualification?.kind === 'rehearsal' && qualification.releaseId === operation.release &&
      qualification.nodeId === operation.nodeId ? qualification.manifestSha256 : undefined);
    const group = entry('review/' + operation.review, '', operation.release, digest);
    group.operation = operation;
    if (operation.recoveryRunId && group.rehearsal?.id !== operation.recoveryRunId) delete group.rehearsal;
  }
  if (confirmation) {
    const group = entry('launch/' + confirmation.nodeId + '/' + confirmation.manifestSha256, confirmation.confirmedAt, confirmation.id, confirmation.manifestSha256);
    group.confirmation = confirmation;
  }
  const inProgress = (item: DeploymentActivityChoice) => item.operation && item.operation.phase !== 'confirmed' && !item.confirmation ? 1 : 0;
  return [...choices.values()].sort((a, b) => inProgress(b) - inProgress(a) || b.at.localeCompare(a.at) || a.key.localeCompare(b.key));
}
