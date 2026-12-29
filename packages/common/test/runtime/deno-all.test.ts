import * as adapter from '@omnitron-dev/testing/runtime/deno';

// The adapter installs these globals before the imported specs register tests.
// This runner is excluded from the Node and Bun type environments.
declare global {
  const describe: typeof adapter.describe;
  const it: typeof adapter.it;
  const test: typeof adapter.test;
  const expect: typeof adapter.expect;
  const beforeEach: typeof adapter.beforeEach;
  const afterEach: typeof adapter.afterEach;
}

// errors.spec.ts checks Node's ECONNREFUSED AggregateError on a real socket.
// Keep this suite offline and run the timer and promise tests last.
import '../decimal.spec.ts';
import '../entries.spec.ts';
import '../exclusive.spec.ts';
import '../list-buffer.spec.ts';
import '../omit.spec.ts';
import '../predicates.spec.ts';
import '../primitives.spec.ts';
import '../timed-map.spec.ts';
import '../p-limit.spec.ts';
import '../promise.spec.ts';

// Deno-specific runtime tests
adapter.describe('@omnitron-dev/common Deno Runtime', () => {
  it('should detect Deno runtime', () => {
    expect(typeof Deno).toBe('object');
    expect(Deno.version).toBeDefined();
  });

  it('should have Deno-specific APIs', () => {
    expect(typeof Deno.readFile).toBe('function');
    expect(typeof Deno.writeFile).toBe('function');
  });

  it('should support Deno.env', () => {
    expect(Deno.env).toBeDefined();
  });
});
