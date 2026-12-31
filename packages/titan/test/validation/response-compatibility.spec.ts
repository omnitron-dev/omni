import { expect, it } from 'vitest';
import { checkResponseCompatibility, contract, ValidationEngine, z, type ResponseSamples } from '@omnitron-dev/titan/validation';

const oldOutput = z.strictObject({ id: z.string() });
const nextOutput = oldOutput.extend({ cursor: z.string().optional() });
const current = {
  accepts: new ValidationEngine().compile(contract({ read: { output: oldOutput } }).definition.read.output).is,
  samples: [{ id: '1' }],
};
const next = {
  accepts: async (value: unknown) => (await nextOutput.safeParseAsync(value)).success,
  samples: [{ id: '1' }, { id: '2', cursor: 'next' }],
};

it('requires readers first for an optional response field rejected by a strict old reader', async () => {
  expect(await checkResponseCompatibility({ current, next })).toEqual({
    rollout: 'readers-first', rollback: 'providers-first',
    currentReaderRejectsNext: [1], nextReaderRejectsCurrent: [],
  });
});

it('requires providers first before making the field mandatory for readers', async () => {
  const required = nextOutput.required();
  const result = await checkResponseCompatibility({
    current: next,
    next: { accepts: value => required.safeParse(value).success, samples: [{ id: '2', cursor: 'next' }] },
  });
  expect(result).toEqual({
    rollout: 'providers-first', rollback: 'readers-first',
    currentReaderRejectsNext: [], nextReaderRejectsCurrent: [0],
  });
});

it('covers only the supplied variants, even if the schema permits other outputs', async () => {
  const result = await checkResponseCompatibility({ current, next: { ...next, samples: [{ id: '2' }] } });
  expect(result).toMatchObject({ rollout: 'either', rollback: 'either' });
});

it('blocks both directions when no mixed pair reads the supplied responses', async () => {
  const renamed = z.strictObject({ key: z.string() });
  const result = await checkResponseCompatibility({
    current,
    next: { accepts: value => renamed.safeParse(value).success, samples: [{ key: '1' }, { key: '2' }] },
  });
  expect(result).toEqual({
    rollout: 'blocked', rollback: 'blocked',
    currentReaderRejectsNext: [0, 1], nextReaderRejectsCurrent: [0],
  });
});

it.each(['current', 'next'] as const)('requires nonempty %s fixtures', async name => {
  await expect(checkResponseCompatibility({ current, next, [name]: { ...current, samples: [] } }))
    .rejects.toThrow('Missing ' + name + ' response samples');
});

it('rejects sparse samples and invalid baselines instead of inferring a rollout order', async () => {
  await expect(checkResponseCompatibility({ current, next: { ...next, samples: new Array(1) } }))
    .rejects.toThrow('Missing next response sample 0');
  await expect(checkResponseCompatibility({ current, next: { ...next, samples: [{ id: '2', cursor: 1 }] } }))
    .rejects.toThrow('Reader rejected its own next response sample 0');
});

it('does not interpret a decoder failure or a truthy parse result as evidence', async () => {
  const failed = { ...next, accepts: async () => { throw Error('private data'); } };
  await expect(checkResponseCompatibility({ current, next: failed }))
    .rejects.toThrow(/^Cannot check current response sample 0 with the next reader$/);
  const invalid = { ...next, accepts: () => ({ success: false }) } as unknown as ResponseSamples;
  await expect(checkResponseCompatibility({ current, next: invalid })).rejects.toThrow('Expected a boolean');
});

it('never lets an in-place reader hide a new field from the previous reader', async () => {
  const mutating = { ...next, accepts: (value: unknown) => {
    if (!nextOutput.safeParse(value).success) return false;
    Reflect.deleteProperty(value as object, 'cursor');
    return true;
  } };
  expect((await checkResponseCompatibility({ current, next: mutating })).currentReaderRejectsNext).toEqual([1]);
  expect(next.samples[1]).toEqual({ id: '2', cursor: 'next' });
});
