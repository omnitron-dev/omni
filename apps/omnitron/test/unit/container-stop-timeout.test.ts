import type { Command } from '@xec-sh/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({ execute: vi.fn(), inspect: vi.fn() }));
vi.mock('@xec-sh/core', async original => {
  const xec = await original<typeof import('@xec-sh/core')>();
  return {
    ...xec,
    ExecutionEngine: class { execute = native.inspect; async dispose() {} },
    DockerAdapter: class extends xec.DockerAdapter {
      protected override executeDockerCommand(args: string[], command: Partial<Command>) {
        return native.execute(args, command);
      }
    },
  };
});

import { removeContainer, restartContainer, reviewedContainerState, stopContainer } from '../../src/infrastructure/container-runtime.js';

const id = 'a'.repeat(64);
const startedAt = '2026-03-01T10:11:12.000Z';
const observation = { Id: id, Name: '/owned-container', State: { Status: 'running', StartedAt: startedAt, Health: { Status: 'starting' } } };

beforeEach(() => {
  native.inspect.mockReset().mockResolvedValue({ stdout: JSON.stringify([observation]) });
  native.execute.mockReset().mockResolvedValue({ stdout: '', stderr: '', stdall: '', exitCode: 0, signal: null });
});

describe('Omnitron stop through the registry Xec adapter', () => {
  it.each([0, 45, 600])('preserves the requested %s-second grace period and allows acknowledgement time', async timeout => {
    await stopContainer('owned-container', timeout);
    expect(native.execute).toHaveBeenCalledWith(['stop', '--timeout', String(timeout), '--', 'owned-container'],
      expect.objectContaining({ timeout: expect.any(Number) }));
    expect(native.execute.mock.calls[0]![1].timeout).toBeGreaterThan(timeout * 1000);
  });

  it('keeps the public ten-second default', async () => {
    await stopContainer('owned-container');
    expect(native.execute.mock.calls[0]![0]).toEqual(['stop', '--timeout', '10', '--', id]);
  });

  it('reads the real generation and health without loading command output or environment', async () => {
    expect(await reviewedContainerState(id)).toMatchObject({ containerId: id, startedAt, health: 'starting' });
    const format = native.inspect.mock.calls[0]![0].args[3];
    expect(format).toContain('.State.StartedAt');
    expect(format).toContain('"Health"');
    expect(format).not.toMatch(/\.Env|\.Output|\.Log/);
  });

  it.each([[undefined, 180], [280, 280]])('keeps stateful shutdown grace %s through Xec stop and removal', async (value, seconds) => {
    native.inspect.mockResolvedValue({ stdout: JSON.stringify([{ ...observation, Mounts: [{ Type: 'volume', RW: true }], Config: { StopTimeout: value } }]) });
    const result = { stdout: '', stderr: '', exitCode: 0 };
    native.execute.mockResolvedValueOnce({ ...result, stdout: JSON.stringify({ ID: id, Names: 'owned-container' }) })
      .mockResolvedValue(result);
    await removeContainer(id, { graceful: true });
    expect(native.execute.mock.calls[1]![0]).toEqual(['stop', '--timeout', String(seconds), '--', id]);
    expect(native.execute.mock.calls[1]![1].timeout).toBeGreaterThan(seconds * 1000);
    expect(native.execute.mock.calls[2]![0]).toEqual(['rm', '--', id]);
    await restartContainer(id);
    expect(native.inspect.mock.calls.at(-1)![0]).toMatchObject({ args: ['container', 'restart', '--timeout', String(seconds), '--', id] });
  });

  it('refuses replacement even if the name matches', async () => {
    native.inspect.mockResolvedValueOnce({ stdout: JSON.stringify([{ ...observation, Id: 'b'.repeat(64) }]) });
    await expect(removeContainer(id, { graceful: true })).rejects.toThrow(/immutable/);
    expect(native.execute).not.toHaveBeenCalled();
  });

  it.each([-1, 0.5, 601, Number.NaN, Number.POSITIVE_INFINITY])('rejects invalid timeout %s before executing Docker', async timeout => {
    await expect(stopContainer('owned-container', timeout)).rejects.toThrow('Stop timeout must be an integer');
    expect(native.execute).not.toHaveBeenCalled();
  });

  it('does not acknowledge a Docker refusal as a successful stop', async () => {
    native.execute.mockResolvedValue({ stdout: '', stderr: 'daemon unavailable', stdall: '', exitCode: 1, signal: null });
    await expect(stopContainer('owned-container', 45)).rejects.toThrow('daemon unavailable');
  });
});
