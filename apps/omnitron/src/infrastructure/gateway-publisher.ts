import { createHash, randomUUID } from 'node:crypto';
import { chmod, chown, lstat, mkdir, realpath, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { Service, Public } from '@omnitron-dev/titan/decorators';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { Netron } from '@omnitron-dev/titan/netron';
import { UnixSocketTransport } from '@omnitron-dev/titan/netron/transport/unix';
import { AuthenticationManager, AuthorizationManager } from '@omnitron-dev/titan/netron/auth';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { privateControlClient, withControlDeadline } from '../daemon/private-control-client.js';
import { ADMIN_ROLES } from '../shared/roles.js';
import { GATEWAY_STATIC_ROOT } from '../services/static-carry-forward.js';
import { GatewayHandoff, gatewaySelection, type GatewaySelection, type GatewayGeneration, type GatewayWitness } from './gateway-handoff.js';
import { verifyGatewayRender, type GatewayRenderBinding } from './gateway-render.js';
import { gatewayDrainTimeoutMs } from './gateway-listeners.js';

type Scope = { project: string; stack: string };
type Operation = 'adopt' | 'switch' | 'moveRequests' | 'recover';
export interface GatewayPublication extends Scope {
  protocol: 1;
  operation: Operation;
  /** Commitment from the recipient's review of the incumbent and both installations. */
  admission?: string;
  binding: GatewayRenderBinding;
  source: GatewayGeneration;
  target?: GatewayGeneration;
  expiresAt: number;
}
type Request = { operation: 'adopt'; source: string; admission: string } |
  { operation: 'recover' } | { operation: 'switch' | 'moveRequests'; source: string; target: string };
type Challenge = { selection: GatewaySelection; phase: Parameters<GatewayWitness>[1]; nonce: string };
type Answer = Challenge | { result: GatewaySelection } | { error: string };
const parent = '/run/omnitron-gateway';
const hex = /^[a-f0-9]{64}$/;
const leaseMs = 180_000;
const serviceName = 'OmnitronGatewayPublication';

export function gatewayPublicationDigest(grant: GatewayPublication) {
  return createHash('sha256').update(JSON.stringify(['omnitron/gateway-operation/v1', grant])).digest('hex');
}

function socketFor(scope: Scope) {
  const key = createHash('sha256').update(JSON.stringify([scope.project, scope.stack])).digest('hex');
  return join(parent, key + '.sock');
}

export function reviewGatewayPublication(grant: GatewayPublication, digest: string) {
  const { project, stack, source, target, operation, binding } = grant;
  const initial = gatewaySelection(grant, source);
  const next = target && gatewaySelection(grant, target);
  if (!hex.test(digest) || digest !== gatewayPublicationDigest(grant) || grant.protocol !== 1 ||
      !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= Date.now() || grant.expiresAt > Date.now() + leaseMs ||
      !Number.isSafeInteger(binding.uid) || binding.uid < 1 || binding.uid > 0x7fffffff ||
      ![binding.container, binding.templateSha256, binding.entrypointSha256].every(h => typeof h === 'string' && hex.test(h)) ||
      !/^[\dT:.Z-]{20,40}$/.test(binding.startedAt) || !Number.isFinite(Date.parse(binding.startedAt)) ||
      binding.volume !== project + '-' + stack + '-gateway-upstreams' ||
      !['adopt', 'switch', 'moveRequests', 'recover'].includes(operation) ||
      (operation === 'adopt' ? typeof grant.admission !== 'string' || !hex.test(grant.admission) : grant.admission !== undefined) ||
      !isDeepStrictEqual(source, initial.generation) ||
      (operation === 'adopt' ? source.slot !== 'a' || target !== undefined :
        !target || !next || !isDeepStrictEqual(target, next.generation) ||
        source.slot === target.slot || source.owner !== target.owner || source.inventory !== target.inventory ||
        (operation === 'moveRequests') !== (source.manifestSha256 === target.manifestSha256) ||
        (operation === 'moveRequests' && (source.tree !== target.tree || source.build !== target.build)) ||
        !isDeepStrictEqual(Object.keys(initial.generation.listeners), Object.keys(next.generation.listeners))))
    throw Error('Invalid or expired Fleet gateway publication review');
  return { initial, next };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

/** An administrative Fleet command holds exactly one reviewed operation.
 * No path, file contents, shell, or process-control authority crosses this
 * interface. The receiver can attest only a pending witness of that operation. */
@Service({ name: serviceName })
export class GatewayPublisher {
  private active = false;
  private question: { nonce: string; reply: ReturnType<typeof deferred<boolean>> } | undefined;
  private response = deferred<Answer>();
  private readonly connected = deferred<true>();
  private readonly completed = deferred<GatewaySelection | Error>();
  private terminal?: GatewaySelection | Error;
  private readonly digest: string;
  constructor(private readonly gateway: GatewayHandoff, private readonly grant: GatewayPublication) {
    this.grant = structuredClone(grant);
    this.digest = gatewayPublicationDigest(this.grant);
    reviewGatewayPublication(this.grant, this.digest);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async review() { return { grant: structuredClone(this.grant), digest: this.digest }; }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async refuse(digest: string) {
    if (this.active || digest !== this.digest) throw Error('Unexpected Fleet gateway refusal');
    this.active = true;
    this.connected.resolve(true);
    this.completed.resolve(Error('Gateway render verification failed before publication'));
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async start(digest: string) {
    if (this.active || digest !== this.digest) throw Error('Unexpected Fleet gateway request');
    const { initial, next } = reviewGatewayPublication(this.grant, this.digest);
    this.active = true;
    this.connected.resolve(true);
    const { source, target, operation } = this.grant;
    const witness: GatewayWitness = async (selection, phase) => {
      if (!isDeepStrictEqual(initial, selection) && !isDeepStrictEqual(next, selection))
        throw Error('Fleet gateway generation is outside the review');
      const nonce = randomUUID();
      const reply = deferred<boolean>();
      this.question = { nonce, reply };
      this.response.resolve({ selection, nonce, phase });
      const accepted = await withControlDeadline(reply.promise, Math.max(1, this.grant.expiresAt - Date.now()),
        'Gateway witness deadline expired');
      if (!accepted || Date.now() >= this.grant.expiresAt) throw Error('The receiver refused the gateway witness');
    };
    const run = async () => {
      switch (operation) {
        case 'adopt': return this.gateway.adopt(source, witness);
        case 'recover': return this.gateway.recover(witness, { from: initial.id, to: next!.id });
        case 'switch': return this.gateway.switch(initial.id, target!, witness);
        // The receiver wraps every witness with verification of the passive
        // request group. Recheck the reviewed slot identity on this side too.
        case 'moveRequests': return this.gateway.moveRequests(source, target!, witness, async generation => {
          if (!isDeepStrictEqual(generation, source.slot === 'b' ? source : target))
            throw Error('Gateway request group changed');
        });
        default: throw Error('Unknown gateway publication');
      }
    };
    void run().then(result => {
      if (!isDeepStrictEqual(result, operation === 'recover' || operation === 'adopt' ? initial : next))
        throw Error('Gateway result differs from the exact Fleet operation');
      this.terminal = result;
      this.response.resolve({ result });
    }).catch((cause: unknown) => {
      this.terminal = cause instanceof Error ? cause : Error('Gateway operation refused');
      this.response.resolve({ error: this.terminal.message });
    });
    return this.response.promise;
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async attest({ nonce, ok }: { nonce: string; ok: boolean }) {
    if (!this.question || this.question.nonce !== nonce || typeof ok !== 'boolean' || this.terminal)
      throw Error('Unknown gateway witness');
    this.response = deferred<Answer>();
    const { reply } = this.question;
    this.question = undefined;
    reply.resolve(ok);
    return this.response.promise;
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async received(digest: string) {
    if (!this.terminal || this.digest !== digest) throw Error('Gateway operation is not complete');
    this.completed.resolve(this.terminal);
  }

  async finish() {
    await withControlDeadline(this.connected.promise, Math.max(1, Math.min(45000, this.grant.expiresAt - Date.now())),
      'The registered gateway receiver did not join the Fleet operation');
    const result = await withControlDeadline(this.completed.promise, Math.max(1, this.grant.expiresAt - Date.now()),
      'Fleet gateway confirmation expired; reconcile the original operation');
    if (result instanceof Error) throw result;
    return result;
  }
}

async function trustedDirectory(path: string) {
  const directory = await lstat(path);
  if (!directory.isDirectory() || directory.uid !== 0 || directory.mode & 0o022 || await realpath(path) !== path)
    throw Error('The Fleet gateway requires an administrator-owned directory');
}

/** The socket is visible only for the lifetime of a single Fleet SSH command.
 * Parent ownership prevents a service process from replacing the listener. */
export async function serveGatewayPublication(grant: GatewayPublication, digest: string) {
  reviewGatewayPublication(grant, digest);
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0)
    throw Error('Only the administrative Fleet account can publish a managed gateway');
  await trustedDirectory(GATEWAY_STATIC_ROOT);
  await trustedDirectory('/run');
  if (await mkdir(parent, { recursive: true, mode: 0o711 })) await chmod(parent, 0o711);
  await trustedDirectory(parent);
  const socket = socketFor(grant);
  return withKernelFileLock(socket + '.lock', async () => {
    const publisher = new GatewayPublisher(new GatewayHandoff(GATEWAY_STATIC_ROOT, grant), grant);
    // Only this administrative directory can contain the listener. The
    // kernel lock outlives disconnects and excludes another live publisher.
    const stale = await lstat(socket).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (stale) {
      if (!stale.isSocket() || stale.uid !== grant.binding.uid || stale.mode & 0o077 || stale.nlink !== 1)
        throw Error('Unexpected Fleet gateway socket');
      await unlink(socket);
    }
    await listenForPublication(socket, grant.binding.uid, publisher);
    return { digest, operation: grant.operation };
  });
}

export async function listenForPublication(socket: string, uid: number, publisher: GatewayPublisher) {
  const logger = createNullLogger();
  const netron = new Netron(logger, { id: 'gateway-' + randomUUID() });
  netron.registerTransport('unix', () => new UnixSocketTransport());
  netron.registerTransportServer('unix', { name: 'gateway-publisher', options: { path: socket, mode: 0o600, force: false, requestTimeout: leaseMs } });
  netron.configureAuth(new AuthenticationManager(logger, {
    authenticate: async () => { throw Error('Gateway publication requires the private Fleet socket'); },
    validateToken: async () => { throw Error('Gateway publication cannot use a bearer token'); },
    tokenCache: { enabled: false },
  }), new AuthorizationManager(logger));
  netron.setTransportAuthContext('unix', { userId: 'gateway-local', roles: [...ADMIN_ROLES], permissions: [] });
  await netron.peer.exposeService(publisher);
  try {
    await netron.start();
    if ((await lstat(socket)).uid !== uid) await chown(socket, uid, -1);
    return await publisher.finish();
  } finally { await netron.stop(); }
}

type RuntimeWitness = (grant: GatewayPublication, selection: GatewaySelection,
  stage: Parameters<typeof verifyGatewayRender>[3]) => Promise<void>;

/** A receiver-local observation under the publisher's selector lock. */
export type PublicationDrain = (grant: Readonly<GatewayPublication>, from: GatewaySelection,
  to: GatewaySelection) => Promise<void>;

export async function attestPublication(channel: GatewayPublisher, scope: Scope, request: Request, witness: GatewayWitness,
  render: RuntimeWitness, drain?: PublicationDrain) {
  const { grant, digest } = await channel.review();
  const { initial, next } = reviewGatewayPublication(grant, digest);
  if (scope.project !== grant.project || scope.stack !== grant.stack || request.operation !== grant.operation ||
      (request.operation === 'adopt' && request.admission !== grant.admission) ||
      ('source' in request && initial.id !== request.source) || ('target' in request && next?.id !== request.target))
    throw Error('Administrative Fleet operation does not match the recipient');
  const moving = grant.operation === 'switch' || grant.operation === 'moveRequests';
  const checkBudget = () => {
    // Leave time for a fresh witness on the original route after a stuck
    // WebSocket. Expiration never authorizes an unwitnessed return.
    if (grant.expiresAt - Date.now() < gatewayDrainTimeoutMs + 30_000)
      throw Error('Insufficient Fleet time for gateway drain and return');
  };
  try {
    if (moving) {
      if (!drain) throw Error('Missing local gateway drain review');
      checkBudget();
    }
    await render(grant, initial, grant.operation === 'adopt' ? 'adopt' : 'before');
  }
  catch (error) { await channel.refuse(digest).catch(() => undefined); throw error; }
  let answer = await channel.start(digest);
  let refused: unknown;
  let attached = false;
  let drained = false;
  while ('nonce' in answer) {
    let ok = false;
    try {
      if (Date.now() >= grant.expiresAt || (!isDeepStrictEqual(answer.selection, initial) && !isDeepStrictEqual(answer.selection, next)))
        throw Error('The Fleet witness is not bound to this gateway');
      if (answer.phase === 'attached' && grant.operation !== 'adopt') throw Error('Unexpected gateway attachment');
      const stage = grant.operation === 'adopt' ? (answer.phase === 'attached' ? 'attached' : 'adopt') :
        answer.phase === 'serving' ? 'selected' : 'before';
      await render(grant, answer.selection, stage);
      await witness(answer.selection, answer.phase);
      if (stage === 'attached') attached = true;
      if (moving && next && answer.selection.id === next.id) {
        checkBudget();
        if (answer.phase === 'serving') {
          // A rejection before this acknowledgement restores the incumbent
          // under the original selector lock. Neither side is stopped here.
          await drain!(grant, initial, next);
          await render(grant, next, 'selected');
          await witness(next, 'serving');
          drained = true;
        }
      }
      ok = true;
    } catch (error) { refused ??= error; }
    answer = await channel.attest({ nonce: answer.nonce, ok });
  }
  await channel.received(digest);
  if ('error' in answer) throw refused ?? Error(answer.error);
  if (refused || (request.operation === 'adopt' && !attached) || (moving && !drained) ||
      !isDeepStrictEqual(answer.result, request.operation === 'adopt' || request.operation === 'recover' ? initial : next))
    throw Error('Unconfirmed Fleet gateway publication');
  return answer.result;
}

export async function requestGatewayPublication(scope: Scope, request: Request, witness: GatewayWitness,
  drain?: PublicationDrain): Promise<GatewaySelection> {
  const socket = socketFor(scope);
  // The node lease and authenticated project RPC are acquired concurrently.
  // Never issue a second RPC once the first one could have started.
  const deadline = Date.now() + 15000;
  while (true) {
    const stat = await lstat(socket).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (stat?.uid === process.getuid?.() && stat?.isSocket()) break;
    if (Date.now() >= deadline) throw Error('The registered Fleet gateway operation is unavailable');
    await delay(100);
  }
  await trustedDirectory(parent);
  const channel = await privateControlClient<GatewayPublisher>(socket, serviceName, leaseMs);
  try {
    return await attestPublication(channel.service, scope, request, witness,
      (grant, selection, stage) => verifyGatewayRender(scope, grant.binding, selection, stage), drain);
  } finally { await channel.close(); }
}
