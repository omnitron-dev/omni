import '@xec-sh/cli/globals';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { describePlan, savePlanDescriptor } from '../../../../.xec/host-update/operator.js';
import { parsePairPlan } from '../../src/commands/systemd-pair-plan.js';
import { bootstrapReceiver } from '../../src/services/receiver-bootstrap.js';

interface Delivery {
  base: string;
  tmp: string;
  receiver: string;
  receiverDigest: string;
  descriptor: Parameters<typeof bootstrapReceiver>[2];
  binary: string;
  archive: string;
  confirmReceiver: (directory: string) => Promise<void>;
  site: { account: string; instance: string; state: string };
  plan: unknown;
  hostReview: string;
  operatorReview: string;
}

export interface DeliveredOperator {
  planFile: string;
  node: string;
  cli: string;
  inspect(units: 'original' | 'target'): Promise<void>;
}

const digest = /^[a-f0-9]{64}$/;
const systemPath = 'PATH=/usr/sbin:/usr/bin:/sbin:/bin';
const inboxRoot = '/var/lib/omnitron-system-inbox';

async function assertGuest({ base, tmp, receiver, site }: Delivery) {
  const env = process.env;
  assert(process.platform === 'linux' && process.arch === 'x64' && process.getuid?.() && process.geteuid?.() === process.getuid() &&
    env['CI'] === 'true' && env['GITHUB_ACTIONS'] === 'true' && env['RUNNER_ENVIRONMENT'] === 'github-hosted' &&
    env['GITHUB_REPOSITORY'] === 'omnitron-dev/omni' && env['GITHUB_REF'] === 'refs/heads/main' &&
    env['GITHUB_WORKFLOW'] === 'Qualify an isolated system service transition' && /^\d+$/.test(env['GITHUB_RUN_ID'] ?? ''),
  'Disposable GitHub-hosted transition job required');
  assert.equal((await fs.readFile('/proc/1/comm', 'utf8')).trim(), 'systemd');
  assert.match(site.account, /^omniqa[a-f0-9]{8}$/);
  assert.equal(site.instance, '/var/lib/' + site.account + '/.omnitron');
  assert.equal(site.state, site.instance);
  assert.equal(tmp, env['RUNNER_TEMP']);
  assert.equal(await fs.realpath(tmp), tmp);
  assert.equal(base, '/var/lib/omnitron-transition');
  await assert.rejects(fs.lstat('/var/lib/omnitron-system-delivery'), { code: 'ENOENT' });
  await assert.rejects(fs.lstat(inboxRoot), { code: 'ENOENT' });
  assert(receiver.startsWith(base + '/'));
  for (const file of [base, receiver, receiver + '/node', receiver + '/packages/0/dist/cli/omnitron.js']) {
    assert.equal(await fs.realpath(file), file);
    const stat = await fs.lstat(file);
    assert(stat.uid === 0 && !(stat.mode & 0o022) && (file === base || file === receiver ? stat.isDirectory() : stat.isFile()));
  }
}

async function hostFingerprint() {
  for (const type of ['ed25519', 'rsa', 'ecdsa']) {
    const file = '/etc/ssh/ssh_host_' + type + '_key.pub';
    const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!stat) continue;
    assert(stat.isFile() && stat.uid === 0 && !(stat.mode & 0o022) && stat.size < 16_384);
    const [, encoded] = (await fs.readFile(file, 'utf8')).trim().split(/\s+/);
    assert(encoded && /^[A-Za-z0-9+/]+={0,2}$/.test(encoded));
    const blob = Buffer.from(encoded, 'base64');
    assert.equal(blob.toString('base64'), encoded);
    return 'SHA256:' + createHash('sha256').update(blob).digest('base64').replace(/=+$/, '');
  }
  return null;
}

/** Only the checked raw plan leaves the passive delivery path for the subsequent cold rehearsal. */
export async function exerciseDelivery(inputs: Delivery): Promise<DeliveredOperator> {
  await assertGuest(inputs);
  const { tmp, receiver, receiverDigest, site, plan, hostReview, operatorReview } = inputs;
  const binding = parsePairPlan(plan, hostReview);
  assert(binding.previousBackend);
  assert.match(operatorReview, digest);
  const source = path.join(tmp, 'delivery-source');
  const stage = await fs.mkdtemp(path.join(tmp, 'delivery-plan-'));
  const host = path.join(stage, 'host.json');
  await fs.writeFile(host, JSON.stringify(plan, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  // The fixture's observer has just rechecked all live generations and stack previews.
  const delivery = await describePlan(host, { plan, digest: hostReview, mode: 'rechecked' }, source, operatorReview);
  await savePlanDescriptor(path.join(stage, 'plan.json'), delivery);
  assert.match(delivery.sha256, digest);

  const sudo = (args: string[]) => $.execute({ command: '/usr/bin/sudo', args: ['-n', ...args],
    shell: false, adapter: 'local', timeout: 600_000, nothrow: true, envMode: 'replace', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } });
  const root = async (command: string, ...args: string[]) => {
    const reply = await sudo(['--', command, ...args]);
    assert.equal(reply.exitCode, 0, 'Isolated delivery fixture failed at ' + command);
    return reply.stdout.trim();
  };
  // Exercise Fleet's actual sequence with a local argv adapter inside the
  // disposable VM. Reconcile the installation without a second upload.
  const maintenance = '/root/.omnitron-maintenance';
  assert.match(receiverDigest, digest);
  const admin = ['-i', 'PATH=/usr/bin:/bin', 'LC_ALL=C', 'OMNITRON_HOME=' + maintenance];
  const adminCli = (runtime: string) => [...admin, runtime + '/node', runtime + '/packages/0/dist/cli/omnitron.js', '--json'];
  const installedReceiver = maintenance + '/runtime/releases/' + receiverDigest;
  await inputs.confirmReceiver(receiver);
  const receiverId = randomUUID();
  const sent: string[] = [];
  let started = false;
  const channel: Parameters<typeof bootstrapReceiver>[3] = {
    begin() { assert.equal(started, false); started = true; },
    async run(args) {
      const reply = await sudo(['--', ...args]);
      assert(reply.ok && reply.exitCode === 0 && !reply.signal && !reply.aborted && !reply.stderr,
        'Receiver confirmation failed at ' + args[4]);
      return { stdout: reply.stdout, stderr: reply.stderr, code: reply.exitCode };
    },
    async upload(file, destination) {
      assert(started && !sent.includes(file));
      await root('/usr/bin/install', '-m', '0600', '--', inputs[file], destination);
      sent.push(file);
    },
  };
  assert.equal(inputs.descriptor.entry.artifact, receiverDigest);
  await bootstrapReceiver('review', receiverId, inputs.descriptor, channel);
  assert(!started && !sent.length);
  await bootstrapReceiver('install', receiverId, inputs.descriptor, channel);
  await bootstrapReceiver('inspect', receiverId, inputs.descriptor, channel);
  assert.deepEqual(sent, ['binary', 'archive']);
  await inputs.confirmReceiver(installedReceiver);
  const adminSelection = async () => {
    const response = JSON.parse(await root('/usr/bin/env', ...adminCli(installedReceiver), 'backend', 'installation'));
    assert.equal(response.ok, true);
    assert.equal(response.data.directory, maintenance + '/runtime');
    assert.equal(response.data.selection, null);
    assert.equal(response.data.activation, null);
  };
  await adminSelection();
  let fingerprint = await hostFingerprint();
  if (!fingerprint) {
    await root('/usr/bin/ssh-keygen', '-A');
    fingerprint = await hostFingerprint();
  }
  assert(fingerprint);
  const endpoint = createHash('sha256').update(randomUUID()).digest('hex');
  const invoke = (operation: string, ...args: string[]) => sudo(['--', '/usr/bin/env', ...adminCli(installedReceiver),
    'service', 'system-delivery', operation,
    '--node-id', binding.nodeId, '--fingerprint', fingerprint, '--endpoint', endpoint, '--operator-review', operatorReview,
    '--account', site.account, '--instance', site.instance, '--state', site.state, ...args]);
  const reason = (stderr: string) => {
    const line = stderr.split('\n').find(value => value.startsWith('{"ok":false,'));
    const error = line && JSON.parse(line).error;
    return typeof error === 'string' && /^[A-Za-z0-9 .,()_-]{1,180}$/.test(error) ? error : 'No structured reason';
  };
  const refuse = async (expected: string, operation: string, ...args: string[]) => {
    const reply = await invoke(operation, ...args);
    assert.notEqual(reply.exitCode, 0);
    assert.equal(reason(reply.stderr), expected);
  };
  const accept = async (operation: string, ...args: string[]) => {
    const reply = await invoke(operation, ...args);
    assert.equal(reply.exitCode, 0, 'Receiver rejected delivery ' + operation + ' — ' + reason(reply.stderr));
    const { ok, data } = JSON.parse(reply.stdout);
    assert.equal(ok, true);
    assert.equal(data.activationAuthorized, false);
    assert.match(data.review, digest);
    return data;
  };
  const { review, recipient, phase } = await accept('review');
  assert.equal(phase, 'reviewed');
  assert.equal(recipient.operatorReview, operatorReview);
  assert.equal(recipient.nodeId, binding.nodeId);
  assert.equal(recipient.sshFingerprint, fingerprint);
  assert.equal(recipient.endpointSha256, endpoint);
  assert.equal(createHash('sha256').update(JSON.stringify(recipient)).digest('hex'), review);
  const inbox = async (purpose: 'operator' | 'plan') => {
    const inboxId = randomUUID();
    const request = ['--inbox-id', inboxId, '--review', review];
    const withPlan = [...request, '--plan-review', delivery.sha256];
    const options = purpose === 'plan' ? withPlan : request;
    const expected = { phase: 'inbox-ready', activationAuthorized: false, recipient, review, inboxId,
      ...(purpose === 'plan' && { planReview: delivery.sha256 }) };
    assert.deepEqual(await accept('inbox', ...options), expected);
    const directory = path.join(inboxRoot, inboxId);
    assert.equal(await root('/usr/bin/stat', '-c', '%u:%a:%F', '--', directory), '0:700:directory');
    await refuse('Administrative inbox already issued. Inspect the original request', 'inbox', ...options);
    await refuse('Administrative inbox binding changed', 'inbox-status', ...(purpose === 'plan' ? request : withPlan));
    assert.deepEqual(await accept('inbox-status', ...options), expected);
    const from = purpose === 'plan' ? stage : source;
    const files = purpose === 'plan' ? ['plan.json', 'host.json'] :
      ['operator.json', 'NATIVE.json', 'system-transition-proof.json', 'runtime.tgz'];
    for (const file of files)
      await root('/usr/bin/install', '-m', '0600', '--', path.join(from, file), path.join(directory, file));
    assert.deepEqual(await accept('inbox-status', ...options), expected);
    return directory;
  };
  const operatorInbox = await inbox('operator');
  const wrong = (review.startsWith('0') ? '1' : '0') + review.slice(1);
  await refuse('The reviewed administrative recipient changed', 'operator', '--review', wrong, '--input', operatorInbox);
  await assert.rejects(fs.lstat('/var/lib/omnitron-system-delivery'), { code: 'ENOENT' });
  const installed = await accept('operator', '--review', review, '--input', operatorInbox);
  assert.equal(installed.phase, 'operator-verified');
  assert.equal(installed.inboxId, path.basename(operatorInbox));
  assert.deepEqual(await accept('inspect', '--review', review), installed);
  assert.equal(installed.review, review);
  assert.equal(installed.operator, delivery.descriptor.operator);
  assert.equal(installed.operatorDigest, delivery.descriptor.operatorDigest);
  assert(path.isAbsolute(installed.node) && path.isAbsolute(installed.cli));
  assert.notEqual(installed.cli, receiver + '/packages/0/dist/cli/omnitron.js');
  const duplicate = 'Delivery already exists. Inspect the original receipt';
  await refuse(duplicate, 'operator', '--review', review, '--input', operatorInbox);
  const planInbox = await inbox('plan');
  assert.notEqual(planInbox, operatorInbox);
  const receipt = ['--review', review, '--plan-review', delivery.sha256];
  const saved = await accept('plan', ...receipt, '--input', planInbox);
  await refuse(duplicate, 'plan', ...receipt, '--input', planInbox);
  const inspected = await accept('inspect', ...receipt);
  for (const record of [saved, inspected]) {
    assert.equal(record.phase, 'plan-verified');
    assert.equal(record.inboxId, path.basename(planInbox));
    assert.equal(record.review, review);
    assert.equal(record.planReview, delivery.sha256);
    assert.equal(record.planSha256, delivery.descriptor.planSha256);
    assert.equal(record.operatorDigest, installed.operatorDigest);
    assert.equal(record.node, installed.node);
    assert.equal(record.cli, installed.cli);
    assert.equal(record.hostReview, hostReview);
    assert(path.isAbsolute(record.planFile));
  }
  assert.deepEqual(inspected, saved);
  await adminSelection();
  await root('/usr/bin/cmp', '--', host, inspected.planFile);
  const home = path.dirname(site.instance);
  const help = await sudo(['-u', site.account, '--', '/usr/bin/env', '-i', '-C', home, 'HOME=' + home,
    'OMNITRON_HOME=' + site.instance, systemPath, inspected.node, inspected.cli, '--help']);
  assert.equal(help.exitCode, 0, 'The service account cannot execute the delivered operator');
  assert.match(help.stdout, /Usage: omnitron/);
  return {
    planFile: inspected.planFile, node: inspected.node, cli: inspected.cli,
    async inspect(units) {
      if (units === 'target') {
        // The new units must never pass an ordinary source-side inspection.
        await refuse('The reviewed administrative recipient changed', 'inspect', ...receipt);
        assert.deepEqual(await accept('inspect-return', ...receipt), { ...saved, phase: 'return-verified' });
      } else {
        assert.deepEqual(await accept('inspect', ...receipt), saved);
      }
    },
  };
}
