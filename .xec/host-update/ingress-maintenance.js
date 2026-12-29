import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { checkIngressConflicts, ingressOwner, normalizeIngressApplication, normalizeIngressSettings }
  from '../../apps/omnitron/src/infrastructure/host-ingress-config.ts';
import { interrupted } from './auto.js';

// One application on an existing host ingress. invoke runs the installed
// "infra ingress" operation on the pinned node and returns the decoded data.
// The caller owns the deployment lease, endpoint pin and durable journal.
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const sequence = value => {
  const n = typeof value === 'string' && /^[1-9]\d*-[a-f0-9]{16}$/.test(value) && Number(value.split('-')[0]);
  if (!Number.isSafeInteger(n)) throw Error('Invalid ingress generation');
  return n;
};
// HostIngressService.generation, also used to bind the result of restore
// before submission. An unrelated publication cannot count as our result.
const generation = (settings, sequence, applications) =>
  sequence + '-' + hash({ settings, sequence, applications }).slice(0, 16);
const manifest = app => ({ ...app, routes: app.routes.map(({ certificateObject, ...route }) => route) });
const maintenance = app => ({
  ...app, routes: app.routes.map(route => ({ ...route, locations: [{ path: '/', deny: 503 }] })),
});

function stored(app) {
  const normalized = normalizeIngressApplication(manifest(app));
  const result = { ...normalized, routes: normalized.routes.map((route, index) => {
    const { certificateObject } = app.routes[index];
    if (!digest(certificateObject)) throw Error('Missing ingress certificate snapshot');
    return { ...route, certificateObject };
  }) };
  if (!same(result, app)) throw Error('Unexpected stored ingress application');
  return result;
}

async function observe(invoke, owner) {
  const state = await invoke('status');
  if (state?.configured !== true || state.recoveryPending !== false || state.generation !== state.observedGeneration ||
      !Array.isArray(state.applications)) throw Error('Host ingress is not confirmed or recovery is pending');
  const n = sequence(state.generation);
  const settings = normalizeIngressSettings(state.settings);
  const apps = state.applications.map(stored);
  checkIngressConflicts(settings, apps);
  if (generation(settings, n, apps) !== state.generation ||
      !same(state.ownerRevisions, apps.map(app => ({ owner: app.owner, revision: hash(app) }))))
    throw Error('Ingress generation or owner revisions do not match the serving manifest');
  const app = apps.find(item => same(item.owner, owner));
  if (!app) throw Error('No exact host ingress owner');
  const held = maintenance(app);
  const protectedApps = apps.map(item => item === app ? held : item);
  return { app, held, n, generation: state.generation, ownerRevision: hash(app),
    // Bind the neighbours, settings, takeover, domains, ports and TLS snapshots
    // without storing any other tenant's declaration in the deployment journal.
    fence: hash([settings, state.takeover, protectedApps]),
    candidate: generation(settings, n + 1, protectedApps),
    restored: () => generation(settings, n + 2, apps) };
}

function review(s) {
  if (s.n > Number.MAX_SAFE_INTEGER - 2 || s.app.routes.some(route => route.locations.some(loc => loc.deny === 503)) ||
      !s.app.routes.some(route => route.locations.some(loc => loc.upstream)))
    throw Error('Require an existing serving ingress owner outside maintenance');
  const body = { schema: 1, owner: s.app.owner, expectedGeneration: s.generation, expectedOwnerRevision: s.ownerRevision,
    holdGeneration: s.candidate, holdOwnerRevision: hash(s.held), restoredGeneration: s.restored(), fence: s.fence };
  return { ...body, review: hash(body) };
}

function checked(input) {
  const { schema, owner, expectedGeneration, expectedOwnerRevision, holdGeneration, holdOwnerRevision,
    restoredGeneration, fence } = structuredClone(input);
  const body = { schema, owner: ingressOwner(owner), expectedGeneration, expectedOwnerRevision,
    holdGeneration, holdOwnerRevision, restoredGeneration, fence };
  const n = sequence(expectedGeneration);
  if (schema !== 1 || sequence(holdGeneration) !== n + 1 || sequence(restoredGeneration) !== n + 2 ||
      ![expectedOwnerRevision, holdOwnerRevision, fence].every(digest) || expectedOwnerRevision === holdOwnerRevision ||
      !same(input, { ...body, review: hash(body) })) throw Error('Invalid ingress maintenance plan');
  return { ...body, review: input.review };
}

// Save the returned plan under the approved node and deployment identity.
// Nothing is published here. Native validation stages TLS snapshots and runs nginx -t.
export async function planIngressHold({ invoke, owner, expectedGeneration, expectedOwnerRevision }) {
  const selected = ingressOwner(owner);
  const s = await observe(invoke, selected);
  if (s.generation !== expectedGeneration || s.ownerRevision !== expectedOwnerRevision)
    throw Error('The approved ingress generation or owner revision changed');
  return validateHold(invoke, s);
}

// Only after the owner proved a public failure for the accepted release.
// The caller verifies the original claims and saves the new plan under a
// separate journal scope before using holdIngress and restoreIngress again.
export async function planRehold({ invoke, plan: input }) {
  const prior = checked(input);
  const s = await observe(invoke, prior.owner);
  confirm(s, prior, false);
  if (hash(s.held) !== prior.holdOwnerRevision) throw Error('The reviewed maintenance routes changed');
  return validateHold(invoke, s);
}

async function validateHold(invoke, s) {
  const expectedGeneration = s.generation;
  const plan = review(s);
  const result = await invoke('validate', { ...manifest(s.held), expectedGeneration,
    preparedOwnerRevision: plan.holdOwnerRevision });
  if (!same(result, { valid: true, generation: expectedGeneration, candidateGeneration: plan.holdGeneration,
    owner: s.app.owner, reservedPorts: s.app.reservedPorts, domains: s.app.routes.flatMap(route => route.domains),
    nativeConfigValidated: true, ownerRevision: plan.holdOwnerRevision }))
    throw Error('Native ingress validation does not confirm the exact maintenance plan');
  return plan;
}

// claim(intent, create) is scoped to the same node and deployment as the
// saved plan. Atomically persist an absent intent before returning 'new'.
// Never reissue an uncertain effect, even if a status read still sees its
// predecessor. A completed transition is accepted only with a matching claim.
async function requireIntent(claim, plan, operation, expected) {
  const intent = { schema: 1, kind: 'ingress-maintenance', review: plan.review, operation };
  if (await claim(intent, expected === 'new') !== expected)
    throw Error('Missing, conflicting or unresolved ingress ' + operation + ' intent');
}

async function publish({ invoke, claim }, plan, operation, request, expected) {
  await requireIntent(claim, plan, operation, 'new');
  let result;
  try {
    result = await invoke(operation, request);
  } catch (error) {
    if (!interrupted(error)) throw error;
    // Only the exact observed post-state below can resolve this lost reply.
    return;
  }
  if (!same(result, { ...expected, previousGeneration: request.expectedGeneration, changed: true,
    observedGeneration: expected.generation, owner: plan.owner }))
    throw Error('Contradictory ingress ' + operation + ' receipt');
}

function confirm(s, plan, held) {
  if (s.fence !== plan.fence || s.generation !== (held ? plan.holdGeneration : plan.restoredGeneration) ||
      s.ownerRevision !== (held ? plan.holdOwnerRevision : plan.expectedOwnerRevision) ||
      same(s.app, s.held) !== held) throw Error('The serving ingress does not prove the reviewed transition');
}

function header(headers, key) {
  if (typeof headers?.get === 'function') return headers.get(key);
  const values = Object.entries(headers ?? {}).filter(([name]) => name.toLowerCase() === key);
  return values.length === 1 ? values[0][1] : undefined;
}

// probe must use authenticated HTTPS on the selected host without following
// redirects. Check every domain, then check the serving generation again.
async function protectedStatus({ invoke, probe, claim }, plan, s) {
  confirm(s, plan, true);
  await requireIntent(claim, plan, 'apply', 'existing');
  for (const domain of s.app.routes.flatMap(route => route.domains)) {
    const result = await probe({ domain, path: '/' });
    if (result?.status !== 503 || header(result.headers, 'retry-after') !== '60' ||
        header(result.headers, 'cache-control') !== 'no-store')
      throw Error('Expected an uncached maintenance 503 with Retry-After: 60 on every domain');
  }
  confirm(await observe(invoke, plan.owner), plan, true);
}

function receipt(plan, held) {
  return { review: plan.review, owner: plan.owner, held,
    generation: held ? plan.holdGeneration : plan.restoredGeneration,
    ownerRevision: held ? plan.holdOwnerRevision : plan.expectedOwnerRevision };
}

export async function holdIngress(options) {
  const { invoke, claim } = options;
  const plan = checked(options.plan);
  await requireIntent(claim, plan, 'restore', 'absent');
  let s = await observe(invoke, plan.owner);
  if (s.generation === plan.expectedGeneration) {
    if (!same(review(s), plan)) throw Error('Ingress owner or plan changed before maintenance');
    await publish(options, plan, 'apply', { ...manifest(s.held), expectedGeneration: s.generation,
      preparedOwnerRevision: plan.holdOwnerRevision },
    { generation: plan.holdGeneration, ownerRevision: plan.holdOwnerRevision });
    s = await observe(invoke, plan.owner);
  }
  await protectedStatus(options, plan, s);
  await requireIntent(claim, plan, 'restore', 'absent');
  return receipt(plan, true);
}

// Only observe the existing maintenance generation. This function cannot publish.
export async function confirmHeldIngress(options) {
  const plan = checked(options.plan);
  await requireIntent(options.claim, plan, 'apply', 'existing');
  await requireIntent(options.claim, plan, 'restore', 'absent');
  await protectedStatus(options, plan, await observe(options.invoke, plan.owner));
}

// A public probe may take several attempts. Never use restore as a read.
export async function confirmRestoredIngress({ invoke, claim, plan: input }) {
  const plan = checked(input);
  await requireIntent(claim, plan, 'apply', 'existing');
  await requireIntent(claim, plan, 'restore', 'existing');
  confirm(await observe(invoke, plan.owner), plan, false);
}

// Only when returning to the original route declaration. The caller proves
// private application and static readiness for the selected release (forward
// or rollback), then verifies public application behaviour after publication.
export async function restoreIngress(options) {
  const { invoke, claim, verifyReady } = options;
  const plan = checked(options.plan);
  await requireIntent(claim, plan, 'apply', 'existing');
  const s = await observe(invoke, plan.owner);
  const restored = s.generation === plan.restoredGeneration;
  if (restored) {
    confirm(s, plan, false);
    await requireIntent(claim, plan, 'restore', 'existing');
  } else {
    await protectedStatus(options, plan, s);
  }
  if (await verifyReady() !== true) throw Error('Private application and static readiness is unconfirmed');
  if (!restored) {
    confirm(await observe(invoke, plan.owner), plan, true);
    await publish(options, plan, 'restore', { owner: plan.owner, fromGeneration: plan.expectedGeneration,
      expectedGeneration: plan.holdGeneration, expectedOwnerRevision: plan.holdOwnerRevision },
    { generation: plan.restoredGeneration, ownerRevision: plan.expectedOwnerRevision });
  }
  await confirmRestoredIngress({ invoke, claim, plan });
  return receipt(plan, false);
}
