import { isDeepStrictEqual as same } from 'node:util';
import { tsImport } from 'tsx/esm/api';
const { userHoldOrigin, userHoldInput, userHoldBytes, userHoldReply, userHoldReview, userHoldBaseline } =
  await tsImport('../../apps/omnitron/src/services/user-pair-hold-schema.ts', import.meta.url);
const { userPairMaintenanceReview } =
  await tsImport('../../apps/omnitron/src/services/user-pair-maintenance-schema.ts', import.meta.url);
import { fleetTransitionTiming } from '../../apps/omnitron/src/shared/fleet-transition-timing.ts';
import { interrupted } from './auto.js';

// invoke(action, argv) runs the registered controller's --json CLI and
// returns envelope.data. An old controller cannot mistake these for on/off.
// The journal owns the durable plan and atomically claims each dispatch.
function originOf({ requestId, binding, project, stack, runtimeScope }) {
  const { recipient, account, machineIdSha256, qualification, receiverArtifact, request } = binding;
  return userHoldOrigin.parse({ requestId, recipient, account, machineIdSha256, qualification, receiverArtifact,
    request: { owner: request.owner, target: request.target }, remote: { project, stack }, runtime: runtimeScope });
}

function checked(value) {
  const origin = userHoldOrigin.parse(value.origin);
  const baseline = userHoldBaseline.parse(value.baseline);
  const review = userHoldReview(origin, baseline);
  const plan = { schema: 1, kind: 'user-maintenance', origin, baseline, review };
  if (!same(value, plan) || origin.runtime.project !== baseline.site.project || origin.runtime.stack !== baseline.site.stack)
    throw Error('User gateway maintenance plan changed');
  return plan;
}

async function read(invoke, operation, { origin, review }, holdReview) {
  const { project, stack } = origin.remote;
  const input = userHoldInput.parse({ operation, origin, ...(review && { review }), ...(holdReview && { holdReview }) });
  const result = await invoke(operation, ['stack', 'maintenance', project, stack, operation, '--user-hold', userHoldBytes(input)]);
  const observed = userHoldReply.parse(result?.userHold);
  const { baseline, state, maintenance } = observed;
  const held = state === 'held';
  if (observed.review !== userHoldReview(origin, baseline) || review && review !== observed.review ||
      result.active !== held || result.reason !== (held ? 'deploy' : null) || result.notice !== null ||
      result.where !== project + '/' + stack || (operation === 'review') !== (state === 'ready') ||
      operation === 'hold' && !held || operation === 'release' && state !== 'released' ||
      maintenance && (maintenance.bootId !== baseline.bootId || !same(maintenance.sites[0],
        { ...baseline.site, holdReview: holdReview ?? maintenance.sites[0].holdReview })))
    throw Error('Inconsistent reviewed gateway maintenance response');
  return observed;
}

export async function planUserHold(options) {
  const origin = originOf(options);
  const { baseline, review } = await read(options.invoke, 'review', { origin });
  return verifyUserHoldPlan(options, { schema: 1, kind: 'user-maintenance', origin, baseline, review });
}

export function verifyUserHoldPlan(options, value) {
  const plan = checked(value);
  if (!same(plan.origin, originOf(options))) throw Error('The saved gateway belongs to a different deployment');
  const resources = options.resources;
  const { prefix, gateway, redis } = plan.baseline.site;
  const pinned = [{ name: prefix + '-gateway', id: gateway.id }, { name: prefix + '-redis', id: redis.id }];
  if (!Array.isArray(resources) || new Set(resources.map(r => r.id)).size !== resources.length ||
      new Set(resources.map(r => r.name)).size !== resources.length ||
      !pinned.every(p => resources.some(r => same(p, r))) ||
      resources.some(r => r.name.endsWith('-gateway') && r.id !== gateway.id))
    throw Error('The reviewed resources do not cover this gateway');
  return plan;
}

async function intent(claim, plan, operation, create = false) {
  const result = await claim({ schema: 1, kind: plan.kind, requestId: plan.origin.requestId, review: plan.review, operation }, create);
  if (create ? result !== 'new' : !['existing', 'absent'].includes(result))
    throw Error('Unknown or conflicting user gateway maintenance intent');
  return result;
}

async function issue({ invoke, claim }, plan, operation, holdReview) {
  await intent(claim, plan, operation, true);
  try { return await read(invoke, operation, plan, holdReview); }
  catch (error) {
    if (!interrupted(error)) throw error;
    // The host recorded the exact new hold before it asked Redis. Only a
    // separate read-only observation on that machine can resolve this reply.
    return undefined;
  }
}

async function proof({ invoke, claim }, plan, state, maintenance) {
  if (await intent(claim, plan, 'hold') !== 'existing' ||
      await intent(claim, plan, 'release') !== (state === 'held' ? 'absent' : 'existing'))
    throw Error('Unexpected user gateway dispatch history');
  const observed = await read(invoke, 'verify', plan);
  if (observed.state !== state || !same(observed.baseline, plan.baseline) ||
      maintenance && !same(observed.maintenance, maintenance) ||
      state === 'held' && (observed.maintenance.notBefore > Date.now() || observed.maintenance.expiresAt <= Date.now()))
    throw Error('The current gateway cannot confirm this exact hold');
  return observed.maintenance;
}

export async function holdUserMaintenance(options) {
  const plan = checked(options.plan);
  if (await intent(options.claim, plan, 'release') !== 'absent') throw Error('A gateway release was already requested');
  const issued = await intent(options.claim, plan, 'hold') === 'absent' ? await issue(options, plan, 'hold') : undefined;
  const maintenance = await proof(options, plan, 'held', issued?.maintenance);
  if (maintenance.expiresAt - Date.now() < fleetTransitionTiming.operator)
    throw Error('Insufficient user maintenance window for dispatch');
  // Preparation obtains the resident and cold reviews after this hold.
  // Only a complete lifecycle binding can acquire maintenanceReview.
  const binding = options.binding;
  return { maintenance, ...(binding?.intent && { maintenanceReview: userPairMaintenanceReview({ ...binding, maintenance }) }) };
}

export async function confirmUserMaintenance(options) {
  if (!options.maintenance) throw Error('Missing saved user maintenance receipt');
  await proof(options, checked(options.plan), 'held', options.maintenance);
}

export async function releaseUserMaintenance(options) {
  const { maintenance, claim, verifyReady } = options;
  const plan = checked(options.plan);
  if (!maintenance) throw Error('Missing exact user gateway hold');
  if (await intent(claim, plan, 'release') === 'absent') {
    await proof(options, plan, 'held', maintenance);
    if (await verifyReady() !== true) throw Error('Application recovery is unconfirmed');
    await proof(options, plan, 'held', maintenance);
    const issued = await issue(options, plan, 'release', maintenance.sites[0].holdReview);
    if (issued && !same(issued.maintenance, maintenance)) throw Error('Different confirmed gateway release');
  }
  await proof(options, plan, 'released', maintenance);
  return { review: plan.review, released: true };
}
