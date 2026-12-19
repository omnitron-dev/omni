import { describe, expect, it, vi } from 'vitest';
import type { IAppDefinition } from '../../src/config/types.js';
import type { InstalledRuntimeContext } from '../../src/runtime/context.js';
import { defineRequestOnly, openRequestOnly, type RequestOnlySpec } from '../../src/orchestrator/request-only.js';

function fixture() {
  const hook = vi.fn();
  const input: IAppDefinition = { name: 'catalog', version: '1', processes: [
    { name: 'http', module: './api.js', hooks: { beforeCreate: hook }, topology: { access: ['Images'] },
      transports: { http: { port: 3000 }, websocket: { port: 3001 } } },
    { name: 'image', module: './provider.js', instances: 2, topology: { expose: true } },
    { name: 'settle', module: './settle.js' },
  ] };
  const spec: RequestOnlySpec = { portOffset: 10000, processes: [
    { name: 'http', module: './api.js', instances: 1, provides: [], tasks: [{ label: 'refresh', order: 'scheduler' }] },
    { name: 'image', module: './provider.js', instances: 2, provides: ['Images'], tasks: [] },
  ] };
  const installed = { state: 'verified', entry: { mode: 'bootstrap' }, consumer: { app: 'catalog' } } as InstalledRuntimeContext;
  return { hook, input, spec, installed };
}

describe('a permanently request-only installed entry', () => {
  it('rejects an older adapter before any module load or caller hook and omits background children', () => {
    const { input, spec, hook } = fixture();
    const value = defineRequestOnly(input, spec);
    expect(value.processes.map(p => p.name)).toEqual(['http', 'image']);
    expect(value.processes[0]!.transports).toMatchObject({
      http: { port: 13000, host: '127.0.0.1' }, websocket: { port: 13001, host: '127.0.0.1' },
    });
    for (const process of value.processes) expect(() => process.hooks!.beforeCreate!()).toThrow('before module import');
    expect(() => value.hooks!.beforeCreate!()).toThrow('before module import');
    expect(hook).not.toHaveBeenCalled();
    expect(input.processes[0]!.transports!.http!.port).toBe(3000);
  });

  it('has no grant, callback replay or late registration, including on the next launch', () => {
    const { input, spec, installed } = fixture();
    const definition = defineRequestOnly(input, spec);
    const start = vi.fn();
    for (let i = 0; i < 2; ++i) {
      const passive = openRequestOnly(definition, installed, 'http');
      expect(Object.isFrozen(passive.context)).toBe(true);
      expect(Object.keys(passive.context).sort()).toEqual(['active', 'defer']);
      passive.context.defer('refresh', start, 'scheduler');
      passive.ready();
      expect(passive.context.active).toBe(false);
      expect(() => passive.context.defer('refresh', start, 'scheduler')).toThrow();
      expect(start).not.toHaveBeenCalled();
    }
    const provider = openRequestOnly(definition, installed, 'image');
    provider.ready();
    expect(provider.context.active).toBe(false);
    expect(() => provider.context.defer('unexpected', start)).toThrow();
  });

  it('refuses incomplete task inventories, copied metadata, a different app and unavailable proof', () => {
    const { input, spec, installed } = fixture();
    const definition = defineRequestOnly(input, spec);
    expect(() => openRequestOnly({ ...definition }, installed, 'http')).toThrow();
    expect(() => openRequestOnly(definition, { state: 'unavailable', reason: 'test' }, 'http')).toThrow();
    expect(() => openRequestOnly(definition, { ...installed, consumer: { app: 'other' } } as InstalledRuntimeContext, 'http')).toThrow();
    expect(() => openRequestOnly(definition, installed, 'settle')).toThrow();
    expect(() => openRequestOnly(definition, installed, 'http').ready()).toThrow('Incomplete');
    const child = openRequestOnly(definition, installed, 'http');
    expect(() => child.context.defer('refresh', vi.fn())).toThrow();
    expect(() => child.ready()).toThrow();
  });

  it('requires complete registration on every member of a fixed provider pool', () => {
    const { input, spec, installed } = fixture();
    spec.processes[1]!.tasks.push({ label: 'prune', order: 'scheduler' });
    const definition = defineRequestOnly(input, spec);
    const first = openRequestOnly(definition, installed, 'image');
    const second = openRequestOnly(definition, installed, 'image');
    const start = vi.fn();
    first.context.defer('prune', start, 'scheduler');
    first.ready();
    expect(() => second.ready()).toThrow('Incomplete');
    expect(start).not.toHaveBeenCalled();
  });

  it('rejects omitted providers, substituted modules, active workers and invalid port ranges', () => {
    const { input, spec } = fixture();
    const [http, image] = spec.processes;
    for (const processes of [[http!], [http!, { ...image!, provides: ['Other'] }],
      [{ ...http!, module: './settle.js' }, image!],
      [...spec.processes, { name: 'settle', module: './settle.js', instances: 1, provides: [], tasks: [] }]])
      expect(() => defineRequestOnly(input, { ...spec, processes })).toThrow();
    for (const portOffset of [0, -1, 1, 65000])
      expect(() => defineRequestOnly(input, { ...spec, portOffset })).toThrow();
  });
});
