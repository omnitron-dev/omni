import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { METADATA_KEYS } from '@omnitron-dev/titan/decorators';
import { validateAccessRequirements } from '@omnitron-dev/titan/netron/auth';
import { ProjectRpcService } from '../../src/services/project.rpc-service.js';
import { ProjectService } from '../../src/services/project.service.js';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { assertDispatchOwner, claimDispatch, inspectDispatch } from '../../src/project/deployment-dispatch.js';

it('persists a consumed dispatch across controller restart and fences registration in the journal transaction', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'omni-dispatch-'));
  const open = () => new DaemonStateStore(createNullLogger(), join(directory, 'controller.sqlite'));
  const scope = 'fixture/prod', digest = 'a'.repeat(64);
  const key = 'release:deployment:' + scope + ':' + digest;
  let store = open();
  try {
    const issued = inspectDispatch(store, scope, digest)!;
    expect(issued.attempt).toBe(0);
    claimDispatch(store, scope, digest, issued);
    await store.dispose();
    store = open();
    const resumed = inspectDispatch(store, scope, digest)!;
    expect(resumed.attempt).toBe(1);
    expect(() => claimDispatch(store, scope, digest, issued)).toThrow(/consumed/);
    claimDispatch(store, scope, digest, resumed);
    const register = (dispatch: typeof issued) => store.kvUpdateSync(key, () => {
      assertDispatchOwner(store, scope, dispatch);
      return { phase: 'stopping' };
    });
    expect(() => register(issued)).toThrow(/changed/);
    expect(store.kvGetSync(key)).toBeNull();
    expect(register(resumed)).toEqual({ phase: 'stopping' });
    expect(inspectDispatch(store, scope, digest)).toBeUndefined();
    expect(() => claimDispatch(store, scope, digest, { ...resumed, attempt: 2 })).toThrow(/registered/);
    expect(() => register(resumed)).toThrow(/changed/);
    expect(store.kvGetSync(key)).toEqual({ phase: 'stopping' });
  } finally {
    await store.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('routes the admin RPC through the real controller admission and records only one stop after pre-registration refusal', async () => {
  const rule = Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, ProjectRpcService.prototype, 'dispatchReviewedRelease');
  for (const role of ['viewer', 'operator', 'admin'])
    expect(validateAccessRequirements({ roles: [role], permissions: [] }, rule).allowed).toBe(role === 'admin');
  const directory = mkdtempSync(join(tmpdir(), 'omni-dispatch-rpc-'));
  const store = new DaemonStateStore(createNullLogger(), join(directory, 'controller.sqlite'));
  const scope = { project: 'fixture', stack: 'prod' }, key = 'fixture/prod';
  const digest = 'c'.repeat(64), priorSelection = 'f'.repeat(64);
  const request = { ...scope, release: 'next' };
  const selected = { nodeId: 'node-a', host: '192.0.2.1', port: 9700, release: 'old' };
  const review = { ...request, nodeId: selected.nodeId, digest, stop: { digest: 'd'.repeat(64) } };
  const proof = { review, priorSelection, previous: {}, next: {} };
  const check = vi.fn(async () => proof);
  const stopStack = vi.fn(async () => { throw Error('stubbed stop'); });
  const service = Object.assign(Object.create(ProjectService.prototype), {
    daemonStateStore: store, resolveProjectStack: async () => request, requireNoColdBatch: async () => {},
    placement: () => ({ activated: true, selected, receipt: { digest: priorSelection } }),
    rememberRemoteSource: vi.fn(), reviewReleaseDeployment: check, stopStack,
  });
  const rpc = new ProjectRpcService(service);
  try {
    const admission = await rpc.checkRelease(request);
    expect(admission.dispatch, admission.because).toEqual({ protocol: 1, review: digest, attempt: 0 });
    const first = { ...request, observeRefusal: true as const, review: digest, dispatch: admission.dispatch! };
    await expect(rpc.dispatchReviewedRelease({ ...first, review: 'b'.repeat(64) })).rejects.toThrow(/single-use/);
    check.mockRejectedValueOnce(Error('not yet admitted'));
    await expect(rpc.dispatchReviewedRelease(first)).rejects.toThrow(/not yet admitted/);
    await expect(rpc.dispatchReviewedRelease(first)).rejects.toThrow(/consumed/);
    expect(stopStack).not.toHaveBeenCalled();
    const next = (await rpc.checkRelease(request)).dispatch!;
    expect(next.attempt).toBe(1);
    const results = await Promise.allSettled([rpc.dispatchReviewedRelease({ ...first, dispatch: next }),
      rpc.dispatchReviewedRelease({ ...first, dispatch: next })]);
    for (const result of results) expect(result).toMatchObject({ status: 'rejected', reason: Error('stubbed stop') });
    expect(stopStack).toHaveBeenCalledTimes(1);
    expect(store.kvGetSync('release:deployment:' + key + ':' + digest)).toMatchObject({ phase: 'stopping', review });
    expect((await rpc.checkRelease(request)).dispatch).toBeUndefined();
    await expect(rpc.dispatchReviewedRelease({ ...first, dispatch: next })).rejects.toThrow(/registered/);
    expect(stopStack).toHaveBeenCalledTimes(1);
  } finally {
    await store.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});
