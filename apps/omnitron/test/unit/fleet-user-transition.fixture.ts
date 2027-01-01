import { afterEach, expect, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runFleetUserTransition } from '../../src/services/fleet-user-transition.js';
import { stageFenceRecipient } from '../../src/services/legacy-stage-fence.js';
import { userPairBinding, userPairInvocation, userPairPurpose, userPairTimeout } from '../../src/services/user-pair-binding.js';
import { userPairMaintenanceReview } from '../../src/services/user-pair-maintenance-schema.js';

const dirs: string[] = [];
export const sha = (s: string) => createHash('sha256').update(s).digest('hex');
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true });
});

export function maintenanceBinding(home = '/example/home', nodeId: string = randomUUID(), holdReview = sha('probe')) {
  const now = Date.now();
  const startedAt = new Date(now - 600_000).toISOString();
  const target = { registrationId: nodeId, host: 'example.invalid', username: 'root', expectedHostFingerprint: 'SHA256:' + 'a'.repeat(43) };
  const recipient = stageFenceRecipient(target);
  const grant = {
    scope: 'user', activationAuthorized: true, receiverArtifact: sha('receiver'), qualification: sha('qualification'),
    machineIdSha256: sha('machine'), account: { uid: 1001, gid: 1001, homeSha256: sha(home) }, recipient,
    maintenance: { protocol: 1 as const, bootId: randomUUID(), notBefore: now - 5_000, expiresAt: now + 3_000_000,
      sites: [{ project: 'sample', stack: 'deployed', prefix: 'sample-test', db: 11, holdReview,
        gateway: { id: sha('gateway'), startedAt }, redis: { id: sha('redis'), startedAt } }] },
    request: { owner: sha('a'), guardian: sha('a'), backend: sha('b'), target: sha('b'), hostReview: sha('site'), revision: 6 },
    intent: { ownerId: randomUUID(), epoch: 5, ownerPid: 71, guardianPid: 72, backendPid: 73,
      action: 'apply', commandId: sha('apply'), hostReview: sha('site'), review: sha('resident'), coldReview: sha('cold') },
  };
  return userPairBinding.parse({ ...grant, maintenanceReview: userPairMaintenanceReview(grant) });
}

export function setup() {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'user-pair-'));
  dirs.push(home);
  fs.mkdirSync(path.join(home, 'user-pair-transitions'), { mode: 0o700 });
  const target = { registrationId: randomUUID(), host: 'example.invalid', username: 'root', expectedHostFingerprint: 'SHA256:' + 'a'.repeat(43) };
  const grant = maintenanceBinding(home, target.registrationId);
  const recipient = grant.recipient;
  const input = { operation: 'execute', commandId: grant.intent.commandId } as const;
  const result = { action: 'apply' as const, commandId: input.commandId, review: grant.intent.review, coldReview: grant.intent.coldReview,
    generation: { ownerId: randomUUID(), epoch: 7, ownerPid: 81, guardianPid: 82, backendPid: 83 } };
  const authority = { approved: vi.fn(async () => grant), confirm: vi.fn(async () => recipient),
    resolve: vi.fn(async () => target), audit: vi.fn(async () => {}) };
  let active = false, purpose = '';
  const channel = {
    admitMaintenanceRuntime: vi.fn(async () => {}), confirmLease: vi.fn(async () => { expect(active).toBe(true); }),
    async underLease<T>(_target: unknown, description: string, work: () => Promise<T>, _kernel?: unknown, renew?: () => Promise<void>) {
      active = true;
      purpose = description;
      try { await renew!(); return await work(); } finally { active = false; }
    },
    readReceiverOutput: vi.fn(async (_target: unknown, command: string, timeout: number) => {
      expect(active).toBe(true);
      const match = command.match(/ service user-pair (execute|observe) --command-id (\w+) --nonce ([a-f0-9-]+)$/)!;
      const invocation = userPairInvocation.parse({ operation: match[1], commandId: match[2], nonce: match[3] });
      expect(purpose).toBe(userPairPurpose(invocation, grant));
      expect(timeout).toBe(userPairTimeout(invocation));
      return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, data: { data: result, nonce: invocation.nonce } }) };
    }),
  };
  const run = (operation: 'execute' | 'observe' = 'execute') =>
    runFleetUserTransition({ ...input, operation }, authority, channel, home);
  return { grant, result, run, authority, target, channel, home, input };
}
