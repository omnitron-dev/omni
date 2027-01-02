import { OWNER_SYSTEMD_UNIT, SYSTEMD_UNIT } from '../commands/service-units.js';
import { isDeepStrictEqual } from 'node:util';
import { shellEscape } from '../shared/shell-escape.js';
import type { StageFenceRecipient } from '../shared/dto/nodes.js';
import type { DeployTarget, RemoteDeployer } from './remote-deployer.service.js';
import { stageFenceRecipient } from './legacy-stage-fence.js';
import { initialNodePackage } from './fleet-receiver-inputs.js';
import { bootstrapReceiver, type ReceiverStep } from './receiver-bootstrap.js';
import { InitialHostError, prepareInitialHost } from './initial-node-host.js';
import { InitialPairError, installInitialPair } from './initial-node-pair.js';
import { InitialInstallationIssue, type InitialProgress, type TransferProgress } from './initial-node-journal.js';

type Authority = {
  confirm(id: string): Promise<StageFenceRecipient>;
  resolve(id: string): Promise<DeployTarget>;
};
type Channel = Pick<RemoteDeployer, 'underLease' | 'readReceiverOutput' | 'uploadToNode' | 'inspectInstalledBundle'>;
type Request = { id: string; commit: string; target: StageFenceRecipient };
const clean = ['/usr/bin/env', '-i', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin', 'HOME=/root', 'LC_ALL=C'];

/** One registration, one Xec SSH transport, one renewable deployment lease.
 * No executable, URL, account, path, archive, or shell input comes from the browser. */
export async function installNode({ id, commit, target }: Request, authority: Authority, channel: Channel,
  report: InitialProgress, transfer: TransferProgress) {
  const check = async () => {
    if (!isDeepStrictEqual(await authority.confirm(target.nodeId), target))
      throw new InitialInstallationIssue('The administrator or registered node changed during installation.');
  };
  await check();
  const machine = await authority.resolve(target.nodeId);
  if (machine.username !== 'root' || !isDeepStrictEqual(stageFenceRecipient(machine), target))
    throw new InitialInstallationIssue('The registered administrator endpoint changed. Check the node registration.');
  const { archive, binary, descriptor } = await initialNodePackage(commit).catch(() => {
    throw new InitialInstallationIssue('No verified Linux distribution matches this controller. Check the release catalog.', true);
  });
  const { entry, tree } = descriptor;
  await check();
  return channel.underLease(machine, 'first installation ' + id, async () => {
    const run = async (args: string[], timeout = 300_000) => {
      if (!args[0]?.startsWith('/') || args.some(arg => /[\0\r\n]/.test(arg))) throw Error('Invalid command argument');
      await check();
      const reply = await channel.readReceiverOutput(machine, args.map(shellEscape).join(' '), timeout);
      await check();
      return reply;
    };
    const exec = async (args: string[], timeout?: number) => {
      const reply = await run(args, timeout);
      if (reply.code !== 0) throw Object.assign(Error('Node command not confirmed'), { exitCode: reply.code });
      return reply.stdout;
    };
    let message = 'Could not verify the clean server.';
    let step: ReceiverStep | undefined;
    let preparing = false;
    try {
      if (await exec([...clean, '/usr/bin/uname', '-sm']) !== 'Linux x86_64\n')
        throw new InitialInstallationIssue('The current distribution requires Linux x86-64.');
      const site = await prepareInitialHost({ exec, phase: async phase => {
        await report(phase, entry.artifact);
        preparing = true;
      } }, entry.bytes + 4 * (tree.bytes + (tree.entries + 2) * 4096) + 1024 ** 2);
      if (site.arch !== entry.arch) throw Error('Inconsistent host architecture');
      await report('transferring');
      message = 'The controller could not confirm the Linux runtime transfer.';
      await bootstrapReceiver('install', id, descriptor, {
        step(value) {
          step = value;
          // Only expose fixed milestones. Keep receiver paths and output private.
          switch (value) {
            case 'host platform': transfer('capacity'); break;
            case 'verifier transfer': transfer('verifier'); break;
            case 'archive transfer': transfer('archive'); break;
            case 'archive extraction': transfer('extract'); break;
            case 'source tree': transfer('source'); break;
            case 'passive install': transfer('stage'); break;
            case 'installed directories': transfer('verify'); break;
            default: break; // Intermediate receiver checks keep the current public milestone.
          }
        },
        begin() { /* The journal and audit have both accepted transferring. */ },
        run,
        upload: async (file, destination) => {
          await check();
          await channel.uploadToNode(machine, file === 'binary' ? binary : archive, destination);
          await check();
        },
      });
      step = undefined;
      transfer('copy');
      // The independent administrative copy is never selected as a service runtime.
      // Copy into a fresh inaccessible directory, then grant the service account
      // access only to its copy. Do not follow links when changing ownership.
      const rootRuntime = '/root/.omnitron-maintenance/runtime/releases/' + entry.artifact;
      const stage = '/opt/omnitron/first-' + id;
      const userRuntime = stage + '/source';
      message = 'Could not prepare the independent service runtime.';
      await exec([...clean, '/usr/bin/mkdir', '-m', '0700', '--', stage]);
      await exec([...clean, '/usr/bin/cp', '-a', '--', rootRuntime, userRuntime]);
      await exec([...clean, '/usr/bin/chown', '-hR', '--', site.account + ':', userRuntime]);
      await exec([...clean, '/usr/bin/chmod', '0711', '--', stage]);
      const roles = await installInitialPair({ ...site, rootRuntime, userRuntime, artifact: entry.artifact, commit },
        { exec, phase: report });
      // Enrol the account exactly as the managed rollout reader expects. The
      // administrator runs its private verified Node. The reader drops
      // privileges before entering the instance or loading service code.
      message = 'The services started but the controller could not verify future updates.';
      const login = '/root/.omnitron', instance = site.home + '/.omnitron';
      await exec([...clean, '/usr/bin/mkdir', '-p', '-m', '0700', '--', login]);
      await exec([...clean, '/usr/bin/mkdir', '-m', '0700', '--', login + '/bin']);
      await exec([...clean, '/usr/bin/ln', '-sT', '--', rootRuntime + '/node', login + '/bin/node']);
      await exec([...clean, '/usr/bin/ln', '-sT', '--', instance + '/config.json', login + '/config.json']);
      await check();
      const installed = await channel.inspectInstalledBundle(machine);
      await check();
      const managed = installed.managed;
      if (installed.commit !== commit || !managed || managed.applicationAccount?.instanceHome !== instance ||
          managed.backendArtifact !== entry.artifact || managed.ownerArtifact !== entry.artifact ||
          managed.ownerPid !== roles.ownerPid || managed.backendPid !== roles.backendPid)
        throw Error('The management channel observed a different instance');
      // Registration deliberately starts disabled. Arm reboot only after both
      // independent readiness checks, and verify the running generation again.
      message = 'The runtime started but startup on reboot is unconfirmed.';
      const units = [OWNER_SYSTEMD_UNIT, SYSTEMD_UNIT];
      const system = [...clean, '/usr/bin/systemctl', '--system', '--no-ask-password', '--no-pager'];
      await exec([...system, 'enable', ...units], 60_000);
      if (await exec([...system, 'is-enabled', ...units]) !== 'enabled\nenabled\n') throw Error('Boot registration changed');
      for (const [unit, pid] of [[OWNER_SYSTEMD_UNIT, roles.ownerPid], [SYSTEMD_UNIT, roles.guardianPid]] as const) {
        if (await exec([...system, 'show', '--value', '--property=MainPID', unit]) !== pid + '\n')
          throw Error('Service generation changed');
      }
      message = 'The services started but removal of their temporary files is unconfirmed.';
      await exec([...clean, '/usr/bin/chmod', '0700', '--', stage]);
      // Retain the original verifier for later receiver upgrades.
      const inbox = '/root/.omnitron-receiver-' + id;
      await exec([...clean, '/usr/bin/find', stage, inbox + '/source', inbox + '/runtime.tgz', '-xdev', '-depth', '-delete']);
      return roles;
    } catch (error) {
      if (error instanceof InitialInstallationIssue) throw error;
      if (error instanceof InitialHostError || error instanceof InitialPairError)
        throw new InitialInstallationIssue(error.message, !preparing);
      throw new InitialInstallationIssue(step ? 'Installation stopped at ' + step + '. Check the original installation.' : message);
    }
  }, undefined, check);
}
