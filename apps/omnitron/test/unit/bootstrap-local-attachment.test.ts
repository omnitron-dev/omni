import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Application } from '@omnitron-dev/titan';
import { afterEach, expect, it, vi } from 'vitest';
import type { IAppDefinition, IProcessEntry } from '../../src/config/types.js';
import * as loader from '../../src/orchestrator/bootstrap-loader.js';
import BootstrapProcess from '../../src/orchestrator/bootstrap-process.js';
import * as api from '../../src/orchestrator/storage-bootstrap.js';
import * as runtime from '../../src/runtime/context.js';

type Approval = Readonly<{ cursor: string }>;
const installed: api.StorageBootstrapOptions<Approval>['runtime'] = {
  state: 'verified', basis: 'verified-installed-runtime', ownerAttestation: null,
  producer: {
    producerApp: 'catalog', releaseId: 'release', manifestSha256: '1'.repeat(64),
    artifactSha256: '2'.repeat(64), projectCommit: '3'.repeat(40), frameworkCommit: '4'.repeat(40),
  },
  consumer: { app: 'catalog', releaseId: 'release', manifestSha256: '1'.repeat(64) },
  entry: { mode: 'bootstrap', relativeFile: 'bootstrap.js' }, observedAt: new Date().toISOString(),
  executableSha256: '5'.repeat(64), payloadSha256: '6'.repeat(64),
};

const roots: string[] = [];
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    loader.clearCacheFor(join(root, 'bootstrap.js'));
    rmSync(root, { recursive: true, force: true });
  }
});

async function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'catalog-bootstrap-')));
  roots.push(dir);
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  const bootstrapPath = join(dir, installed.entry.relativeFile);
  writeFileSync(bootstrapPath, `
    export default { name: 'catalog', version: '1', processes: [{
      name: 'reader', module: './reader.js', hooks: {
        async afterCreate(app, Root) { await Root.consume(app, arguments.length); }
      }
    }] };
  `);
  const file = join(dir, 'reader.js');
  writeFileSync(file, `
    const pending = new WeakMap();
    export default class Reader {
      name = 'reader';
      static stage(app, connect) { pending.set(app, connect); }
      static async consume(app, count) { return pending.get(app)?.(count); }
    }
    export function prepareAttachment() { throw Error('Must never inspect worker exports for authority'); }
  `);
  const { default: root } = await import(pathToFileURL(file).href);
  // Only installation provenance is synthetic. Use the normal physical module
  // check, module loader, application creation, lifecycle and shutdown.
  const verify = vi.spyOn(runtime, 'verifyInstalledRuntime').mockResolvedValue(installed);
  const modules = vi.spyOn(runtime, 'importRuntimeModule');
  const create = vi.spyOn(Application, 'create');
  const entry: IProcessEntry = { name: 'reader', module: './reader.js' };
  const config: IAppDefinition = { name: 'catalog', version: '1', processes: [entry] };
  const configure = () => vi.spyOn(loader, 'loadBootstrapConfig').mockResolvedValue(config);
  function launch() {
    const completion = deferred<boolean>();
    const consume = vi.fn((count: number) => { completion.resolve(true); return count; });
    const cancel = vi.fn(() => {
      if (consume.mock.calls.length) return false;
      completion.resolve(false);
      return true;
    });
    const close = vi.fn(async () => {});
    const stage = { staged: true as const, attached: completion.promise, cancel };
    const prepareAttachment = vi.fn<api.StorageExecutor<Approval>['prepareAttachment']>(async (app, actual) => {
      expect(app).toBeInstanceOf(Application);
      expect(actual).toBe(root);
      root.stage(app, consume);
      return stage;
    });
    const executor = { prepareAttachment, close };
    const current = vi.fn(() => true);
    const options: api.StorageBootstrapOptions<Approval> = {
      bootstrapPath, processName: entry.name, root, runtime: installed, executor, current,
      approval: Object.freeze({ cursor: 'reviewed' }), recoveryId: 'pending',
    };
    return { options, prepareAttachment, current, completion, stage, consume, cancel, close };
  }
  return { bootstrapPath, verify, root, modules, entry, configure, create, launch };
}

it('binds the exact application and worker class twice without sharing a grant or exposing the executor', async () => {
  const f = await fixture();
  const a = f.launch(), b = f.launch();
  const first = await api.startStorageBootstrap(a.options);
  const second = await api.startStorageBootstrap(b.options);
  try {
    expect(first.attached && second.attached).toBe(true);
    expect(f.modules).toHaveBeenCalledTimes(2);
    expect(Object.keys(api)).toEqual(['startStorageBootstrap']);
    expect(Object.keys(first).sort()).toEqual(['attached', 'shutdown']);
    expect(a.prepareAttachment.mock.calls[0]![0]).not.toBe(b.prepareAttachment.mock.calls[0]![0]);
    for (const [i, run] of [a, b].entries()) {
      const app = await f.create.mock.results[i]!.value;
      expect(run.prepareAttachment).toHaveBeenCalledExactlyOnceWith(app, f.root, run.options.approval, 'pending');
      expect(run.consume).toHaveBeenCalledExactlyOnceWith(2);
      expect(run.cancel).toHaveBeenCalledOnce();
      expect(run.close).not.toHaveBeenCalled();
      expect(f.create.mock.calls[i]).toEqual([f.root, expect.objectContaining({
        providers: [[runtime.RUNTIME_CONTEXT, { useValue: installed }]],
      })]);
    }
    await expect(api.startStorageBootstrap({ ...a.options })).rejects.toThrow(/already claimed/);
    expect(a.close).not.toHaveBeenCalled();
    await Promise.all([first.shutdown(), first.shutdown()]);
    expect(a.close).toHaveBeenCalledOnce();
    expect(b.close).not.toHaveBeenCalled();
  } finally {
    await Promise.all([first.shutdown(), second.shutdown()]);
  }
  expect(a.close).toHaveBeenCalledOnce();
  expect(b.close).toHaveBeenCalledOnce();
});

it('does not enable storage from ordinary worker dependencies or publish a callable method', async () => {
  const f = await fixture(), run = f.launch();
  const worker = new BootstrapProcess();
  try {
    await worker.init({ ...run.options });
    expect(run.prepareAttachment).not.toHaveBeenCalled();
    expect(run.current).not.toHaveBeenCalled();
    const metadata = Reflect.getMetadata(Symbol.for('process:metadata'), BootstrapProcess);
    expect([...metadata.methods.keys()].join(' ')).not.toMatch(/storage|attach|executor/i);
  } finally { await worker.shutdown(); }
  expect(run.close).not.toHaveBeenCalled();
});

it.each(['unverified', 'standby', 'override', 'changed', 'process', 'owner', 'root', 'after-ready', 'replicas', 'no-hook'])(
  'refuses %s before staging and closes the designated executor once', async reason => {
    const f = await fixture(), run = f.launch();
    const options = { ...run.options };
    if (reason === 'unverified') f.verify.mockResolvedValue({ state: 'unavailable', reason: 'development' });
    if (reason === 'standby') f.verify.mockResolvedValue({ ...installed, standby: { active: false, defer() {} } });
    if (reason === 'override') Object.assign(options, { __standby: {} });
    if (reason === 'changed') f.verify.mockResolvedValue({ ...installed, payloadSha256: 'a'.repeat(64) });
    if (reason === 'process') options.processName = 'other';
    if (reason === 'owner') run.current.mockReturnValue(false);
    if (reason === 'root') options.root = class Reader {};
    if (reason === 'after-ready') { f.entry.activation = 'after-ready'; f.configure(); }
    if (reason === 'replicas') { f.entry.instances = 2; f.configure(); }
    if (reason === 'no-hook') f.configure();
    await expect(api.startStorageBootstrap(options)).rejects.toThrow(/storage/i);
    expect(run.prepareAttachment).not.toHaveBeenCalled();
    expect(run.close).toHaveBeenCalledOnce();
  }
);

it.each(['', ' ', ' catalog', 'catalog ', '*', 'cat*', 'cat?', 'cat.al..og', 'cat/alog', 'c[at]alog'])(
  'rejects non-literal definition name %j before touching the installation', async definitionName => {
    const f = await fixture(), run = f.launch();
    await expect(api.startStorageBootstrap({ ...run.options, definitionName })).rejects.toThrow(/launch binding/);
    expect(f.verify).not.toHaveBeenCalled();
    expect(run.close).toHaveBeenCalledOnce();
  }
);

it('pins the declaration separately from the reviewed consumer and withholds it from the hook', async () => {
  const f = await fixture();
  const runtime = { ...installed, consumer: { ...installed.consumer, app: 'shop-reader' } };
  f.verify.mockResolvedValue(runtime);
  const launch = (options: Partial<api.StorageBootstrapOptions<Approval>>) => {
    const run = f.launch();
    return api.startStorageBootstrap({ ...run.options, runtime, ...options });
  };
  await expect(launch({})).rejects.toThrow(/application or process/);
  await expect(launch({ definitionName: 'Catalog' })).rejects.toThrow(/application or process/);
  await expect(launch({ definitionName: 'catalog', runtime: installed })).rejects.toThrow(/runtime changed/);
  expect(f.create).not.toHaveBeenCalled();
  const run = f.launch();
  const worker = await api.startStorageBootstrap({ ...run.options, runtime, definitionName: 'catalog' });
  try {
    expect(worker.attached).toBe(true);
    expect(run.consume).toHaveBeenCalledExactlyOnceWith(2);
  } finally { await worker.shutdown(); }
});

it.each(['unstaged', 'unconsumed', 'rejected'])('keeps the optional writer closed for %s', async reason => {
  const f = await fixture(), run = f.launch();
  if (reason === 'unstaged') run.prepareAttachment.mockResolvedValue({ staged: false });
  if (reason === 'unconsumed') { f.entry.hooks = { afterCreate: async () => {} }; f.configure(); }
  if (reason === 'rejected') run.consume.mockImplementation(count => { run.completion.resolve(false); return count; });
  const handle = await api.startStorageBootstrap(run.options);
  try {
    expect(handle.attached).toBe(false);
    expect(run.cancel).toHaveBeenCalledTimes(reason === 'unstaged' ? 0 : 1);
    expect(run.close).toHaveBeenCalledOnce();
  } finally { await handle.shutdown(); }
  expect(run.close).toHaveBeenCalledOnce();
});

it.each([true, false])('waits for a late attachment after cancel, hook failed = %s', async failed => {
  const f = await fixture(), run = f.launch();
  const cancelled = deferred<void>();
  const error = Error('hook rejected');
  run.consume.mockImplementation(count => count);
  run.cancel.mockImplementation(() => {
    cancelled.resolve();
    if (failed) throw Error('cancel rejected');
    return false;
  });
  if (failed) run.close.mockRejectedValue(Error('close rejected'));
  f.entry.hooks = { async afterCreate(app) {
    void f.root.consume(app, 2);
    if (failed) throw error;
  } };
  f.configure();
  const pending = api.startStorageBootstrap(run.options);
  await Promise.race([cancelled.promise, pending.then(() => { throw Error('Worker started before settlement'); })]);
  expect(run.close).not.toHaveBeenCalled();
  run.completion.resolve(true);
  if (failed) await expect(pending).rejects.toBe(error);
  else {
    const handle = await pending;
    expect(handle.attached).toBe(true);
    expect(run.close).not.toHaveBeenCalled();
    await handle.shutdown();
  }
  expect(run.cancel).toHaveBeenCalledOnce();
  expect(run.close).toHaveBeenCalledOnce();
});

it.each(['prepare', 'expired', 'settlement', 'start', 'revoked'])('closes once after %s failure', async reason => {
  const f = await fixture(), run = f.launch();
  const error = Error('operation failed');
  if (reason === 'prepare') run.prepareAttachment.mockRejectedValue(error);
  if (reason === 'expired') run.current.mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
  if (reason === 'settlement') run.consume.mockImplementation(count => { run.completion.reject(error); return count; });
  if (reason === 'start' || reason === 'revoked') {
    f.entry.hooks = {
      afterCreate: async app => { await f.root.consume(app, 2); },
      afterStart: async () => {
        if (reason === 'start') throw error;
        run.current.mockReturnValue(false);
      },
    };
    f.configure();
  }
  const pending = api.startStorageBootstrap(run.options);
  if (reason === 'expired' || reason === 'revoked') await expect(pending).rejects.toThrow(/owner not confirmed/);
  else await expect(pending).rejects.toBe(error);
  expect(run.cancel).toHaveBeenCalledTimes(reason === 'prepare' ? 0 : 1);
  expect(run.close).toHaveBeenCalledOnce();
});
