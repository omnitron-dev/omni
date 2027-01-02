import { isDeepStrictEqual as same } from 'node:util';
import { fleetTransitionTiming } from '../shared/fleet-transition-timing.js';
import { retentionPurpose, type RetentionReview, type RuntimeRetention } from '../shared/runtime-retention.js';
import type { DeployTarget, RemoteDeployer } from './remote-deployer.service.js';

export interface RetentionAuthority {
  retention?(target: DeployTarget, review: RetentionReview): RuntimeRetention;
  reportRetention?(review: RuntimeRetention, outcome: 'requested' | 'retired' | 'unconfirmed'): Promise<void>;
}

// A separate, short-lived grant. A cleanup refusal or a lost reply must not
// change the preceding acceptance or trigger another publication/retirement.
export async function retireAfterAcceptance(authority: RetentionAuthority,
  deployer: Pick<RemoteDeployer, 'underLease' | 'confirmLease'>, target: DeployTarget,
  review: RetentionReview, confirm: () => Promise<void>,
  issue: (hex: string, timeout: number, recheck: () => Promise<void>) => Promise<{ stdout: string; code: number }>) {
  if (!authority.retention || !authority.reportRetention) return;
  const { retention, reportRetention } = authority;
  let requested: RuntimeRetention | undefined;
  try {
    // The common no-op must not even re-open the operator bundle.
    const original = retention(target, review);
    const purpose = retentionPurpose(original);
    const recheck = async () => {
      await confirm();
      if (!same(retention(target, review), original)) throw Error('Changed rollout history');
    };
    await recheck();
    await deployer.underLease(target, purpose, async () => {
      await reportRetention(original, 'requested');
      requested = original;
      await recheck();
      await deployer.confirmLease(target, 'check accepted runtime history');
      const reply = await issue(Buffer.from(JSON.stringify(original)).toString('hex'), fleetTransitionTiming.inspection, recheck);
      await deployer.confirmLease(target, 'confirm runtime retirement');
      await confirm();
      if (reply.code !== 0 || Buffer.byteLength(reply.stdout) > 4096 ||
          !same(JSON.parse(reply.stdout), { ok: true, data: { retired: original.before.previous } }))
        throw Error('Unconfirmed runtime retirement');
      await reportRetention(original, 'retired');
    }, undefined, recheck);
  } catch {
    if (requested) await reportRetention(requested, 'unconfirmed').catch(() => {});
  }
}
