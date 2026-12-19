import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import BootstrapProcess from '../../src/orchestrator/bootstrap-process.js';
import { StandbyActivation } from '../../src/orchestrator/standby-activation.js';

const key = () => randomBytes(32).toString('hex');
const proof = (value: string) => createHash('sha256').update(value).digest('hex');
const service = (label: string) => ({ label, order: 'service' as const });
const scheduler = (label: string) => ({ label, order: 'scheduler' as const });

describe('owner activation of a deferred worker', () => {
  it('registers the activation entry in the PM method contract, outside the application service surface', async () => {
    const boot = new BootstrapProcess();
    expect(Reflect.getMetadata(Symbol.for('process:method:metadata'), BootstrapProcess.prototype, '__activateStandby'))
      .toMatchObject({ public: true });
    expect(boot.getExposedServices()).toEqual([]);
    await expect(boot.__activateStandby(key())).rejects.toThrow('No deferred standby');
    await boot.shutdown();
    await expect(boot.init({ bootstrapPath: 'unused' })).rejects.toThrow('initialized twice');
  });

  it('starts services before schedulers exactly once and never exposes the capability in the DI contract', async () => {
    const capability = key(), gate = new StandbyActivation(proof(capability),
      [service('feed'), scheduler('clock'), service('sink'), scheduler('cleanup')]);
    const calls: string[] = [];
    expect(Object.isFrozen(gate.context)).toBe(true);
    expect(JSON.stringify(gate)).not.toContain(capability);
    expect(Object.keys(gate.context).sort()).toEqual(['active', 'defer']);
    const { defer } = gate.context;
    defer('clock', () => { calls.push('clock'); }, 'scheduler');
    defer('feed', async () => { expect(gate.context.active).toBe(false); calls.push('feed'); });
    defer('cleanup', () => { calls.push('cleanup'); }, 'scheduler');
    defer('sink', () => { calls.push('sink'); });
    await expect(gate.activate(capability)).rejects.toThrow('not ready');
    gate.ready();
    expect(gate.health({ status: 'healthy' })).toMatchObject({ status: 'degraded', checks: [{ name: 'standby', message: 'ready' }] });
    expect(gate.health({ status: 'unhealthy' }).status).toBe('unhealthy');
    expect(() => defer('late', vi.fn())).toThrow('closed');
    await expect(gate.activate(key())).rejects.toThrow('capability');
    await expect(gate.activate(proof(capability))).rejects.toThrow('capability');
    expect(calls).toEqual([]);
    await Promise.all([gate.activate(capability), gate.activate(capability)]);
    await gate.activate(capability);
    expect(gate.context.active).toBe(true);
    expect(gate.health({ status: 'healthy' })).toEqual({ status: 'healthy' });
    expect(calls).toEqual(['feed', 'sink', 'clock', 'cleanup']);
    await expect(gate.activate(key())).rejects.toThrow('capability');
    await gate.close();
    expect(gate.context.active).toBe(false);
    await expect(gate.activate(capability)).rejects.toThrow('closed');
  });

  it('rejects missing grants, duplicate registrations and empty application startup', () => {
    for (const bad of [null, undefined, 'bad', 'g'.repeat(64)]) expect(() => new StandbyActivation(bad, [])).toThrow('capability');
    const gate = new StandbyActivation(key(), [service('db')]);
    expect(() => gate.ready()).toThrow('registration');
    gate.context.defer('db', vi.fn());
    expect(() => gate.context.defer('db', vi.fn())).toThrow('duplicate');
    expect(() => gate.ready()).toThrow('registration');
  });

  it('rejects incomplete admission before an HTTP worker is ready and before an imported worker runs', async () => {
    const capability = key(), tasks = [service('db'), scheduler('poll')], called = vi.fn();
    const http = new StandbyActivation(proof(capability), tasks);
    const worker = new StandbyActivation(proof(capability), tasks);
    tasks.pop();
    http.context.defer('db', called);
    expect(() => http.ready()).toThrow('Incomplete');
    await expect(http.activate(capability)).rejects.toThrow('not ready');
    worker.ready(async () => worker.context.defer('db', called));
    await expect(worker.activate(capability)).rejects.toThrow('Incomplete');
    await expect(worker.activate(capability)).rejects.toThrow('Incomplete');
    expect(called).not.toHaveBeenCalled();
  });

  it('rejects duplicate planned labels and a substituted task or phase', () => {
    expect(() => new StandbyActivation(key(), [service('db'), scheduler('db')])).toThrow('inventory');
    for (const label of ['db', 'other']) {
      const gate = new StandbyActivation(key(), [scheduler('db')]);
      expect(() => gate.context.defer(label, vi.fn())).toThrow('registration');
      expect(() => gate.ready()).toThrow('registration');
    }
  });

  it('retains a callback failure and never proceeds to schedulers', async () => {
    const capability = key(), gate = new StandbyActivation(proof(capability), [service('failing'), scheduler('timer')]);
    const failing = vi.fn(() => { throw Error('start failed'); }), late = vi.fn();
    gate.context.defer('failing', failing);
    gate.context.defer('timer', late, 'scheduler');
    gate.ready();
    await expect(gate.activate(capability)).rejects.toThrow('start failed');
    await expect(gate.activate(capability)).rejects.toThrow('start failed');
    expect(gate.health({ status: 'healthy' }).status).toBe('unhealthy');
    expect(failing).toHaveBeenCalledTimes(1);
    expect(late).not.toHaveBeenCalled();
  });

  it('waits for an in-flight start on shutdown and cancels the remaining tasks', async () => {
    const capability = key(), gate = new StandbyActivation(proof(capability), [service('a'), service('b')]);
    const late = vi.fn();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    gate.context.defer('a', () => pending);
    gate.context.defer('b', late);
    gate.ready();
    const start = gate.activate(capability);
    await Promise.resolve();
    const close = gate.close();
    finish();
    await expect(start).rejects.toThrow('interrupted');
    await close;
    expect(late).not.toHaveBeenCalled();
    expect(gate.context.active).toBe(false);
  });
});
