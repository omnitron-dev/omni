import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { KernelReplacement } from '../shared/dto/nodes.js';
import { commandFailure } from '../execution/command-failure.js';
import { BACKEND_ACTIVITY_COUNTERS } from '../shared/dto/backend.js';
import { assertReviewableBackendActivity } from '../shared/backup-admission.js';
import { compareExecutionIdentityEvidence, describeExecutionIdentityDrift, isExecutionIdentityEvidence, type ExecutionIdentityEvidence } from '../shared/execution-identity.js';
import type { InstalledBundle, ManagedApplicationAccount } from './host-upgrade.js';
import type { DeployTarget } from './remote-deployer.service.js';
import { assertResidentApplicationRuntime, remoteNode } from './host-upgrade.js';
import { targetRuntime } from '../release/target-runtime.js';
import { residentApplicationRuntime } from '../daemon/resident-application-runtime.js';
import { EXECUTION_INVENTORY } from '../orchestrator/execution-contract.js';
import { assertBackendHandoffAdmission, type BackendHandoffAdmission } from '../daemon/backend-handoff-types.js';
import type { ExecutionHostService } from '../daemon/execution-host.js';
import type { privateControlClient } from '../daemon/private-control-client.js';

/** This function travels with the controller. The enrolled guardian supplies its sealed-tree reader. */
export async function inspectServingArtifact(root: string, digest: string,
  inspect: typeof import('../shared/runtime-artifact.js').inspectRuntimeArtifact,
  stamp: typeof import('../shared/build-stamp.js').readBuildStamp) {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const proof = await inspect(root, digest);
  const directory = path.join(root, 'packages/0/dist'), entry = path.join(directory, 'daemon/daemon-entry.js');
  const stat = await fs.lstat(entry);
  const build = stamp(directory);
  if (await fs.realpath(entry) !== entry || !stat.isFile() || (stat.mode & 0o022) || stat.uid !== process.getuid?.() ||
      !build || build.dirty || !/^[a-f0-9]{40}$/.test(build.commit))
    throw Error('Serving runtime entry or clean build identity is unavailable');
  return { directory, entry, execPath: path.join(root, 'node'), runtimeRoot: root, runtimeHash: proof.manifest.sha256, build,
    assertUnchanged: proof.assertUnchanged };
}

export interface ManagedRolloutObservation {
  identity?: ExecutionIdentityEvidence;
  previous: string;
  candidate: string;
  commit: string;
  ownerId: string;
  ownerPid: number;
  backendPid: number;
  appsDigest: string;
  selectionRevision: number;
  admission: BackendHandoffAdmission;
}

/** Persist only the public recipient coordinates. */
export function pinnedRolloutEndpoint(target: DeployTarget): string {
  if (!target.expectedHostFingerprint) throw Error('Enroll a verified SSH host key before managing this node');
  return JSON.stringify([target.expectedHostFingerprint, target.host, target.sshPort ?? 22, target.username ?? '', target.daemonPort ?? 9700]);
}

/** Changing the login, registration or daemon port cannot release a pending SSH recipient. */
export function rolloutRecipient(endpoint: string) {
  let pin: unknown;
  try { pin = JSON.parse(endpoint); } catch { throw Error('Invalid kernel rollout endpoint'); }
  const port = (value: number) => Number.isInteger(value) && value >= 1 && value <= 65535;
  if (!Array.isArray(pin) || pin.length !== 5 || typeof pin[0] !== 'string' || !pin[0].trim() ||
      typeof pin[1] !== 'string' || !pin[1].trim() || !port(pin[2]) || typeof pin[3] !== 'string' || !port(pin[4]))
    throw Error('Invalid kernel rollout endpoint');
  return { fingerprint: pin[0] as string, address: JSON.stringify([pin[1].trim().toLowerCase().replace(/\.$/, ''), pin[2]]) };
}

export type RolloutOwnerPolicy = { excludeOwnerId?: string; fencedOwners?: ReadonlyMap<string, string> };

export function assertRolloutOwnerAvailable(ownerId: string, policy: RolloutOwnerPolicy) {
  if (policy.excludeOwnerId === ownerId) throw Error('The target resolves to the coordinating execution owner');
  const id = policy.fencedOwners?.get(ownerId);
  if (id) throw Error('Reconcile the unconfirmed kernel rollout for this execution owner: ' + id);
}

export class ManagedRolloutFailure extends Error {
  constructor(message: string, readonly outcome: 'unchanged' | 'rolled-back' | 'uncertain', options?: ErrorOptions) {
    super(message, options);
  }
}

export interface ManagedHostEvidence {
  /** Present only on the direct response to upgradeIfCurrent, never on observe. */
  restoration?: { protocol: 1; candidate: string; ticketSha256: string; recoveryTicketSha256: string };
  identity?: ExecutionIdentityEvidence;
  guardian?: { pid: number; artifact: string };
  bundle: InstalledBundle;
  current: string;
  ownerId: string;
  ownerPid: number;
  backendPid: number;
  appsDigest: string;
  selectionRevision: number;
  qualified?: string;
  priorSelection: string | null;
  unhealthy: string[];
  admission: BackendHandoffAdmission;
}

export type ManagedHostRequest = { operation: 'inspect' | 'observe' } | { operation: 'plan'; commit: string } |
  { operation: 'switch'; expected: ManagedRolloutObservation; from: string; to: string; revision: number; pid: number };

/** Sent with the controller program. Apply the probe budget to Netron itself,
 * not just the enclosing command. Open a fresh owner connection for each proof. */
export function managedControlClients(
  operation: ManagedHostRequest['operation'],
  ownerSocket: string,
  daemon: typeof import('../daemon/daemon-client.js').createDaemonClient,
  control: typeof privateControlClient<ExecutionHostService>,
) {
  const handshake = operation === 'inspect' ? 30_000 : undefined;
  return {
    client: daemon(undefined, undefined, handshake),
    openOwner() { return control(ownerSocket, 'OmnitronExecution', undefined, handshake); },
  };
}

let accountProgram: string | undefined;
function managedAccountProgram(): string {
  return accountProgram ??= readFileSync(new URL('../../data/operations/managed-account.mjs', import.meta.url), 'utf8');
}

/** A working-tree archive lacks the transport and execution origin a split-account node requires. */
export function workingTreeConnectionProbe(): string {
  const check = remoteNode(`import os from 'node:os';import path from 'node:path';
    ${managedAccountProgram()}
    if(enterManagedInstance(path.join(os.userInfo().homedir,'.omnitron')).account)
      throw Error('A dedicated service account requires a verified release for every assigned application');
    console.log('ok');`);
  return `if [ "$(id -u)" = 0 ] && [ -L "$HOME/.omnitron/config.json" ]; then ${check}; else echo ok; fi`;
}

/** Recheck the enrolled account before running an application deployment command.
 * The SSH administrator holds the machine lease. Only the service owner receives
 * the command and its original stdin after an irreversible credential drop. */
export function managedApplicationCommand(
  expected: ManagedApplicationAccount | { instanceHome: string; uid?: undefined; gid?: undefined },
  command: string | { artifact: string; args: string[] },
): string {
  if ((expected.uid !== undefined && ![expected.uid, expected.gid].every(id => Number.isSafeInteger(id) && id > 0)) ||
      typeof expected.instanceHome !== 'string' || !expected.instanceHome.startsWith('/') ||
      (expected.uid !== undefined && !expected.instanceHome.endsWith('/.omnitron')) || expected.instanceHome.includes('\0'))
    throw Error('Invalid managed application account');
  if (typeof command !== 'string' && !/^[a-f0-9]{64}$/.test(command.artifact)) throw Error('Invalid managed runtime artifact');
  const launch = typeof command === 'string'
    ? `const result=spawnSync('/bin/sh',['-c',${JSON.stringify(command)}],{stdio:'inherit'});`
    : `const node=path.join(home,'runtime/releases',${JSON.stringify(command.artifact)},'node');
       for(let dir=path.dirname(node);;dir=path.dirname(dir)){
         const st=lstatSync(dir);
         if(!st.isDirectory()||![0,process.getuid()].includes(st.uid)||(st.mode&0o022))throw Error('Unsafe managed runtime parent');
         if(dir===path.dirname(dir))break;
       }
       const st=lstatSync(node);
       if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o022)||realpathSync(node)!==node)throw Error('Unsafe managed runtime executable');
       delete process.env.NODE_OPTIONS;delete process.env.NODE_PATH;
       const result=spawnSync(node,${JSON.stringify(command.args)},{stdio:'inherit'});`;
  return remoteNode(`import os from 'node:os';import path from 'node:path';import {spawnSync} from 'node:child_process';
    ${managedAccountProgram()}
    const expected=${JSON.stringify(expected)};
    const login=path.join(os.userInfo().homedir,'.omnitron');
    const {home,account}=enterManagedInstance(expected.uid===undefined?(process.env.OMNITRON_HOME||login):login);
    if(home!==expected.instanceHome||account?.uid!==expected.uid||account?.gid!==expected.gid)
      throw Error('The enrolled application account changed');
    ${launch}
    if(result.error||result.signal)throw Error('The service-owned deployment command was interrupted');
    process.exitCode=result.status??1;`);
}

/** A successful PID lookup alone cannot distinguish a reused PID. */
export function managedOwnerLifetime(pid: number, read: typeof import('@omnitron-dev/common/process-identity').readProcessLifetime) {
  const before = read(pid);
  if (before.state !== 'alive' || !before.identity) throw Error('Execution owner lifetime unavailable');
  return () => {
    const after = read(pid);
    if (after.state !== 'alive' || after.identity !== before.identity)
      throw Error('Execution owner lifetime changed during managed inspection');
    return before.identity;
  };
}

/** The exact program and request passed to the installed guardian's Node. */
export function managedKernelInvocation(request: ManagedHostRequest) {
  const program = readFileSync(new URL('../../data/operations/managed-kernel.mjs', import.meta.url), 'utf8');
  const source = [
    'const commandFailure=' + commandFailure.toString() + ';',
    'const targetRuntime=' + targetRuntime.toString() + ';',
    'const residentApplicationRuntime=' + residentApplicationRuntime.toString() + ';',
    'const managedOwnerLifetime=' + managedOwnerLifetime.toString() + ';',
    'const executionInventory=' + JSON.stringify(EXECUTION_INVENTORY) + ';',
    'const inspectServingArtifact=' + inspectServingArtifact.toString() + ';',
    'const managedControlClients=' + managedControlClients.toString() + ';',
    'const assertReviewableBackendActivity=' + assertReviewableBackendActivity.toString() + ';',
    program,
  ].join('\n');
  const wire = JSON.stringify({ ...request, requiredCounters: BACKEND_ACTIVITY_COUNTERS });
  return { source, wire };
}

/** Run the installed management SDK with the live system guardian's own Node.
 * The SSH login's Node discovers the OS process. It never loads SQLite native
 * extensions or treats an old /opt/omnitron/current alias as a serving identity. */
export function managedHostCommand(request: ManagedHostRequest): string {
  const { source, wire } = managedKernelInvocation(request);
  return remoteNode(`import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {execFileSync,spawnSync} from 'node:child_process';
    ${managedAccountProgram()}
    const commandFailure=${commandFailure.toString()};
    const {home,account}=enterManagedInstance(process.env.OMNITRON_HOME||path.join(os.homedir(),'.omnitron'));
    const directory=path.join(home,'runtime');
    const file=path.join(directory,'supervision.json'),stat=fs.lstatSync(file,{throwIfNoEntry:false});
    if(!stat&&account)throw Error('The registered service account has no installed managed supervisor');
    if(!stat)console.log('null');
    else {
      if(process.platform!=='linux'||!stat.isFile()||stat.uid!==process.getuid()||(stat.mode&0o077)||fs.realpathSync(file)!==file)
        throw Error('Unsupported or unsafe managed supervisor installation');
      const config=JSON.parse(fs.readFileSync(file)),job=config.backend;
      if(config.instanceHome!==home||!['system','user'].includes(config.scope)||!/^omnitron-[a-z0-9-]+\\.service$/.test(job?.unit)||!/^[0-9a-f]{64}$/.test(job.artifact))
        throw Error('Invalid managed supervisor identity');
      const pid=execFileSync('systemctl',[...(config.scope==='user'?['--user']:[]),'show',job.unit,'--property=MainPID','--value'],{encoding:'utf8'}).trim();
      if(!/^[1-9][0-9]*$/.test(pid))throw Error('The native guardian is unavailable');
      const bootstrap=path.join(directory,'releases',job.artifact),node=path.join(bootstrap,'node');
      if(fs.realpathSync(node)!==node||fs.realpathSync('/proc/'+pid+'/exe')!==node)throw Error('Registered guardian is not executing its pinned Node');
      const result=spawnSync(node,['--input-type=module','-e',${JSON.stringify(source)},home,bootstrap,pid,${JSON.stringify(wire)}],{encoding:'utf8',timeout:450000,maxBuffer:1048576});
      if(result.error||result.status!==0) {
        const reason=commandFailure(result.stderr||'',result.error?.code||result.signal||'exit '+result.status);
        process.stderr.write(JSON.stringify({ok:false,error:'Managed kernel '+${JSON.stringify(request.operation)}+' failed: '+reason})+'\\n');
        process.exitCode=1;
      } else if(account&&${JSON.stringify(request.operation)}==='inspect') {
        const evidence=JSON.parse(result.stdout);
        if(!evidence?.bundle?.managed)throw Error('The enrolled service did not identify its managed runtime');
        evidence.bundle.managed.applicationAccount=account;
        process.stdout.write(JSON.stringify(evidence));
      } else process.stdout.write(result.stdout);
    }`);
}

type ManagedCall = (request: ManagedHostRequest) => Promise<ManagedHostEvidence | null>;
export async function planManagedRollout(run: ManagedCall, commit: string): Promise<ManagedRolloutObservation> {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw Error('A full lowercase Git commit is required');
  const report = await run({ operation: 'plan', commit });
  if (!report?.qualified) throw Error('No qualified managed target; a coupled owner requires a separate transition');
  assertBackendHandoffAdmission(report.admission);
  if (report.admission.backend.pid !== report.backendPid || report.admission.backend.controller.ownerId !== report.ownerId)
    throw Error('Managed rollout admission does not match its backend and owner');
  return { previous: report.current, candidate: report.qualified, commit, ownerId: report.ownerId, ownerPid: report.ownerPid,
    backendPid: report.backendPid, appsDigest: report.appsDigest, selectionRevision: report.selectionRevision, admission: report.admission,
    ...(isExecutionIdentityEvidence(report.identity) && report.identity.owner.id === report.ownerId && report.identity.owner.pid === report.ownerPid ? { identity: report.identity } : {}) };
}

export type ManagedSelection = 'unchanged' | 'candidate' | 'rolled-back';

// The lost plan can only select its candidate at r+1, then its original
// artifact at r+2. At exactly r+2 we need BOTH native selection slots to
// exclude that pair. A changed PID alone never proves supersession.
export function assertKernelReplacement(proof: KernelReplacement, plan: ManagedRolloutObservation, commit: string) {
  const pids = [proof.backendPid, proof.ownerPid, proof.guardianPid];
  const delta = proof.selectionRevision - plan.selectionRevision;
  const prior = proof.interveningArtifact;
  if (!Number.isSafeInteger(plan.selectionRevision) || plan.selectionRevision < 1 || !Number.isSafeInteger(proof.selectionRevision) ||
      delta < 2 || (delta === 2 ? typeof prior !== 'string' || !/^[a-f0-9]{64}$/.test(prior) ||
        [plan.previous, plan.candidate, proof.artifact].includes(prior) : prior !== undefined))
    throw Error('Cannot prove independent installations at selection revisions ' + plan.selectionRevision + ' and ' +
      proof.selectionRevision + '. Check the current and previous sealed artifacts.');
  if (!/^[a-f0-9]{40}$/.test(commit) || commit === plan.commit || proof.commit !== commit ||
      ![proof.artifact, proof.appsDigest].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) ||
      proof.artifact === plan.previous || proof.artifact === plan.candidate ||
      typeof proof.ownerId !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/.test(proof.ownerId) || proof.ownerId === plan.ownerId ||
      new Set(pids).size !== 3 || pids.some(pid => !Number.isSafeInteger(pid) || pid <= 0 ||
        pid === plan.backendPid || pid === plan.ownerPid))
    throw Error('A later settled installation of the reviewed replacement was not established');
}

/** Explicit historical reconciliation only. Keep the normal switch and rollback
 * checks strict. Both observations are made under the same remote deployment lease. */
export async function observeSupersedingRuntime(run: ManagedCall, plan: ManagedRolloutObservation, commit: string): Promise<KernelReplacement> {
  if (typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit) || commit === plan.commit)
    throw Error('Review the exact full commit of a different installed release');
  const read = async () => {
    const report = await run({ operation: 'observe' });
    if (!report?.guardian || !Array.isArray(report.unhealthy) || report.unhealthy.length)
      throw Error('Healthy applications and native guardian evidence are required');
    const { bundle, guardian, current, ownerId, ownerPid, backendPid, selectionRevision, appsDigest, admission } = report;
    const { managed, applicationRuntime } = bundle;
    assertResidentApplicationRuntime(applicationRuntime);
    assertBackendHandoffAdmission(admission);
    const execution = applicationRuntime.execution!;
    if (managed?.platform !== 'linux' || managed.backendArtifact !== current || managed.ownerArtifact !== current ||
        guardian.artifact !== current || managed.backendPid !== backendPid || managed.ownerPid !== ownerPid ||
        managed.ownerId !== ownerId || applicationRuntime.commit !== commit || execution.ownerId !== ownerId ||
        execution.pid !== ownerPid || admission.backend.pid !== backendPid || admission.backend.controller.ownerId !== ownerId ||
        admission.backend.controller.epoch !== execution.epoch || admission.backups.length)
      throw Error('The active roles and admission do not confirm a single idle replacement');
    const proof = { commit: bundle.commit, artifact: current, selectionRevision, backendPid, ownerPid,
      ...(selectionRevision - plan.selectionRevision === 2 && report.priorSelection !== null &&
        { interveningArtifact: report.priorSelection }),
      guardianPid: guardian.pid, ownerId, appsDigest };
    assertKernelReplacement(proof, plan, commit);
    return { proof, admission, prior: report.priorSelection };
  };
  const first = await read();
  if (!isDeepStrictEqual(first, await read())) throw Error('The observed installation changed during reconciliation');
  return first.proof;
}

function observedState(report: ManagedHostEvidence | null, plan: ManagedRolloutObservation): ManagedSelection {
  if (!report) throw Error('No managed host evidence is available');
  if (report.ownerId !== plan.ownerId || report.ownerPid !== plan.ownerPid || report.appsDigest !== plan.appsDigest) {
    const details = describeExecutionIdentityDrift(compareExecutionIdentityEvidence(plan.identity, report.identity));
    throw Error('Serving owner or application inventory differs from the plan. ' + details);
  }
  if (report.current === plan.candidate && report.bundle.commit === plan.commit &&
    (plan.previous === plan.candidate ? report.selectionRevision === plan.selectionRevision && report.backendPid === plan.backendPid :
      report.selectionRevision === plan.selectionRevision + 1 && report.priorSelection === plan.previous && report.backendPid !== plan.backendPid)) return 'candidate';
  if (plan.previous !== plan.candidate && report.current === plan.previous) {
    if (report.selectionRevision === plan.selectionRevision && report.backendPid === plan.backendPid) return 'unchanged';
    if (report.selectionRevision === plan.selectionRevision + 2 && report.priorSelection === plan.candidate && report.backendPid !== plan.backendPid) return 'rolled-back';
  }
  throw Error('Observed kernel selection cannot be attributed to this plan');
}

export async function reconcileManagedTarget(run: ManagedCall, plan: ManagedRolloutObservation) {
  const report = await run({ operation: 'observe' });
  const state = observedState(report, plan);
  if (report!.unhealthy.length) throw Error('Application readiness did not pass: ' + report!.unhealthy.join(', '));
  return state;
}

// A failed candidate can leave the *same* selection with one revision advance.
// That shape alone is ambiguous. Only the synchronous supervisor response plus
// a fresh, stable grant within this dispatch may confirm the early return.
async function confirmEarlyReturn(run: ManagedCall, plan: ManagedRolloutObservation, before: ManagedHostEvidence,
  reply: ManagedHostEvidence): Promise<void> {
  const proof = reply.restoration;
  const hash = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  if (proof?.protocol !== 1 || proof.candidate !== plan.candidate ||
      !hash(proof.ticketSha256) || !hash(proof.recoveryTicketSha256) || proof.ticketSha256 === proof.recoveryTicketSha256 ||
      before.restoration !== undefined || observedState(reply, plan) !== 'unchanged' || !isDeepStrictEqual(reply.unhealthy, []) ||
      !isDeepStrictEqual(before.guardian, reply.guardian) || !isDeepStrictEqual(before.bundle, reply.bundle) ||
      !isDeepStrictEqual(before.admission, reply.admission) || before.priorSelection !== reply.priorSelection)
    throw Error('No matching supervisor confirmation for the attempted replacement');
  const restored = await run({ operation: 'observe' });
  if (!restored || restored.restoration !== undefined || restored.current !== plan.previous ||
      restored.selectionRevision !== plan.selectionRevision + 1 || restored.priorSelection !== before.priorSelection ||
      restored.ownerId !== plan.ownerId || restored.ownerPid !== plan.ownerPid ||
      restored.appsDigest !== plan.appsDigest || restored.backendPid === plan.backendPid || !isDeepStrictEqual(restored.unhealthy, []) ||
      !before.guardian || !Number.isSafeInteger(before.guardian.pid) || before.guardian.pid < 1 || !hash(before.guardian.artifact) ||
      new Set([before.guardian.pid, plan.ownerPid, plan.backendPid, restored.backendPid]).size !== 4 ||
      !isDeepStrictEqual(restored.guardian, before.guardian))
    throw Error('The native selection or running applications do not confirm restoration');

  assertBackendHandoffAdmission(before.admission);
  assertBackendHandoffAdmission(restored.admission);
  const previous = before.admission.backend.controller, next = restored.admission.backend.controller;
  if (!isDeepStrictEqual(before.admission.backend, plan.admission.backend) ||
      !isDeepStrictEqual(before.admission.configuration, plan.admission.configuration) ||
      !isDeepStrictEqual(restored.admission.configuration, plan.admission.configuration) ||
      restored.admission.backups.length || restored.admission.backend.pid !== restored.backendPid ||
      next.ownerId !== plan.ownerId || next.controllerId === previous.controllerId ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(next.controllerId) ||
      ![1, 2].includes(next.epoch - previous.epoch))
    throw Error('The previous controller configuration and fresh grant are unconfirmed');

  const { managed, applicationRuntime } = before.bundle;
  assertResidentApplicationRuntime(applicationRuntime);
  const execution = applicationRuntime.execution!;
  if (!managed || managed.platform !== 'linux' || managed.backendArtifact !== plan.previous || managed.backendPid !== plan.backendPid ||
      managed.ownerId !== plan.ownerId || managed.ownerPid !== plan.ownerPid || !hash(managed.ownerArtifact) ||
      !execution.lifetime || execution.ownerId !== plan.ownerId || execution.pid !== plan.ownerPid || execution.epoch !== previous.epoch ||
      !isDeepStrictEqual(restored.bundle, { ...before.bundle, managed: { ...managed, backendPid: restored.backendPid },
        applicationRuntime: { ...applicationRuntime, execution: { ...execution, epoch: next.epoch } } }))
    throw Error('The restored backend or resident owner differs from the original installation');
  if (!isDeepStrictEqual(restored, await run({ operation: 'observe' })))
    throw Error('The restored controller changed during verification');
}

export async function activateManagedTarget(run: ManagedCall, plan: ManagedRolloutObservation, beforeDispatch?: () => Promise<void>): Promise<void> {
  const before = await run({ operation: 'observe' });
  const starting = observedState(before, plan);
  if (before!.unhealthy.length) throw new ManagedRolloutFailure('Application readiness did not pass before dispatch: ' + before!.unhealthy.join(', '), starting === 'unchanged' ? 'unchanged' : 'uncertain');
  if (starting === 'candidate') return;
  if (starting === 'rolled-back') throw new ManagedRolloutFailure('This rollout was already reversed', 'rolled-back');
  // Diagnostics stay in the receipt. Only the original fence travels over SSH.
  const expected = { ...plan };
  delete expected.identity;
  // Qualifying, taking the host lease and observing its owner do not switch a runtime.
  // Commit the controller's dispatch intent only at the boundary of the first native switch.
  await beforeDispatch?.();
  let early: ManagedHostEvidence;
  try {
    const reply = await run({ operation: 'switch', expected, from: plan.previous, to: plan.candidate, revision: plan.selectionRevision, pid: plan.backendPid });
    if (reply?.restoration === undefined) {
      if (await reconcileManagedTarget(run, plan) !== 'candidate') throw Error('Candidate handoff was not confirmed');
      return;
    }
    early = reply;
  } catch (failure) {
    let result: 'unchanged' | 'rolled-back';
    try {
      const current = await run({ operation: 'observe' });
      const selected = observedState(current, plan);
      if (selected === 'candidate') {
        if (!current!.unhealthy.length) return;
        await run({ operation: 'switch', expected, from: plan.candidate, to: plan.previous, revision: current!.selectionRevision, pid: current!.backendPid });
        if (await reconcileManagedTarget(run, plan) !== 'rolled-back') throw Error('Rollback was not confirmed', { cause: failure });
        result = 'rolled-back';
      } else result = selected;
    } catch (err) {
      throw new ManagedRolloutFailure('Kernel handoff requires reconciliation: ' + (err as Error).message, 'uncertain', { cause: new AggregateError([failure, err]) });
    }
    throw new ManagedRolloutFailure('Kernel handoff failed (' + result + '): ' + (failure as Error).message, result, { cause: failure });
  }
  try {
    await confirmEarlyReturn(run, plan, before!, early);
  } catch (cause) {
    throw new ManagedRolloutFailure('Early restoration requires reconciliation', 'uncertain', { cause });
  }
  throw new ManagedRolloutFailure('Candidate failed before selection. The previous backend was restored and verified.', 'rolled-back');
}
