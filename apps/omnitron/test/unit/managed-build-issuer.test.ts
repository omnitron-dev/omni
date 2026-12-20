import { expect, it, vi } from 'vitest';
import { managedIssuerBundle } from '../fixtures/managed-issuer.js';
import type { InstalledBundle } from '../../src/services/host-upgrade.js';
import { managedBuildIssuer } from '../../src/services/managed-build-issuer.js';
import { managedApplicationCommand } from '../../src/services/managed-rollout.js';
import { ProjectService } from '../../src/services/project.service.js';
import { deploymentBuildArgs } from '../../src/services/deployment-build-pipeline.js';

const source = { project: 'sample', stack: 'remote', nodeId: 'issuer', projectCommit: 'a'.repeat(40), omniCommit: 'b'.repeat(40) };
const home = '/home/builder/.omnitron';

it('inspects only the pinned registration using the original SSH port and credentials', async () => {
  const bundle = managedIssuerBundle();
  const inspectInstalledBundle = vi.fn(async () => bundle);
  const projects = Object.assign(Object.create(ProjectService.prototype), { deployer: { inspectInstalledBundle } }) as ProjectService;
  const ssh = { host: 'builder.invalid', username: 'builder', port: 2222, password: 'fixture-only' };
  await expect(projects.inspectPipelineIssuer('issuer', 9700, ssh)).rejects.toThrow(/pinned/);
  expect(inspectInstalledBundle).not.toHaveBeenCalled();
  const expectedHostFingerprint = 'SHA256:' + 'A'.repeat(43);
  expect(await projects.inspectPipelineIssuer('issuer', 9700, { ...ssh, expectedHostFingerprint })).toBe(bundle);
  expect(inspectInstalledBundle).toHaveBeenCalledExactlyOnceWith({ host: ssh.host, username: ssh.username, password: ssh.password,
    expectedHostFingerprint, sshPort: 2222, daemonPort: 9700, registrationId: 'issuer' });
});

it('delegates the exact installed CLI through the Fleet account guard, never running it as the administrator', () => {
  const bundle = managedIssuerBundle();
  const account = { uid: 1012, gid: 1023, instanceHome: home };
  const delegated = { ...bundle, managed: { ...bundle.managed, applicationAccount: account } };
  const issuer = managedBuildIssuer(delegated, 9700);
  expect(issuer.digest).not.toBe(managedBuildIssuer(bundle, 9700).digest);
  expect(issuer.command(source)).toEqual({ command: managedApplicationCommand(account, {
    artifact: bundle.managed.backendArtifact, args: [bundle.root + '/dist/cli/omnitron.js', ...deploymentBuildArgs(source)],
  }), shell: false });
  expect(() => issuer.command({ ...source, project: 'invalid/name' })).toThrow();
});

it('pins the backend process and the birth and controller generation of the resident owner', () => {
  const bundle = managedIssuerBundle();
  const digest = () => managedBuildIssuer(bundle, 9700).digest;
  const observations = [digest()];
  bundle.managed.backendPid++;
  observations.push(digest());
  bundle.applicationRuntime.execution.epoch++;
  observations.push(digest());
  bundle.applicationRuntime.execution.lifetime = 'linux:other:12345';
  observations.push(digest());
  expect(new Set(observations).size).toBe(4);
});

it.each<[string, (bundle: InstalledBundle) => void]>([
  ['unmanaged issuer', bundle => { delete bundle.managed; }],
  ['missing process birth', bundle => { delete bundle.applicationRuntime!.execution!.lifetime; }],
  ['foreign owner', bundle => { bundle.managed!.ownerId = 'another-owner'; }],
  ['unsettled backend', bundle => { bundle.managed!.backendPid = 0; }],
  ['unverified backend root', bundle => { bundle.root = '/opt/omnitron/current'; }],
  ['relative installation', bundle => { bundle.root = bundle.root.slice(1); }],
  ['other owner instance', bundle => { bundle.applicationRuntime!.root = '/another' + bundle.applicationRuntime!.root; }],
  ['other executable', bundle => { bundle.applicationRuntime!.executable = '/usr/bin/node'; }],
  ['other service instance', bundle => { bundle.managed!.applicationAccount = { uid: 1, gid: 1, instanceHome: '/other/.omnitron' }; }],
  ['invalid delegation', bundle => { bundle.managed!.applicationAccount = { uid: 0, gid: 1, instanceHome: home }; }],
])('refuses %s before dispatch', (_reason, alter) => {
  const bundle = managedIssuerBundle();
  alter(bundle);
  expect(() => managedBuildIssuer(bundle, 9700)).toThrow();
});
