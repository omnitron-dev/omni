# Runtime validation

`@omnitron-dev/titan/validation` provides Zod-backed validators, method contracts, and service wrappers. TypeScript types describe callers; runtime schemas check values arriving from other processes or untrusted inputs.

```ts
import { ValidationEngine, z } from '@omnitron-dev/titan/validation';

const engine = new ValidationEngine();
const validator = engine.compile(z.object({ name: z.string().min(1) }));
const value = validator.validate({ name: 'Ada' });
```

A compiled validator provides synchronous `validate`, asynchronous `validateAsync`, and the `is` type guard. Use asynchronous validation for schemas with asynchronous refinements.

[Contracts](contract.ts) describe method input, output, errors, and optional HTTP metadata. [ValidationMiddleware](validation-middleware.ts) applies a contract to methods or services; [validation decorators](../decorators/validation.ts) attach that behavior declaratively.

The engine's `ValidationError` is an adapter distinct from `ValidationError` in `@omnitron-dev/titan/errors`. Import the class actually thrown at a catch site, use its `toCanonical()` conversion where needed, or inspect the structured code at a transport boundary.

The current `cacheValidators` and `lazyCompilation` option fields do not control engine behavior. Do not rely on them to disable caching or change compilation timing.

## Rolling out a response change

Use `checkResponseCompatibility` in development for each method whose producer or reader changes. Pin the actual reader implementations and representative wire responses to the currently served and proposed release IDs. For example, an optional field still breaks an older strict reader when the provider sends it.

```ts
import assert from 'node:assert/strict';
import { checkResponseCompatibility, z } from '@omnitron-dev/titan/validation';

const v1 = z.strictObject({ id: z.string() });
const v2 = v1.extend({ cursor: z.string().optional() });
const result = await checkResponseCompatibility({
  current: { accepts: value => v1.safeParse(value).success, samples: [{ id: '1' }] },
  next: {
    accepts: async value => (await v2.safeParseAsync(value)).success,
    samples: [{ id: '1' }, { id: '2', cursor: 'c' }],
  },
});
assert.equal(result.rollout, 'readers-first');
assert.equal(result.rollback, 'providers-first');
assert.deepEqual(result.currentReaderRejectsNext, [1]);
```

Each reader gets independent copies of the supplied plain DTOs. Return a boolean from the production decoding check. Missing examples, self-rejection, exceptions and non-boolean results fail the check. Rejections identify zero-based sample indices. Include absent and present optional fields, error variants and cursor versions. Untested responses and semantic changes remain unverified.

Follow the reported order for the exact release pair. Confirm the first group has switched everywhere before updating the second. On rollback, account for outstanding requests, cached responses and old cursors before reverting readers. `either` means both mixed pairs accepted these samples. `blocked` requires an intermediate compatible release or a separate versioned method. Keep the previous service version available while old readers can still call it. Netron service version labels alone do not validate response shape.

In Omnitron, register the test as a named gate such as `check:responses` in the workspace's `scripts/gates.mjs` runner, or as a package script listed in `package.json` under `omnitron.release.gates` if there is no runner. Add that name to the target stack's `release.requiredGates`. Assert that the intended rollout **and** rollback match the report or are permitted by `either`. Fail on `blocked`. The release records the result before deployment. The gate does not schedule nodes or retry RPCs. If the migration owner must go first but the response requires readers first, ship a backward-compatible schema expansion with the old responses before changing the readers and then the provider.

See [the implementation](validation-engine.ts), [public exports](index.ts), and [validation tests](../../test/validation/) for supported behavior and edge cases.
