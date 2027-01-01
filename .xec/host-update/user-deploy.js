import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { tsImport } from 'tsx/esm/api';
import { parseStrict } from '../../apps/omnitron/data/operations/recovery-observations.js';
import { OMNITRON_HOME } from '../../apps/omnitron/src/config/defaults.ts';
import { archiveTiming, fleetTransitionTiming } from '../../apps/omnitron/src/shared/fleet-transition-timing.ts';
import { privateFile } from '../release/stack-auto.js';
import { saveEvidence } from '../evidence.js';
import { confirmUserMaintenance, holdUserMaintenance, planUserHold, releaseUserMaintenance, verifyUserHoldPlan }
  from './user-maintenance.js';

const { reviewedUserPair, userPairPreparationReview, userPairProposal } =
  await tsImport('../../apps/omnitron/src/commands/user-pair-preparation.ts', import.meta.url);
const { placementReply, placementReview, operatorMetadata, userDeploymentPolicy: schema } =
  await tsImport('../../apps/omnitron/src/services/user-operator-placement.ts', import.meta.url);
const { importReview } = await tsImport('../../apps/omnitron/src/services/user-pair-files.ts', import.meta.url);
const { userPairResult } = await tsImport('../../apps/omnitron/src/services/user-pair-binding.ts', import.meta.url);

const fleet = (...args) => ['fleet', 'rollout', ...args];
const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const assert = (ok, why) => { if (!ok) throw Error(why); };
async function read(file, optional = false) {
  try { await privateFile(file); }
  catch (error) { if (optional && error.code === 'ENOENT') return; throw error; }
  const stat = await fs.lstat(file);
  assert(stat.nlink === 1 && stat.size <= 1024 ** 2, 'Expected a single private deployment record');
  return parseStrict(await fs.readFile(file));
}

async function directory(dir) {
  await fs.mkdir(dir, { mode: 0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e; });
  const stat = await fs.lstat(dir);
  assert(stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0 &&
    await fs.realpath(dir) === dir, 'Use a private physical deployment directory');
}

function qualified(p, builds) {
  const source = path.join(OMNITRON_HOME, 'user-pair-operators', p.placement.qualification);
  const { op } = operatorMetadata(source, p.placement, 'source');
  const [a, c] = op.builds;
  assert((!builds || same(op.builds, builds)) && a.commit === p.sourceCommit && c.commit === p.targetCommit &&
    a.runtime === p.request.owner && c.runtime === p.request.target, 'Expected the exact rehearsed native pair');
  return op.bytes;
}

// A supplied backend release starts with Fleet. Otherwise the target
// backend must already be serving with the previous owner and guardian.
// The same node lock also serializes system-manager deployments.
// Every step with side effects has a durable, non-replayable claim. A lost
// response is resolved by inspecting the original ID on the same recipient.
export async function deployUser(file, { dryRun, review }, services) {
  const { root, signal, wait, progress = () => {} } = services;
  const site = services.site ?? (await import('./user-deploy-site.js')).reviewUserSite;
  const policy = schema.parse(await read(file));
  const { requestId, placement: place, request } = policy;
  const { recipient, account, machineIdSha256, qualification, receiverArtifact } = place;
  const { nodeId } = recipient;
  const base = path.join(root, '.release-artifacts', 'deployment');
  const active = path.join(base, nodeId + '.json');
  const dir = path.join(base, nodeId, requestId);
  const evidence = name => path.join(dir, 'user-' + name + '.json');
  const owner = { requestId, policy: hash(policy) };
  const identity = { recipient, account, machineIdSha256, qualification, receiverArtifact };
  const authorize = async () => {
    signal?.throwIfAborted();
    assert(same(schema.parse(await read(file)), policy), 'User deployment authorization changed');
    return (services.qualified ?? qualified)(policy);
  };
  const pin = async () => {
    await authorize();
    const current = await services.call(fleet('delivery-recipient', nodeId), 30_000);
    assert(same(recipient, current), 'Registered deployment recipient changed');
    return authorize();
  };
  const call = async (args, timeout = fleetTransitionTiming.client) => {
    const bytes = await pin();
    const placement = args[2] === 'user-operator' && !args.includes('--inspect');
    const data = await services.call(args, placement ? archiveTiming('placement', bytes).client : timeout);
    await authorize();
    return data;
  };
  const inspect = (before, result) => site({ policy, call, signal, wait, before, result });
  const reviewOf = before => hash(['user-deployment@1', policy, before]);
  const readOne = name => read(evidence(name), true);
  async function store(name, value) {
    const prior = await readOne(name);
    if (prior === undefined) await saveEvidence(evidence(name), value);
    assert(same(value, await read(evidence(name))), 'Different user deployment evidence at ' + name);
  }

  const run = async () => {
    const current = await read(active, true);
    const saved = await readOne('initial');
    if (current?.requestId === requestId) {
      assert(saved && current.policy === owner.policy && (!current.terminal || current.terminal === 'accepted'),
        'Use the original user deployment and verified receipt');
    } else {
      assert((!current || ['accepted', 'rolled-back', 'aborted', 'not-dispatched'].includes(current.terminal)) &&
        (!saved || same(await fs.readdir(dir), ['user-initial.json'])),
        'Another deployment owns this node or the request was superseded');
    }
    await pin();
    const backend = policy.backend && (services.backend ?? await import('./user-backend.js'));
    const control = { ...services, call, qualified: services.qualified ?? qualified };
    const prepared = !saved && backend ? await backend.reviewUserBackend(policy, control) : undefined;
    const source = saved?.source ?? prepared?.source ?? await inspect();
    const expected = reviewOf(source);
    const initial = { ...owner, source, review: expected };
    if (saved) assert(same(initial, saved), 'Deployment history changed');
    if (review === undefined || dryRun) {
      return { phase: current?.requestId === requestId ? current.terminal ?? 'pending' : 'reviewed',
        requestId, review: expected, source, targetCommit: policy.targetCommit, activationAuthorized: false };
    }
    assert(review === expected, 'Use the exact user deployment review');
    if (current?.requestId !== requestId) {
      await directory(path.join(base, nodeId));
      await directory(dir);
      // An interrupted local publication may leave just the first record
      // before ownership. Nothing could have been sent in that window.
      if (saved) assert(same(backend ? (await backend.reviewUserBackend(policy, control)).source : await inspect(), source),
        'Changed source before admission');
      else assert((await fs.readdir(dir)).length === 0, 'The request directory is not new');
      await store('initial', initial);
      await saveEvidence(active, owner);
    }

    const check = async () => {
      await authorize();
      assert(same(await read(active), owner) && same(await readOne('initial'), initial),
        'Different active deployment');
    };
    const claim = async (intent, create) => {
      await check();
      const key = 'claim-' + intent.operation;
      const prior = await readOne(key);
      if (prior !== undefined) {
        assert(same(intent, prior), 'Changed operation identity');
        return 'existing';
      }
      if (!create) return 'absent';
      await store(key, intent);
      return 'new';
    };
    const once = async (operation, id, issue, observe) => {
      const intent = { requestId, review, operation, id };
      if (await claim(intent, true) === 'new') {
        try { return await call(issue); }
        catch {
          signal?.throwIfAborted();
          progress('Verifying the recorded ' + operation + ' request without repeating it');
        }
      }
      await check();
      return call(observe);
    };
    const terminal = await readOne('accepted');
    assert(!current?.terminal || terminal, 'Missing original acceptance');
    if (!terminal) {
      await check();
      const commandId = placementReview(place);
      const placementArgs = fleet('user-operator', evidence('placement'), '--review', commandId);
      await store('placement', place);
      if (!(await readOne('placed'))) {
        const response = await once('place', commandId, placementArgs, [...placementArgs, '--inspect']);
        assert(same(response, placementReply(commandId, true)), 'Unconfirmed passive operator');
        await store('placed', response);
      }
      assert(same(await readOne('placed'), placementReply(commandId, true)), 'Different placement receipt');
    }
    let before = source;
    if (backend) {
      const handoff = await readOne('handoff');
      if (handoff) {
        assert(handoff.review === review && handoff.requestId === requestId, 'Different backend handoff');
        before = handoff.site;
      } else {
        assert(!terminal && !await readOne('claim-hold'), 'Missing backend handoff receipt');
        await check();
        before = await backend.ensureUserBackend(policy, source, { ...control, claim }, prepared?.builds);
        await check();
        await store('handoff', { requestId, review, site: before });
      }
      assert(same(before.resources, source.site.resources) && before.retained === source.site.retained,
        'The backend handoff changed the retained infrastructure');
    }
    const verify = async result => {
      await pin();
      const actual = await inspect(before, result);
      assert(same(actual.generation, result.generation) && same(actual.resources, before.resources),
        'Unconfirmed replacement generation or infrastructure');
      return true;
    };
    const invoke = (_action, argv) => call(argv);
    const holdInput = { ...policy, resources: before.resources, binding: { ...identity, request }, invoke };
    const propose = maintenance => userPairProposal.parse({ ...identity, scope: 'user', activationAuthorized: false,
      request, maintenance, generation: before.generation, stackReviews: before.stackReviews });
    if (terminal) {
      const plan = verifyUserHoldPlan(holdInput, await readOne('hold-plan'));
      const proposal = propose(await readOne('maintenance'));
      assert(same(proposal, await readOne('proposal')), 'Different accepted user pair');
      const binding = reviewedUserPair(proposal, await readOne('binding'));
      const result = userPairResult(binding, terminal.result);
      assert(same(terminal, { phase: 'accepted', ...owner, review, result, targetCommit: policy.targetCommit }) &&
        same(await readOne('released'), { review: plan.review, released: true }),
        'Different user deployment acceptance');
      await verify(result);
      if (!current.terminal) await saveEvidence(active, { ...owner, terminal: 'accepted' });
      return terminal;
    }
    const plan = verifyUserHoldPlan(holdInput, await readOne('hold-plan') ?? await planUserHold(holdInput));
    await store('hold-plan', plan);
    const gateway = { plan, invoke, claim };
    let maintenance = await readOne('maintenance');
    if (!maintenance) {
      if (!await readOne('claim-hold'))
        assert(same(before, await inspect()), 'Serving source changed before the gateway hold');
      ({ maintenance } = await holdUserMaintenance(gateway));
      await store('maintenance', maintenance);
    }
    const proposal = propose(maintenance);
    await store('proposal', proposal);
    if (!(await readOne('binding'))) {
      await confirmUserMaintenance({ ...gateway, maintenance });
      const reply = await call(fleet('user-pair-prepare', evidence('proposal'), '--review', userPairPreparationReview(proposal)));
      const binding = reviewedUserPair(proposal, reply.binding);
      assert(importReview(binding) === reply.review, 'Different import approval');
      await store('binding', binding);
    }
    const binding = reviewedUserPair(proposal, await readOne('binding'));
    const id = binding.intent.commandId;
    const approval = importReview(binding);
    const upload = fleet('user-pair-import', evidence('binding'), '--review', approval);
    const imported = { commandId: id, review: approval, imported: true };
    if (!(await readOne('imported'))) {
      await confirmUserMaintenance({ ...gateway, maintenance });
      const reply = await once('import', approval, upload, [...upload, '--inspect']);
      assert(same(reply, imported), 'Unconfirmed user pair import');
      await store('imported', reply);
    }
    assert(same(await readOne('imported'), imported), 'Different import receipt');
    let result = await readOne('result');
    if (!result) {
      await confirmUserMaintenance({ ...gateway, maintenance });
      const transition = mode => fleet('user-pair', mode, '--command-id', id);
      result = userPairResult(binding, await once('execute', id, transition('execute'), transition('observe')));
      await store('result', result);
    }
    result = userPairResult(binding, result);
    await check();
    const released = await releaseUserMaintenance({ ...gateway, maintenance, verifyReady: () => verify(result) });
    await store('released', released);
    await verify(result);
    await check();
    const accepted = { phase: 'accepted', ...owner, review, result, targetCommit: policy.targetCommit };
    await store('accepted', accepted);
    await saveEvidence(active, { ...owner, terminal: 'accepted' });
    return accepted;
  };
  if (review === undefined || dryRun) return run();
  await fs.mkdir(path.dirname(base), { recursive: true, mode: 0o700 });
  await directory(base);
  return withKernelFileLock(active + '.lock', run);
}
