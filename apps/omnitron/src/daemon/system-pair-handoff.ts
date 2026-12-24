import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readRestartConfiguration } from '../project/runtime-restart.js';
import type { RuntimeUpdateIdentity, RuntimeUpdateInfrastructure, RuntimeUpdatePlan } from '../shared/dto/runtime-update.js';
import { backendSchemaScope } from './backend-candidate.js';
import { assertBackendHandoffReview, backendConfigurationDigest, checkpointInstanceHome, readBackendBootRecord } from './backend-handoff-types.js';
import { backendInfrastructureInput, backendInfrastructureIntentDigest } from './backend-infrastructure-preflight.js';
import { readPrivateRecord } from './execution-journal.js';
import { RuntimeObservationConflict } from './runtime-observation.js';
import { assertReviewedPreservation, verifyPreservedSources } from './system-pair-preservation.js';
import { withSystemPairControl } from './system-pair-update-observation.js';

interface Activation {
  protocol: 1;
  artifact: { runtimeHash: string; entry: string };
  checkpoint: string;
}

function expectEvidence(valid: unknown, reason: string): asserts valid {
  if (!valid) throw new RuntimeObservationConflict('Retained infrastructure: ' + reason);
}

/** Reconstruct the exact reviewed intent from the immediately preceding hot
 * handoff. This file never supplies a new project definition or startup input. */
async function previousInput(plan: RuntimeUpdatePlan, previous: string, registryDigest?: string) {
  const dir = path.join(plan.instance, 'execution');
  const site = await fs.lstat(dir);
  expectEvidence(site.isDirectory() && site.uid === process.getuid!() && !(site.mode & 0o022) &&
    await fs.realpath(dir) === dir, 'invalid execution directory');
  const file = path.join(dir, 'active-backend.json');
  const active = await readPrivateRecord<Activation>(file);
  const entry = (id: string) => path.join(plan.instance, 'runtime/releases', id, 'packages/0/dist/daemon/daemon-entry.js');
  expectEvidence(active?.protocol === 1 && active.artifact.runtimeHash === plan.target.artifact &&
    active.artifact.entry === entry(plan.target.artifact) && path.dirname(active.checkpoint) === dir &&
    /^handoff-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.json$/.test(path.basename(active.checkpoint)),
  'missing the selected handoff');
  const original = await readBackendBootRecord(active.checkpoint);
  if (registryDigest !== undefined) {
    expectEvidence(original.environment['OMNITRON_RELEASES_DIR'] === process.env['OMNITRON_RELEASES_DIR'] &&
      original.configuration?.registryDigest === registryDigest &&
      original.configuration.sha256 === backendConfigurationDigest(original, registryDigest),
    'the original handoff release store, configuration or registry changed');
  }
  const { id, ownerId, from, to } = original.state.ticket;
  expectEvidence(active.checkpoint === path.join(dir, 'handoff-' + id + '.json') &&
    original.previousEntry === entry(previous) && ownerId === plan.before.ownerId &&
    from.ownerId === ownerId && to.ownerId === ownerId && from.epoch + 1 === to.epoch &&
    to.epoch === plan.before.processInventory?.epoch && from.controllerId !== to.controllerId &&
    checkpointInstanceHome(original) === plan.instance && original.daemonConfig.role === 'slave' &&
    backendSchemaScope(original.daemonConfig) === plan.infrastructure.schemaScope &&
    isDeepStrictEqual(active, await readPrivateRecord(file)), 'the handoff did not select the reviewed backend');
  return backendInfrastructureInput(original.state, false);
}

/** The selected backend is unavailable. Do not grant a start from the native
 * inventory alone or use the current project checkout to supply missing intent. */
export async function verifyForwardInfrastructure(plan: RuntimeUpdatePlan, previous: string): Promise<void> {
  try {
    expectEvidence(plan.configuration && /^[0-9a-f]{64}$/.test(previous) &&
      ![plan.before.owner, plan.before.backend].includes(previous), 'invalid retained handoff predecessor');
    const original = await readRestartConfiguration(plan.instance, plan.configuration.sha256);
    const before = await previousInput(plan, previous, original.registryDigest);
    await verifyPreservedSources(before, plan, original);
    expectEvidence(before === await previousInput(plan, previous, original.registryDigest) &&
      isDeepStrictEqual(original, await readRestartConfiguration(plan.instance, plan.configuration.sha256)),
    'private sources changed during native inspection');
  } catch (error) {
    if (error instanceof RuntimeObservationConflict) throw error;
    throw new RuntimeObservationConflict('Cannot verify the retained native infrastructure before startup');
  }
}

/** Only the independently revalidated forward target is eligible. A fresh
 * cold preview proves the native resources and a fenced controller read
 * supplies the matching private declarations. Do not publish either input. */
export async function verifyPairPreservation(plan: RuntimeUpdatePlan, current: RuntimeUpdateIdentity,
  observed: RuntimeUpdateInfrastructure, previous: string) {
  try {
    expectEvidence(plan.configuration && plan.before.backend === plan.target.artifact &&
      plan.target.artifact === current.backend && current.revision === plan.before.revision &&
      current.owner === current.backend && current.guardian === current.owner &&
      current.ownerId !== plan.before.ownerId && current.processInventory &&
      /^[0-9a-f]{64}$/.test(previous) && ![plan.before.owner, plan.before.backend].includes(previous) &&
      isDeepStrictEqual({ ...observed, digest: plan.infrastructure.digest }, plan.infrastructure),
    'unexpected resource, protocol, or controller change');
    const original = await readRestartConfiguration(plan.instance, plan.configuration.sha256);
    const before = await previousInput(plan, previous);
    const after = await withSystemPairControl(plan.instance, current.backendPid, async control => {
      const snapshot = await control.handoffReview();
      assertBackendHandoffReview(snapshot, { pid: current.backendPid, instanceHome: plan.instance,
        entry: path.join(plan.instance, 'runtime/releases', current.backend, 'packages/0/dist/daemon/daemon-entry.js'),
        ownerId: current.ownerId, epoch: current.processInventory!.epoch,
        inventory: current.processInventory!.digest, runtimeHash: current.backend });
      expectEvidence(snapshot.admission.backups.length === 0 && snapshot.record.registryDigest === original.registryDigest &&
        snapshot.record.state.projects.restartConfiguration === plan.configuration!.sha256 &&
        snapshot.record.daemonConfig.role === 'slave' &&
        backendSchemaScope(snapshot.record.daemonConfig) === observed.schemaScope, 'unexpected node scope');
      return backendInfrastructureInput(snapshot.record.state, false);
    });
    expectEvidence(backendInfrastructureIntentDigest(after) === observed.digest, 'live declarations changed');
    assertReviewedPreservation(before, after, plan, original);
  } catch (error) {
    if (error instanceof RuntimeObservationConflict) throw error;
    throw new RuntimeObservationConflict('Missing or invalid private infrastructure snapshots');
  }
}
