import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Application } from '@omnitron-dev/titan';
import type { InstalledRuntimeContext } from '../runtime/context.js';
import type BootstrapProcess from './bootstrap-process.js';

type Root = abstract new (...args: never[]) => unknown;
type Installed = Extract<InstalledRuntimeContext, { state: 'verified' }>;
type Stage = { readonly staged: false } | {
  readonly staged: true;
  readonly attached: Promise<boolean>;
  cancel(): boolean;
};

/** The original job owns its approval protocol and resolves an optional outstanding ID. */
export interface StorageExecutor<Approval> {
  prepareAttachment(app: Application, root: Root, approval: Approval, recoveryId?: string): Promise<Stage>;
  close(): void | Promise<void>;
}

export interface StorageBootstrapOptions<Approval> {
  readonly bootstrapPath: string;
  readonly processName: string;
  /** Pin the declaration separately when its name differs from the installed application. */
  readonly definitionName?: string;
  readonly root: Root;
  readonly runtime: Installed;
  readonly executor: StorageExecutor<Approval>;
  readonly approval: Approval;
  readonly recoveryId?: string;
  /** Check the exact reviewed owner, generation and job under its exclusive lease. */
  current(): boolean | Promise<boolean>;
}

interface Attachment {
  readonly definitionName: string;
  readonly root: Root;
  verify(runtime: InstalledRuntimeContext): Promise<void>;
  run(app: Application, afterCreate: () => Promise<void>): Promise<void>;
  confirm(): Promise<void>;
}

// Neither the launch authority nor its lookup key can come from worker dependencies.
const claims = new WeakSet<object>();
const attachments = new WeakMap<BootstrapProcess, Attachment>();
const launchFields = new Set(['bootstrapPath', 'processName', 'definitionName', 'root', 'runtime', 'executor',
  'approval', 'recoveryId', 'current']);
export function storageAttachment(worker: BootstrapProcess) {
  return attachments.get(worker);
}

function installed(context: InstalledRuntimeContext) {
  if (context.state !== 'verified' || context.basis !== 'verified-installed-runtime' ||
      context.entry.mode !== 'bootstrap' || context.standby !== undefined ||
      context.portOffset !== undefined || context.rollback !== undefined)
    throw Error('Storage attachment requires an active installed bootstrap');
  const { producer, consumer, entry, payloadSha256, executableSha256 } = context;
  return { producer, consumer, entry, payloadSha256, executableSha256 };
}

async function settle(stage: Extract<Stage, { staged: true }>) {
  // Even an unawaited hook may be connecting. A false cancel result is not evidence of success.
  const result = stage.attached;
  let cancelled: boolean;
  try {
    cancelled = stage.cancel();
  } catch (error) {
    await result.catch(() => undefined);
    throw error;
  }
  const attached = await result;
  if (typeof attached !== 'boolean' || typeof cancelled !== 'boolean' || (cancelled && attached))
    throw Error('Invalid storage attachment settlement');
  return attached;
}

export async function launchStorageWorker<Approval>(worker: BootstrapProcess, options: StorageBootstrapOptions<Approval>) {
  const { executor } = options;
  if (claims.has(executor)) throw Error('Storage executor already claimed');
  claims.add(executor);
  const dispose = executor.close.bind(executor);
  let closing: Promise<void> | undefined;
  const close = () => closing ??= Promise.resolve().then(dispose);
  let attached = false;
  try {
    const { bootstrapPath, processName, root, approval, recoveryId } = options;
    const expected = structuredClone(installed(options.runtime));
    // A release alias belongs to the consumer. Never infer a declaration name
    // by stripping a prefix, reading the live definition or trying the producer.
    const definitionName = Object.hasOwn(options, 'definitionName') ? options.definitionName : expected.consumer.app;
    if (Object.keys(options).some(k => !launchFields.has(k)) ||
        typeof definitionName !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(definitionName) ||
        definitionName.includes('..') ||
        !isAbsolute(bootstrapPath) || !processName || typeof root !== 'function' ||
        root.prototype?.constructor !== root || approval == null ||
        (recoveryId !== undefined && (typeof recoveryId !== 'string' || !recoveryId)))
      throw Error('Invalid storage launch binding');
    const current = options.current.bind(options);
    const prepare = executor.prepareAttachment.bind(executor);
    const check = async () => {
      if (await current() !== true) throw Error('Storage owner not confirmed');
    };
    attachments.set(worker, {
      root, definitionName,
      async verify(context) {
        if (!isDeepStrictEqual(expected, installed(context))) throw Error('Storage runtime changed');
        await check();
      },
      async run(app, afterCreate) {
        await check();
        const stage = await prepare(app, root, approval, recoveryId);
        if (stage.staged === false) {
          await close();
          await afterCreate();
          return;
        }
        if (stage.staged !== true) throw Error('Invalid storage attachment');
        let completed = false;
        try {
          await check();
          await afterCreate();
          completed = true;
        } finally {
          // Preserve the original startup error even if cleanup also fails.
          if (completed) attached = await settle(stage);
          else await settle(stage).catch(() => undefined);
        }
        if (!attached) await close();
        else await check();
      },
      async confirm() {
        if (attached) await check();
      },
    });
    await worker.init({ bootstrapPath, processName });
    let stopping: Promise<void> | undefined;
    return Object.freeze({
      attached,
      shutdown: () => stopping ??= worker.shutdown().then(close, async error => {
        await close().catch(() => undefined);
        throw error;
      }),
    });
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  } finally {
    attachments.delete(worker);
  }
}
