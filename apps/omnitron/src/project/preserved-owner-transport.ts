import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { connect } from 'node:net';
import path from 'node:path';
import { Service, Public } from '@omnitron-dev/titan/decorators';
import { Netron } from '@omnitron-dev/titan/netron';
import { openSqliteDatabase } from '@omnitron-dev/titan-database/sqlite';
import { UnixSocketTransport } from '@omnitron-dev/titan/netron/transport/unix';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { RpcConnection } from '../daemon/rpc-connection.js';
import { getCurrentAuth } from '../services/auth-context.js';
import { remoteMigrationOwner, type DataOwnerRegistration, type OwnerCall } from './preserved-owner.js';
import type { MigrationContext, MigrationCommand } from './preserved-migration.js';

const serviceName = 'OmnitronPreservedDataOwner';
type Request =
  | { kind: 'authorize' | 'invoke'; controller: string; call: OwnerCall }
  | { kind: 'admit'; controller: string; context: MigrationContext; command: MigrationCommand };
const peerName = /^mesh:[a-zA-Z0-9][a-zA-Z0-9._-]{0,143}$/;

function controller() {
  const auth = getCurrentAuth();
  const expires = auth?.metadata?.['expiresAt'];
  if (!auth || auth.roles?.length !== 1 || auth.roles[0] !== 'service_role' ||
      auth.metadata?.['principalType'] !== 'service' || auth.metadata?.['isServiceRole'] !== true ||
      typeof expires !== 'number' || !Number.isFinite(expires) || expires <= Date.now() ||
      typeof auth.userId !== 'string' || !peerName.test(auth.userId))
    throw Error('The data owner requires an authenticated enrolled controller');
  return auth.userId;
}

/** Never resolve the service from a request, release, checkout or environment
 * belonging to an application. Only the local execution identity may bind it. */
async function localEndpoint(home: string, provision = false) {
  const uid = process.geteuid?.();
  if (uid === undefined || !path.isAbsolute(home) || await realpath(home) !== home)
    throw Error('Invalid instance directory for data owner');
  const parent = await lstat(home);
  if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o022))
    throw Error('The execution account must control the instance directory');
  const directory = path.join(home, 'migration-owner');
  if (provision) {
    try { await mkdir(directory, { mode: 0o700 }); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
  }
  const dir = await lstat(directory);
  if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o7777) !== 0o700)
    throw Error('The data owner directory must be private');
  const socket = path.join(directory, 'owner.sock');
  if (Buffer.byteLength(socket) > 102) throw Error('Data owner socket path exceeds the supported Unix limit');
  let stamp = '';
  if (!provision) {
    const file = await lstat(socket);
    if (!file.isSocket() || file.uid !== uid || file.nlink !== 1 || (file.mode & 0o7777) !== 0o600)
      throw Error('The data owner endpoint must be a private Unix socket');
    stamp = [dir.dev, dir.ino, file.dev, file.ino].join('/');
  }
  return { socket, stamp };
}

@Service({ name: serviceName })
class LocalOwner {
  constructor(private readonly registration: DataOwnerRegistration, private readonly peer: string) {}
  @Public()
  async dispatch(input: Request) {
    if (input.controller !== this.peer) throw Error('The migration owner does not recognize the calling controller');
    const owner = this.registration;
    if (input.kind === 'admit') {
      await owner.admit(input.context, input.command);
      return true;
    }
    const { call } = input;
    await owner.authorize(structuredClone(call));
    if (input.kind === 'authorize') return true;
    if (input.kind !== 'invoke') throw Error('Invalid data owner request');
    const driver = owner.driver;
    if (call.kind === 'layout') return driver.layout(call.qualification);
    if (call.kind === 'observe') return driver.observe(call.context, call.previous);
    if (call.kind === 'settle') throw Error('The execution node owns settlement');
    await owner.admit(structuredClone(call.context), { ...call.command });
    switch (call.kind) {
      case 'status': return (await driver.status(call.context, call.command)) ?? null;
      case 'retained-stop': return driver.retainedStop(call.context, call.command);
      case 'issue':
        await driver.issue(call.context, call.command, call.before);
        return true;
      default: throw Error('Unknown data owner call');
    }
  }
}

// The SQLite write lock belongs to the process. A process exit releases it
// even when the Unix socket was left in place. Never remove a live listener.
async function claimEndpoint(home: string, socket: string) {
  const filename = socket + '.sqlite';
  try { await (await open(filename, 'wx', 0o600)).close(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const info = await lstat(filename);
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.geteuid?.() || (info.mode & 0o7777) !== 0o600)
    throw Error('Unsafe data owner lease');
  const db = openSqliteDatabase(filename, { fileMustExist: true, timeout: 0 });
  try {
    db.exec('BEGIN IMMEDIATE');
    const current = await lstat(filename);
    if (current.dev !== info.dev || current.ino !== info.ino) throw Error('Data owner lease changed');
    const present = await lstat(socket).then(() => true, (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return false;
      throw err;
    });
    if (present) {
      const { stamp } = await localEndpoint(home);
      await new Promise<void>((resolve, reject) => {
        const probe = connect(socket);
        probe.setTimeout(1500, () => probe.destroy(Error('Unconfirmed data owner state')));
        probe.once('connect', () => { probe.destroy(); reject(Error('Data owner endpoint in use')); });
        probe.once('error', (error: NodeJS.ErrnoException) => {
          if (error.code === 'ECONNREFUSED') resolve();
          else reject(error);
        });
      });
      if ((await localEndpoint(home)).stamp !== stamp) throw Error('Data owner endpoint changed');
      await unlink(socket);
    }
    return db;
  } catch (error) { db.close(); throw error; }
}

/** The host supervisor starts this independently of the applications being
 * replaced. Its only transport is the instance's private Unix socket. */
export async function serveMigrationDataOwner(home: string, controllerId: string, registration: DataOwnerRegistration) {
  if (!peerName.test(controllerId)) throw Error('Expected the enrolled mesh identity');
  const { socket } = await localEndpoint(home, true);
  const lock = await claimEndpoint(home, socket);
  const server = new Netron(createNullLogger(), { id: 'data-owner-' + randomUUID() });
  let closed = false;
  const close = async () => {
    if (closed) return;
    await server.stop();
    lock.close();
    closed = true;
  };
  try {
    server.registerTransport('unix', () => new UnixSocketTransport());
    server.registerTransportServer('unix', { name: 'owner', options: { path: socket, mode: 0o600 } });
    await server.start();
    await server.peer.exposeService(new LocalOwner(registration, controllerId));
    await localEndpoint(home);
    return { close };
  } catch (error) { await close(); throw error; }
}

/** Lazy connection for both cold starts and backend handoffs. The daemon
 * retains its own SQLite journal and claims even if the owner disappears. */
export function localMigrationDataOwner(home: string): DataOwnerRegistration {
  const request = async (message: Request) => {
    const { socket, stamp } = await localEndpoint(home);
    const verify = async () => {
      if ((await localEndpoint(home)).stamp !== stamp) throw Error('The data owner changed during connection');
    };
    const connection = new RpcConnection('unix://' + socket, netron => {
      netron.registerTransport('unix', () => new UnixSocketTransport());
      netron.setTransportOptions('unix', { requestTimeout: 60 * 60_000 });
    }, { beforeConnect: verify, afterConnect: verify });
    try {
      const local = await connection.service<Pick<LocalOwner, 'dispatch'>>(serviceName);
      if (controller() !== message.controller) throw Error('Controller grant changed');
      const result = await local.dispatch(message);
      await verify();
      return result;
    } finally { await connection.disconnect(); }
  };
  return {
    async authorize(call) {
      if (await request({ kind: 'authorize', controller: controller(), call }) !== true)
        throw Error('Unconfirmed migration authority');
    },
    async admit(context, command) {
      if (await request({ kind: 'admit', controller: controller(), context, command }) !== true)
        throw Error('Unconfirmed migration admission');
    },
    driver: remoteMigrationOwner(call => request({ kind: 'invoke', controller: controller(), call })),
  };
}
