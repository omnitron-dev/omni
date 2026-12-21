import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { GatewayHandoff, type GatewayGeneration, type GatewayWitness, type InstalledGatewayTransfer } from '../../src/infrastructure/gateway-handoff.js';
import { releaseTreeDigest } from '../../src/release/runtime-provenance.js';
import { selectDirectGatewayBuild } from '../../src/infrastructure/gateway-static-selector.js';

const scope = { project: 'sample', stack: 'public' };
const live = 'live-sample-public', current = 'current-sample-public';
const roots: string[] = [];
afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { force: true, recursive: true });
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'routes-')));
  roots.push(root);
  await chmod(root, 0o755);
  async function slot(letter: 'a' | 'b'): Promise<GatewayGeneration> {
    const build = letter.repeat(16);
    const dir = join(root, build);
    await mkdir(dir);
    await chmod(dir, 0o755);
    await writeFile(join(dir, 'index.html'), letter);
    const generation = randomUUID();
    return { slot: letter, manifestSha256: letter.repeat(64), build, tree: await releaseTreeDigest(dir, true),
      inventory: '1'.repeat(64), owner: 'node-1', listeners: { api: generation, stream: generation } };
  }
  const a = await slot('a'), b = await slot('b');
  const gateway = new GatewayHandoff(root, scope);
  await symlink(a.build, join(root, current));
  const seen: string[] = [];
  const witness: GatewayWitness = async ({ generation }, phase) => { seen.push(phase + '-' + generation.slot); };
  const before = await gateway.adopt(a, witness);
  const read = async () => Promise.all([readFile(join(root, current, 'index.html'), 'utf8'),
    readlink(join(root, live, 'api.sock')), readlink(join(root, live, 'stream.sock'))]);
  return { root, a, b, gateway, before, witness, seen, read };
}

function fresh(generation: GatewayGeneration) {
  const api = randomUUID();
  return { ...generation, listeners: { api, stream: api } };
}

function operation(state: Awaited<ReturnType<typeof fixture>>, from: GatewayGeneration, to: GatewayGeneration,
  initial = false, revision = 1) {
  const allocation = (slot: GatewayGeneration, phase: 'running' | 'standby') => {
    const stack = slot.slot === 'a' ? 'deployed' : 'deployed-b';
    return { project: 'sample', stack, phase, revision: phase === 'running' ? revision : 1,
      apps: [{ name: 'sample/' + stack + '/api', generation: slot.listeners['api']! }] };
  };
  const plan = allocation(from, 'running'), candidate = allocation(to, initial ? 'running' : 'standby');
  let retired = false;
  const retire = vi.fn(async () => {
    retired = true;
    return { fingerprint: '1'.repeat(64), processes: 1 };
  });
  const drain = vi.fn(async () => { expect((await state.read())[0]).toBe(to.slot); });
  const transfer: InstalledGatewayTransfer = {
    stop: { plan, operationId: randomUUID() }, candidate, drain, admit: vi.fn(async () => {}),
    listeners: [{ app: candidate.apps[0]!.name, process: 'http', pid: 2, operations: ['catalog.read', 'orders.submit'] }],
    probe: async (_app, _process, challenge) => ({
      challenge, pid: 2, manifestSha256: to.manifestSha256, ready: ['catalog.read', 'orders.submit'],
    }),
    execution: {
      retireInstalledPredecessor: retire,
      async inspectStackExecution({ stack }) {
        if (stack === plan.stack) return retired ? { ...plan, revision: plan.revision + 1, phase: 'stopped' } : plan;
        return retired && candidate.phase === 'standby'
          ? { ...candidate, revision: candidate.revision + 1, phase: 'running' } : candidate;
      },
      getApp(name) {
        const first = name === plan.apps[0]!.name;
        const generation = (first ? plan : candidate).apps[0]!.generation;
        return { name, generation, status: 'online', pid: first ? 1 : 2, instances: 1, mode: 'bootstrap',
          cpu: 0, memory: 0, uptime: 1, port: null, critical: false, restarts: 0,
          processes: [{ name: 'http', type: 'server', pid: first ? 1 : 2, status: 'online', cpu: 0, memory: 0,
            uptime: 1, restarts: 0, instances: 1, declaredInstances: 1 }],
          release: { state: 'confirmed', releaseId: first ? 'old' : 'new', observedAt: new Date().toISOString(),
            artifactSha256: '1'.repeat(64), manifestSha256: (first ? from : to).manifestSha256,
            basis: 'verified-launch', launchId: generation } };
      },
    },
  };
  return { transfer, retire, drain };
}

async function installed() {
  const state = await fixture();
  const step = operation(state, state.a, state.b, true);
  const run = () => state.gateway.switch(state.before.id, state.b, state.witness, step.transfer);
  return { ...state, ...step, run };
}

it('returns with a fresh worker generation, joins a lost reply, and switches forward again', async () => {
  const state = await installed();
  const { root, a, b, run, read, witness } = state;
  const original = await read();
  const active = await run();
  const returned = fresh(a);
  const back = operation(state, b, returned);
  const retry = () => new GatewayHandoff(root, scope).switch(active.id, returned, witness, back.transfer);
  back.retire.mockRejectedValueOnce(Error('lost reverse reply'));
  await expect(retry()).rejects.toThrow('lost reverse reply');
  expect(await read()).toEqual(original);
  await expect(new GatewayHandoff(root, scope).switch(active.id, returned, witness, operation(state, b, returned).transfer))
    .rejects.toThrow('exact installed worker transfer');
  const again = await retry();
  expect(await retry()).toEqual(again);
  expect(back.retire).toHaveBeenCalledTimes(2);
  expect(back.drain).toHaveBeenCalledTimes(2);
  expect(back.drain).toHaveBeenLastCalledWith(active);
  expect(back.retire.mock.calls[0]).toEqual(back.retire.mock.calls[1]);
  expect(again.id).not.toBe(state.before.id);
  const next = fresh(b);
  const stale = operation(state, returned, next);
  await expect(state.gateway.switch(again.id, next, witness, stale.transfer)).rejects.toThrow('inventories');
  expect(stale.drain).not.toHaveBeenCalled();
  const forward = operation(state, returned, next, false, 2);
  const result = await state.gateway.switch(again.id, next, witness, forward.transfer);
  expect(result.id).not.toBe(active.id);
  expect((await read())[0]).toEqual('b');
  expect(forward.retire).toHaveBeenCalledTimes(1);
});

it('keeps the worker fence across failed and interrupted reverse handoffs', async () => {
  const state = await installed();
  const { root, a, b, run, read, witness } = state;
  const active = await run(), serving = await read();
  for (const interrupted of [false, true]) {
    const back = fresh(a);
    const { transfer, drain, retire } = operation(state, b, back);
    drain.mockRejectedValueOnce(Error('requests outstanding'));
    const gateway = new GatewayHandoff(root, scope);
    await expect(gateway.switch(active.id, back, async (selection, phase) => {
      if (interrupted && phase === 'return') throw Error('temporary loss of owner');
      await witness(selection, phase);
    }, transfer)).rejects.toThrow(interrupted ? 'requires reconciliation' : 'requests outstanding');
    const restarted = new GatewayHandoff(root, scope);
    expect(await restarted.recover(witness)).toEqual(active);
    await expect(restarted.switch(active.id, fresh(a), witness)).rejects.toThrow('requires a worker transfer');
    await expect(restarted.switch(active.id, back, witness, transfer)).rejects.toThrow('already rolled back');
    expect(await read()).toEqual(serving);
    expect(retire).not.toHaveBeenCalled();
  }
  const back = fresh(a);
  await state.gateway.switch(active.id, back, witness, operation(state, b, back).transfer);
  expect((await read())[0]).toEqual('a');
});

it('rejects retired generation IDs, reused operation IDs, and active targets before changing the route', async () => {
  const state = await installed();
  const { a, b, run, read, witness, gateway } = state;
  const active = await run(), serving = await read();
  const back = fresh(a);
  const stale = operation(state, b, a);
  const reused = operation(state, b, back);
  reused.transfer.stop.operationId = state.transfer.stop.operationId;
  const wrong = operation(state, b, back, true);
  for (const op of [stale, reused, wrong]) {
    await expect(gateway.switch(active.id, op === stale ? a : back, witness, op.transfer)).rejects.toThrow();
    expect(op.drain).not.toHaveBeenCalled();
    expect(op.retire).not.toHaveBeenCalled();
    expect(await read()).toEqual(serving);
  }
  const current = await gateway.switch(active.id, back, witness, operation(state, b, back).transfer);
  const forward = fresh(b);
  const before = await read();
  const third = operation(state, back, forward, false, 2);
  third.transfer.stop.operationId = state.transfer.stop.operationId;
  await expect(gateway.switch(current.id, forward, witness, third.transfer)).rejects.toThrow('already used');
  expect(await read()).toEqual(before);
  expect(third.drain).not.toHaveBeenCalled();
});

it('requires a complete fresh operation answer from the reviewed listener before changing the route', async () => {
  const { run, transfer, read, b, retire, drain } = await installed();
  const original = await read();
  const listeners = transfer.listeners;
  for (const incomplete of [[], [...listeners, ...listeners], [{ ...listeners[0]!, operations: [] }]]) {
    transfer.listeners = incomplete;
    await expect(run()).rejects.toThrow('operation review');
  }
  transfer.listeners = listeners;
  for (const mismatch of [{ pid: 1 }, { challenge: 'cached' }, { manifestSha256: 'f'.repeat(64) },
    { ready: ['catalog.read'] }, { ready: ['orders.submit', 'orders.submit'] }]) {
    transfer.probe = async (_app, _process, challenge) => ({
      challenge, pid: 2, manifestSha256: b.manifestSha256, ready: ['catalog.read', 'orders.submit'], ...mismatch,
    });
    await expect(run()).rejects.toThrow('required operations');
  }
  expect(await read()).toEqual(original);
  expect(drain).not.toHaveBeenCalled();
  expect(retire).not.toHaveBeenCalled();
});

it.each(['forward', 'return'])('keeps the predecessor when the selected socket fails during the first %s drain', async direction => {
  const state = await installed();
  const { root, gateway, a, b, witness, read } = state;
  const returning = direction === 'return';
  const before = returning ? await state.run() : state.before;
  const next = returning ? fresh(a) : b;
  const { transfer, drain, retire } = returning ? operation(state, b, next) : state;
  const original = await read();
  await expect(gateway.switch(before.id, next, async (selection, phase) => {
    await witness(selection, phase);
    if (phase === 'serving' && selection.generation.slot === next.slot && drain.mock.calls.length)
      throw Error('selected socket disappeared during drain');
  }, transfer)).rejects.toThrow('selected socket disappeared during drain');
  expect(drain).toHaveBeenCalledTimes(1);
  expect(retire).not.toHaveBeenCalled();
  expect(await read()).toEqual(original);
  expect(await new GatewayHandoff(root, scope).recover(witness)).toEqual(before);
});

it('restores service if an operation becomes unavailable while draining the prior generation', async () => {
  const { run, transfer, read, drain, retire } = await installed();
  const original = await read();
  const answer = transfer.probe;
  transfer.probe = async (...args) => drain.mock.calls.length ? { ready: [] } : answer(...args);
  await expect(run()).rejects.toThrow('required operations');
  expect(await read()).toEqual(original);
  expect(retire).not.toHaveBeenCalled();
});

it('requires proof of retirement before accepting the route or permitting a reverse handoff', async () => {
  const state = await installed();
  const { transfer, run, b, a, retire, read, gateway, witness } = state;
  const inspect = transfer.execution.inspectStackExecution;
  transfer.execution.inspectStackExecution = async target =>
    target.stack === transfer.stop.plan.stack ? transfer.stop.plan : inspect(target);
  await expect(run()).rejects.toThrow('allocation changed');
  const selected = await gateway.selected();
  expect((await read())[0]).toBe('b');
  const next = fresh(a);
  const reverse = operation(state, b, next);
  await expect(gateway.switch(selected.id, next, witness, reverse.transfer)).rejects.toThrow('exact installed worker transfer');
  expect(reverse.retire).not.toHaveBeenCalled();
  transfer.execution.inspectStackExecution = inspect;
  expect(await run()).toEqual(selected);
  expect(retire).toHaveBeenCalledTimes(2);
  expect(retire.mock.calls[0]).toEqual(retire.mock.calls[1]);
});

it('confirms the exact promoted listener without requiring another readiness challenge', async () => {
  const { run, transfer, retire } = await installed();
  const { execution, listeners, probe } = transfer;
  const challenge = vi.fn(async (...args: Parameters<typeof probe>) => {
    if (retire.mock.calls.length) throw Error('Unavailable after promotion');
    return probe(...args);
  });
  transfer.probe = challenge;
  const receipt = await run();
  expect(await run()).toEqual(receipt);
  expect(challenge).toHaveBeenCalledTimes(2);
  transfer.listeners = [{ ...listeners[0]!, operations: ['catalog.read'] }];
  await expect(run()).rejects.toThrow('transfer identity changed');
  transfer.listeners = listeners;
  const getApp = execution.getApp;
  execution.getApp = name => {
    const info = getApp(name);
    if (info?.processes?.[0]) info.processes[0].pid = 3;
    return info;
  };
  await expect(run()).rejects.toThrow('differs from its operation review');
  execution.getApp = name => {
    const info = getApp(name);
    return info && { ...info, name: 'wrong-application' };
  };
  await expect(run()).rejects.toThrow('lost its confirmed gateway listeners');
  execution.getApp = getApp;
  const inspect = execution.inspectStackExecution;
  execution.inspectStackExecution = async target => {
    const plan = await inspect(target);
    return plan.stack === transfer.candidate.stack ? { ...plan, revision: plan.revision + 1 } : plan;
  };
  await expect(run()).rejects.toThrow('allocation changed');
  expect(retire).toHaveBeenCalledTimes(1);
});

it('rejects a cached readiness answer after the first probe and rechecks the child PID after a live answer', async () => {
  const { transfer, read, run, retire, drain } = await installed();
  const original = await read();
  const probe = transfer.probe;
  const current = transfer.execution.getApp;
  let changed = false;
  transfer.execution.getApp = app => {
    const info = current(app);
    if (changed && info?.processes?.[0]) info.processes[0].pid = 3;
    return info;
  };
  transfer.probe = async (...args) => {
    const answer = await probe(...args);
    changed = true;
    return answer;
  };
  await expect(run()).rejects.toThrow('differs from its operation review');
  expect(drain).not.toHaveBeenCalled();
  changed = false;
  let cached: unknown;
  transfer.probe = async (...args) => cached ??= await probe(...args);
  await expect(run()).rejects.toThrow('required operations');
  expect(await read()).toEqual(original);
  expect(retire).not.toHaveBeenCalled();
});

it('refuses native sockets on an owner without listener evidence before publication', async () => {
  const { run, transfer, read, retire, drain } = await installed();
  const first = await read();
  transfer.sockets = { container: 'c'.repeat(64), volume: 'edge', offset: 10000, ports: { api: 4401, stream: 4402 } };
  await expect(run()).rejects.toThrow('Missing gateway topology evidence');
  expect(await read()).toEqual(first);
  expect(drain).not.toHaveBeenCalled();
  expect(retire).not.toHaveBeenCalled();
});

it('automatically restores all routes on a drain failure, without retiring workers', async () => {
  const { read, drain, run, retire } = await installed();
  const previous = await read();
  drain.mockRejectedValueOnce(Error('requests outstanding'));
  await expect(run()).rejects.toThrow('requests outstanding');
  expect(await read()).toEqual(previous);
  expect(retire).not.toHaveBeenCalled();
});

it('rechecks live membership after draining the predecessor', async () => {
  const { drain, transfer, read, run, retire } = await installed();
  const previous = await read();
  drain.mockImplementationOnce(async () => { transfer.candidate.apps[0]!.generation = randomUUID(); });
  await expect(run()).rejects.toThrow('allocation changed');
  expect(await read()).toEqual(previous);
  expect(retire).not.toHaveBeenCalled();
});

it('only rejoins the pinned owner operation after uncertain retirement and never repeats a confirmed transfer', async () => {
  const { gateway, witness, before, b, read, drain, run, retire, transfer } = await installed();
  retire.mockRejectedValueOnce(Error('lost reply'));
  await expect(run()).rejects.toThrow('lost reply');
  expect((await read())[0]).toBe('b');
  await expect(gateway.recover(witness)).rejects.toThrow('exact installed worker transfer');
  await expect(gateway.switch(before.id, b, witness, { ...transfer, stop: { ...transfer.stop, operationId: randomUUID() } }))
    .rejects.toThrow('exact installed worker transfer');
  vi.mocked(transfer.admit).mockRejectedValueOnce(Error('renewal unavailable'));
  await expect(run()).rejects.toThrow('renewal unavailable');
  // A crash can also occur after durable dispatch intent but before the
  // first owner call. The original generation is still running here.
  const probe = transfer.probe;
  transfer.probe = async () => ({ ready: [] });
  await expect(run()).rejects.toThrow('required operations');
  await expect(gateway.recover(witness)).rejects.toThrow('exact installed worker transfer');
  transfer.probe = probe;
  expect((await read())[0]).toBe('b');
  expect(retire).toHaveBeenCalledTimes(1);
  const receipt = await run();
  expect(await run()).toEqual(receipt);
  expect(drain).toHaveBeenCalledTimes(2);
  expect(drain).toHaveBeenLastCalledWith(before);
  expect(retire).toHaveBeenCalledTimes(2);
  expect(retire.mock.calls[0]).toEqual(retire.mock.calls[1]);
  expect((await read())[0]).toBe('b');
});

it('keeps an uncertain delegation pinned until the live route and its drain are witnessed again', async () => {
  const { root, before, b, witness, transfer, drain, retire, run } = await installed();
  retire.mockRejectedValueOnce(Error('lost reply'));
  await expect(run()).rejects.toThrow('lost reply');
  const gateway = new GatewayHandoff(root, scope);
  const selected = await gateway.selected();
  const retry = (attest: GatewayWitness) => gateway.switch(before.id, b, attest, transfer);
  const unavailable: GatewayWitness = async (route, phase) => {
    expect(route).toEqual(selected);
    expect(phase).toBe('serving');
    throw Error('selected socket unavailable');
  };
  await expect(retry(unavailable)).rejects.toThrow('selected socket unavailable');
  expect(drain).toHaveBeenCalledTimes(1);
  drain.mockRejectedValueOnce(Error('requests outstanding'));
  await expect(retry(witness)).rejects.toThrow('requests outstanding');
  expect(drain).toHaveBeenLastCalledWith(before);
  await expect(retry(vi.fn(unavailable).mockImplementationOnce(witness))).rejects.toThrow('selected socket unavailable');
  expect(drain).toHaveBeenCalledTimes(3);
  expect(retire).toHaveBeenCalledTimes(1);
  expect(await gateway.selected()).toEqual(selected);
  await expect(gateway.recover(witness)).rejects.toThrow('exact installed worker transfer');
  expect(await retry(witness)).toEqual(selected);
  expect(retire).toHaveBeenCalledTimes(2);
  expect(retire.mock.calls[0]).toEqual(retire.mock.calls[1]);
});

it.each(['source', 'candidate'] as const)('refuses to repeat retirement when the %s changes during final admission', async side => {
  const { gateway, run, witness, transfer, retire, drain } = await installed();
  retire.mockRejectedValueOnce(Error('lost reply'));
  await expect(run()).rejects.toThrow('lost reply');
  const selected = await gateway.selected();
  const inspected = side === 'source' ? transfer.stop.plan : transfer.candidate;
  vi.mocked(transfer.admit).mockImplementation(async () => {
    if (drain.mock.calls.length > 1) inspected.revision++;
  });
  await expect(run()).rejects.toThrow('allocation changed');
  expect(retire).toHaveBeenCalledTimes(1);
  expect(await gateway.selected()).toEqual(selected);
  await expect(gateway.recover(witness)).rejects.toThrow('exact installed worker transfer');
});

it('requires fresh operation readiness after repeating a drain', async () => {
  const { gateway, run, witness, transfer, retire, drain } = await installed();
  retire.mockRejectedValueOnce(Error('lost reply'));
  await expect(run()).rejects.toThrow('lost reply');
  const selected = await gateway.selected();
  const answer = transfer.probe;
  transfer.probe = async (...args) => drain.mock.calls.length > 1 ? { ready: [] } : answer(...args);
  await expect(run()).rejects.toThrow('required operations');
  expect(retire).toHaveBeenCalledTimes(1);
  expect(await gateway.selected()).toEqual(selected);
  await expect(gateway.recover(witness)).rejects.toThrow('exact installed worker transfer');
});

it('does not drain or retire on a changed selection during the renewed socket witness', async () => {
  const { root, gateway, before, b, transfer, retire, drain, run } = await installed();
  retire.mockRejectedValueOnce(Error('lost reply'));
  await expect(run()).rejects.toThrow('lost reply');
  await expect(gateway.switch(before.id, b, async () => {
    await unlink(join(root, live));
    await symlink('routes-sample-public/' + before.id, join(root, live));
  }, transfer)).rejects.toThrow('Gateway changed during acceptance');
  expect(drain).toHaveBeenCalledTimes(1);
  expect(retire).toHaveBeenCalledTimes(1);
  await expect(run()).rejects.toThrow('Gateway lost selection');
});

it.each(['stopping', 'stopped'] as const)('only rejoins the recorded retirement once the predecessor is %s', async phase => {
  const { run, retire, drain, transfer } = await installed();
  retire.mockRejectedValueOnce(Error('lost reply'));
  await expect(run()).rejects.toThrow('lost reply');
  const { execution, stop: { plan } } = transfer;
  const inspect = execution.inspectStackExecution;
  execution.inspectStackExecution = async scope => scope.stack === plan.stack && retire.mock.calls.length === 1
    ? { ...plan, phase, revision: plan.revision + 1 } : inspect(scope);
  transfer.probe = vi.fn(async () => { throw Error('unexpected probe'); });
  const accepted = await run();
  expect(await run()).toEqual(accepted);
  expect(transfer.probe).not.toHaveBeenCalled();
  expect(drain).toHaveBeenCalledTimes(1);
  expect(retire).toHaveBeenCalledTimes(2);
  expect(retire.mock.calls[0]).toEqual(retire.mock.calls[1]);
});

it('restores the old gateway if the final admission expires before the owner can receive a grant', async () => {
  const { root, run, transfer, witness, before, retire, read } = await installed();
  const original = await read();
  const admit = vi.mocked(transfer.admit);
  admit.mockImplementation(async () => {
    if (admit.mock.calls.length === 3) throw Error('expired before dispatch');
  });
  await expect(run()).rejects.toThrow('expired before dispatch');
  expect(retire).not.toHaveBeenCalled();
  expect(await read()).toEqual(original);
  expect(await new GatewayHandoff(root, scope).recover(witness)).toEqual(before);
});

it('cannot reverse a committed worker transfer by changing only the public route after restart', async () => {
  const { root, a, run, witness, retire, read } = await installed();
  const current = await run();
  const serving = await read();
  const recovered = new GatewayHandoff(root, scope);
  await expect(recovered.switch(current.id, a, witness)).rejects.toThrow('requires a worker transfer');
  await expect(recovered.switch(current.id, { ...a, manifestSha256: 'c'.repeat(64) }, witness))
    .rejects.toThrow('requires a worker transfer');
  expect(await recovered.recover(witness)).toEqual(current);
  expect(await read()).toEqual(serving);
  expect(retire).toHaveBeenCalledTimes(1);
});

it('publishes the entire verified gateway in one rename and joins a lost reply', async () => {
  const { root, a, b, gateway, before, witness, read } = await fixture();
  const old = await read();
  expect(old).toEqual(['a', '/run/omnitron/upstreams/api.sock', '/run/omnitron/upstreams/stream.sock']);
  const next = await gateway.switch(before.id, b, async (selection, phase) => {
    if (phase === 'standby') expect(await read()).toEqual(old);
    return witness(selection, phase);
  });
  expect(await gateway.preservationId(join(root, b.build), b.tree)).toBe(next.id);
  await expect(selectDirectGatewayBuild(root, current, a.build)).rejects.toThrow(/reserved/);
  await expect(gateway.preservationId(join(root, a.build), a.tree)).rejects.toThrow(/changed/);
  expect(await read()).toEqual(['b', '/run/omnitron/upstreams/b/api.sock', '/run/omnitron/upstreams/b/stream.sock']);
  expect(await new GatewayHandoff(root, scope).switch(before.id, b, witness)).toEqual(next);
  await expect(gateway.switch(before.id, a, witness)).rejects.toThrow(/Incompatible/);
  expect(await gateway.switch(next.id, a, witness)).toEqual(before);
  expect(await gateway.switch(next.id, a, witness)).toEqual(before);
  await expect(gateway.switch(before.id, b, witness)).rejects.toThrow(/rolled back/);
  expect(await read()).toEqual(old);
});

it('returns both listeners and the portal after rejection, then blocks that failed operation', async () => {
  const { root, b, gateway, before, witness, read, seen } = await fixture();
  const old = await read();
  await expect(gateway.switch(before.id, b, async (selection, phase) => {
    await witness(selection, phase);
    if (phase === 'serving' && selection.generation.slot === 'b') {
      expect((await read())[0]).toBe('b');
      throw Error('failed confirmation');
    }
  })).rejects.toThrow('failed confirmation');
  expect(seen.slice(-4)).toEqual(['standby-b', 'serving-b', 'return-a', 'serving-a']);
  expect(await read()).toEqual(old);
  await expect(new GatewayHandoff(root, scope).switch(before.id, b, witness)).rejects.toThrow(/already rolled back/);
});

it('restores a known good route even when the failed candidate lost its descriptor', async () => {
  const { root, gateway, before, b, read } = await fixture();
  const old = await read();
  await expect(gateway.switch(before.id, b, async (selection, phase) => {
    if (phase === 'serving' && selection.generation.slot === 'b')
      await unlink(join(root, 'routes-sample-public', selection.id, 'generation.json'));
  })).rejects.toThrow(/ENOENT/);
  expect(await gateway.selected()).toEqual(before);
  expect(await read()).toEqual(old);
});

it('retains the pending receipt on an unverified return and reconciles after restart', async () => {
  const { root, b, gateway, before, witness, read } = await fixture();
  const old = await read();
  await expect(gateway.switch(before.id, b, async (selection, phase) => {
    if (phase === 'return' || (selection.generation.slot === 'b' && phase === 'serving')) throw Error('owner unavailable');
  })).rejects.toThrow(/requires reconciliation/);
  const reloaded = new GatewayHandoff(root, scope);
  await expect(reloaded.preservationId(join(root, b.build), b.tree)).rejects.toThrow(/reconciliation/);
  expect(await reloaded.recover(witness)).toEqual(before);
  expect(await reloaded.recover(witness)).toEqual(before);
  expect(await read()).toEqual(old);
});

it('rejects drift, a changed route or missing standby health without exposing any new generation', async () => {
  const { root, a, b, gateway, before, witness, read } = await fixture();
  const old = await read();
  for (const override of [{ inventory: '2'.repeat(64) }, { owner: 'node-2' }, { slot: a.slot },
    { tree: a.tree }, { listeners: a.listeners }, { listeners: { api: 'new' } }, { build: '..' }]) {
    await expect(gateway.switch(before.id, { ...b, ...override }, witness)).rejects.toThrow();
  }
  await expect(gateway.switch(before.id, b, async (candidate, phase) => {
    if (phase === 'standby') {
      const route = join(root, 'routes-sample-public', candidate.id, 'api.sock');
      await unlink(route);
      await symlink('/tmp/unverified.sock', route);
    }
  })).rejects.toThrow(/binding changed/);
  expect(await read()).toEqual(old);
});

it('recovers one selector without exposing a different project or mixed slot', async () => {
  const { root, gateway, a, before } = await fixture();
  const check = vi.fn(async () => {});
  expect(() => new GatewayHandoff(root, { project: '../other', stack: 'public' })).toThrow(/scope/);
  await unlink(join(root, current));
  await symlink(a.build, join(root, current));
  await expect(gateway.preservationId(join(root, a.build), a.tree)).rejects.toThrow(/selector/);
  expect(await gateway.adopt(a, check)).toEqual(before);
  expect(check.mock.calls).toEqual([[before, 'serving'], [before, 'attached']]);
});

it('binds the review to the listener generation even when the public files do not change', async () => {
  const { root, gateway, a, b, before, witness } = await fixture();
  const path = join(root, a.build);
  expect(await gateway.preservationId(path, a.tree)).toBe(before.id);
  const next = await gateway.switch(before.id, { ...b, build: a.build, tree: a.tree }, witness);
  expect(await gateway.preservationId(path, a.tree)).toBe(next.id);
  expect(next.id).not.toBe(before.id);
});
