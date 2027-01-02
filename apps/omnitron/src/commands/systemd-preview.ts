import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { z } from 'zod';
import { checkedEmptyPairPreview, checkedPairPreview, emptySystemIntent, pairPreviewSource, preservedObservation, previewComponent } from '../shared/system-preview.js';
import { BACKEND_ACTIVITY_COUNTERS } from '../shared/dto/backend.js';
import { OWNER_SYSTEMD_UNIT, SYSTEMD_UNIT } from './service-units.js';
import { systemPairHost } from './systemd-pair.js';
import { trustedTool, workerProperties } from './systemd-pair-transition.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const input = z.strictObject({
  account: z.string().regex(/^[a-z_][a-z0-9_.-]*\$?$/), instance: z.string(), state: z.string(),
  project: previewComponent, stack: previewComponent, baseline: digest, target: digest,
});
const dedicated = input.omit({ project: true, stack: true }).extend({ empty: z.literal(true) });
const selection = z.object({ activation: z.null(), selection: z.strictObject({
  protocol: z.literal(1), current: digest, revision: z.int().positive().max(Number.MAX_SAFE_INTEGER - 2),
  previous: digest.nullable(), bootstrap: digest, selectedAt: z.iso.datetime(),
}) });
const run = promisify(execFile);

const status = z.object({
  name: previewComponent, type: z.literal('local'), status: z.literal('running'),
  // A managed allocation belongs to the user-pair path with a separate
  // authenticated stop pin. A direct transition has no such authority.
  config: z.object({ type: z.literal('local'), managedOrigin: z.never().optional() }),
  runtimeScope: z.strictObject({ project: previewComponent, stack: previewComponent }),
  infrastructureMode: z.enum(['preserve', 'reconcile']), infrastructureReview: digest.nullable(),
  selectedRelease: z.strictObject({ id: previewComponent, manifestSha256: digest }).optional(),
  apps: z.array(z.object({ name: previewComponent, handleKey: z.string(), generation: z.string().min(1),
    status: z.literal('online'), release: z.object({ state: z.literal('unreported'), releaseId: z.never().optional() }).or(
      z.object({ state: z.literal('confirmed'), basis: z.literal('verified-launch'), launchId: z.string() }).passthrough()).optional() })),
});
const start = z.object({
  protocol: z.literal(1), project: previewComponent, stack: previewComponent, digest, infrastructure: z.literal('preserve'),
  selection: z.union([z.strictObject({ release: previewComponent }), z.strictObject({ workingTree: z.literal(true) })]),
  targets: z.tuple([z.object({ node: z.literal('local'), reason: z.never().optional(), applicationOnly: z.never().optional(),
    infrastructure: z.object({ protocol: z.literal(1), mode: z.literal('preserve'), digest,
      scope: z.strictObject({ project: previewComponent, stack: previewComponent }).optional(),
      containers: z.array(z.object({ name: previewComponent, id: digest })) }) })]),
});

// A direct return boots the original registration. A valid stop observation
// cannot prove that its ordinary start still matches the durable authority.
async function previewBoot(scope: { project: string; stack: string }, report: ReturnType<typeof checkedPairPreview>['reports'][0],
  read: (args: string[]) => Promise<unknown>) {
  const { project, stack } = scope;
  const current = async () => {
    const state = status.parse(await read(['stack', 'status', project, stack]));
    const apps = state.apps.map(app => {
      if (app.handleKey !== project + '/' + stack + '/' + app.name ||
          app.release?.state === 'confirmed' && app.release.launchId !== app.generation)
        throw Error('Unconfirmed system preview generation');
      // Older stack views omit release on checkouts. Require the same absent
      // selection and explicit working-tree review as systemPairInventory.
      return { name: app.handleKey, generation: app.generation, origin: app.release ?? { state: 'unreported' } };
    });
    const { source, release, names } = pairPreviewSource(scope, apps);
    if (state.name !== stack || !isDeepStrictEqual(state.runtimeScope, scope) ||
        !isDeepStrictEqual(names, [...report.targets[0].applications].sort()) ||
        !isDeepStrictEqual(state.selectedRelease, release ?? undefined))
      throw Error('Different system preview selection');
    return { source, mode: state.infrastructureMode, savedStart: state.infrastructureReview, release };
  };
  const { source, mode, savedStart, release } = await current();
  const review = start.parse(await read(['stack', 'start', project, stack, '--infrastructure', 'preserve', '--dry-run']));
  const retained = report.backupWindow.infrastructure.containers;
  const native = review.targets[0].infrastructure;
  const rows = native.containers;
  if (review.project !== project || review.stack !== stack ||
      native.scope && !isDeepStrictEqual(native.scope, scope) ||
      !isDeepStrictEqual(review.selection, release ? { release: release.id } : { workingTree: true }) ||
      new Set(rows.map(item => item.name)).size !== rows.length ||
      !isDeepStrictEqual(rows.map(item => item.name).sort(), [...report.targets[0].containers].sort()) ||
      rows.some(item => !retained.some(c => c.id === item.id && c.name === item.name)) ||
      !isDeepStrictEqual(await current(), { source, mode, savedStart, release }))
    throw Error('The system preview changed during rollback verification');
  return { boot: { protocol: 1, source, mode, savedStart, currentStart: review.digest }, nativeDigest: native.digest };
}

// Both previews use the service account and the identical private mount view.
// The unprivileged CLI never receives a review, an executable or a path from the caller.
async function collectPairPreviews(request: unknown, read: (args: string[]) => Promise<unknown>) {
  const { project, stack, baseline, target } = input.parse(request);
  if (target === baseline) throw Error('The target must differ from the current runtime');
  const selected = async () => {
    const { selection: current } = selection.parse(await read(['backend', 'installation']));
    if (current.current !== baseline) throw Error('The baseline is no longer selected');
    return current;
  };
  const first = await selected();
  const reports: unknown[] = [];
  for (const artifact of [baseline, target]) {
    const report = await read(['stack', 'stop', project, stack, '--keep-infrastructure', '--for-runtime', artifact, '--dry-run']);
    reports.push(report);
  }
  const scope = { project, stack };
  const result = checkedPairPreview({ revision: first.revision, reports }, scope, [baseline, target]);
  if (result.reports.some(report => report.backupWindow.infrastructure.coldStackAdmissionProtocol !== 1 ||
      report.backupWindow.infrastructure.runtimeRestartProtocol !== 1))
    throw Error('Missing cold start or restart capability');
  const { boot, nativeDigest } = await previewBoot(scope, result.reports[0], read)
    .catch(() => { throw Error('Unconfirmed read-only system rollback preview'); });
  if (!isDeepStrictEqual(await selected(), first)) throw Error('The native selection changed during preview');
  return { preview: checkedPairPreview({ ...result, boot }, scope, [baseline, target]), nativeDigest };
}

export async function readPairPreviews(request: unknown, read: (args: string[]) => Promise<unknown>) {
  return (await collectPairPreviews(request, read)).preview;
}

const build = z.object({ commit: z.string().regex(/^[a-f0-9]{40}$/), dirty: z.literal(false) });
const vacant = z.object({
  target: z.literal('local'), nodeId: z.literal('local'), via: z.literal('unix'), inventoryError: z.never().optional(),
  pid: z.int().positive(), build, appsTotal: z.literal(0), appsOnline: z.literal(0), apps: z.tuple([]), errors: z.tuple([]),
  execution: z.object({
    mode: z.literal('resident'), handoffSupported: z.literal(true), phase: z.literal('active'),
    connection: z.object({ status: z.literal('connected') }), recovery: z.object({ status: z.literal('ready') }),
    owner: z.object({ id: z.guid(), pid: z.int().positive() }), ownerBuild: build, epoch: z.int().positive(),
    supervision: z.object({ type: z.literal('independent'), guardianPid: z.int().positive(), guardianBuild: build,
      ownerUnit: z.literal(OWNER_SYSTEMD_UNIT), backendUnit: z.literal(SYSTEMD_UNIT) }),
    observedAgeMs: z.number().min(0).max(5000), blockers: z.record(z.string(), z.literal(0)),
  }),
});
const emptyCold = z.object({
  checked: z.literal(true), current: digest, candidate: digest, schemaScope: z.literal('node'),
  infrastructure: z.object({ coverage: z.literal('reviewed-declarations'), protocol: z.literal(1),
    digest: z.literal(emptySystemIntent), intentDigest: z.literal(emptySystemIntent), containers: z.tuple([]),
    controlPlaneDatabase: z.never().optional(), ownerActions: z.never().optional() }),
});
const emptySelection = emptyCold.extend({
  coldStackAdmissionProtocol: z.literal(1), runtimeRestartProtocol: z.literal(1),
  directPairRestartProtocol: z.literal(1).optional(), returnCheck: emptyCold.extend({ revision: z.int().positive() }).optional(),
});

/** Managed assignments on a recipient are registered stacks. Check the
 * registry independently of the running inventory, including disabled ones.
 * A missing status, offline fallback or unobserved backup count is a refusal. */
export async function readEmptyPairPreviews(request: unknown, read: (args: string[]) => Promise<unknown>) {
  const { baseline, target, instance } = dedicated.parse(request);
  if (target === baseline) throw Error('The target must differ from the current runtime');
  const selected = async () => {
    const state = selection.extend({ directory: z.literal(instance + '/runtime') }).parse(await read(['backend', 'installation']));
    if (state.selection.current !== baseline) throw Error('The dedicated system baseline changed');
    return state.selection;
  };
  const observe = async () => {
    const { execution, pid, build: backend, apps } = vacant.parse(await read(['status']));
    const { epoch, owner, ownerBuild, supervision, blockers } = execution;
    if (new Set([pid, owner.pid, supervision.guardianPid]).size !== 3 ||
        ownerBuild.commit !== backend.commit || supervision.guardianBuild.commit !== backend.commit ||
        [...BACKEND_ACTIVITY_COUNTERS, 'backupOperations'].some(name => blockers[name] !== 0))
      throw Error('Unconfirmed idle system or mixed runtime roles');
    return { epoch, owner, pid, guardianPid: supervision.guardianPid, commit: backend.commit, apps };
  };
  const first = await selected();
  const identity = await observe();
  const reports = [];
  for (const artifact of [baseline, target]) {
    const { projects } = z.strictObject({ online: z.literal(true), projects: z.tuple([]) }).parse(await read(['project', 'list']));
    const stacks = z.tuple([]).parse(await read(['stack', 'list']));
    const cold = emptySelection.parse(await read(['backend', 'select', artifact, '--check',
      ...(artifact === target ? ['--check-return', baseline] : [])]));
    const prior = cold.returnCheck;
    if (cold.current !== baseline || cold.candidate !== artifact || (artifact === target
      ? cold.directPairRestartProtocol !== 1 || prior?.current !== baseline || prior.candidate !== baseline || prior.revision !== first.revision
      : prior !== undefined) || !isDeepStrictEqual(await observe(), identity))
      throw Error('Dedicated system or runtime changed during cold preview');
    reports.push({ kind: 'empty-system', checkedAt: new Date().toISOString(), ownerId: identity.owner.id, epoch: identity.epoch,
      apps: identity.apps, projects, stacks, assignments: [], backupOperations: [],
      backupWindow: { target: cold.candidate, minutes: 15, infrastructure: {
        digest: cold.infrastructure.intentDigest, schemaScope: cold.schemaScope, database: null, containers: cold.infrastructure.containers,
        coldStackAdmissionProtocol: cold.coldStackAdmissionProtocol, runtimeRestartProtocol: cold.runtimeRestartProtocol,
      } } });
  }
  if (!isDeepStrictEqual(await selected(), first)) throw Error('The native selection changed during preview');
  return checkedEmptyPairPreview({ revision: first.revision, reports }, [baseline, target]);
}

type Incumbent = { verifyRoles(input: unknown): void; selection: unknown };
function serviceWorker(request: z.infer<typeof input> | z.infer<typeof dedicated>, original?: Incumbent) {
  const { account, instance, state, baseline, target } = request;
  const { uid, gid, group } = systemPairHost.identity(account);
  // A timed-out systemd-run client can leave a transient unit behind. Bound
  // that unit independently, including its children, inside the CLI timeout.
  const properties = workerProperties({ account, home: instance, state }, { owner: baseline, guardian: baseline, target }, group)
    .filter(property => !property.startsWith('--property=RuntimeMaxSec='));
  properties.push('--property=TimeoutStopSec=3s', '--property=KillMode=control-group');
  const node = trustedTool(process.execPath);
  const cli = trustedTool(fileURLToPath(new URL('../cli/omnitron.js', import.meta.url)));
  return async (args: string[]) => {
    // 2 selector reads, 2 stack observations and 3 reviews fit the 390s Fleet bound.
    const seconds = 'empty' in request ? (args[1] === 'select' ? 90 : 20)
      : args[0] === 'backend' ? 20 : args[1] === 'status' ? 25 : 90;
    const { stdout } = await run('/usr/bin/systemd-run', ['--system', '--no-ask-password', '--quiet', '--pipe',
      '--wait', '--collect', '--uid=' + uid, '--gid=' + gid, ...properties, '--property=RuntimeMaxSec=' + (seconds - 5) + 's',
      '--', node, cli, '--json', ...args],
    { timeout: seconds * 1000, maxBuffer: 1024 * 1024, env: { LANG: 'C', LC_ALL: 'C', PATH: '/usr/sbin:/usr/bin:/sbin:/bin' } })
      .catch(() => { throw Error('Dedicated account preview failed'); });
    const result = JSON.parse(stdout);
    if (result?.ok !== true) throw Error('Unconfirmed service result');
    if (original && args[0] === 'backend' && args[1] === 'installation' &&
        !isDeepStrictEqual(original.selection, result.data?.selection))
      throw Error('The current selector no longer matches the accepted service publication');
    return result.data;
  };
}

export async function systemPreview(options: unknown, original?: Incumbent) {
  const empty = dedicated.safeParse(options);
  if (empty.success && !original) return readEmptyPairPreviews(empty.data, serviceWorker(empty.data));
  const request = input.parse(options);
  const read = serviceWorker(request, original);
  if (original) original.verifyRoles(await read(['backend', 'status']));
  const preview = await readPairPreviews(request, read);
  if (original) original.verifyRoles(await read(['backend', 'status']));
  return preview;
}

// CLI arguments come from the verified original plan. Only the digest of a
// freshly repeated, approved revalidation may reach the mutating command.
export function renewalWorker(options: unknown, original: Incumbent) {
  const request = input.parse(options);
  const execute = serviceWorker(request, original);
  const argv = ['stack', 'revalidate', request.project, request.stack];
  return {
    async inspect() {
      original.verifyRoles(await execute(['backend', 'status']));
      const { preview, nativeDigest } = await collectPairPreviews(request, execute);
      const renewal = preservedObservation.parse(await execute(argv));
      if (renewal.current !== nativeDigest) throw Error('The native preservation observation changed');
      original.verifyRoles(await execute(['backend', 'status']));
      return { preview, renewal };
    },
    async apply(review: string) {
      return preservedObservation.parse(await execute([...argv, '--review', digest.parse(review)]));
    },
  };
}
