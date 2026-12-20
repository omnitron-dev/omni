import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { RollbackFacts } from '../../src/runtime/rollback.js';

const manifestSha256 = 'f'.repeat(64);
const fact = 'service.read-only.v1';
const input = { app: 'api', manifestSha256, pid: process.pid, requiredFacts: [fact], challenge: randomUUID() };
const failure = 'Unconfirmed rollback facts';
const create = () => new RollbackFacts(input.app, manifestSha256);

describe('verified bootstrap rollback predicates', () => {
  it('requires a startup observation and checks each subsequent request', () => {
    const gate = create();
    const inspect = vi.fn(() => true);
    gate.context.register(fact, inspect);
    expect(() => gate.inspect(input)).toThrow(failure);
    gate.ready();
    const { requiredFacts, ...query } = input;
    expect(gate.inspect(input)).toEqual({ ...query, facts: requiredFacts });
    expect(inspect).toHaveBeenCalledTimes(3);
    inspect.mockReturnValueOnce(false);
    expect(() => gate.inspect(input)).toThrow(failure);
    expect(() => gate.inspect(input)).toThrow(failure);
  });

  it('never attests a later change as the startup mode, even if the process is now ready', () => {
    for (const index of [1, 2]) {
      const gate = create();
      let count = 0;
      gate.context.register(fact, () => ++count !== index);
      gate.ready();
      expect(() => gate.inspect(input)).toThrow(failure);
    }
  });

  it('retains no eligible proof on invalid registration, async code or provider failure', () => {
    for (const inspect of [
      () => { throw Error('sensitive data'); },
      () => 'true', async () => true, async () => { throw Error('sensitive data'); }, null,
    ]) {
      const gate = create();
      Reflect.apply(gate.context.register, undefined, [fact, inspect]);
      gate.ready();
      expect(() => gate.inspect(input)).toThrow(failure);
    }
    for (const late of [false, true]) {
      const gate = create();
      gate.context.register(fact, () => true);
      if (late) gate.ready();
      gate.context.register(late ? 'second' : fact, () => true);
      gate.ready();
      expect(() => gate.inspect(input)).toThrow(failure);
    }
  });

  it('rejects mismatched identities and incomplete, duplicated or undeclared fact lists', () => {
    const gate = create();
    const inspect = vi.fn(() => true);
    gate.context.register(fact, inspect);
    gate.ready();
    for (const change of [
      { pid: process.pid + 1 }, { app: 'other' }, { manifestSha256: 'a'.repeat(64) }, { challenge: '' },
      ...[[], ['other'], [fact, fact], [fact, 'other']].map(requiredFacts => ({ requiredFacts })),
    ]) expect(() => gate.inspect({ ...input, ...change })).toThrow(failure);
    expect(inspect).toHaveBeenCalledTimes(2);
    const fresh = { ...input, challenge: randomUUID() };
    expect(gate.inspect(fresh).challenge).toEqual(fresh.challenge);
  });
});
