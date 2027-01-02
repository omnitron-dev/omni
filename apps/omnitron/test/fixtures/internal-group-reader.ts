import assert from 'node:assert/strict';
import { once } from 'node:events';
import { internalGroupObserver } from '../../src/runtime/internal-group-observer.js';

// The consumer comes from this fixture's identity, independent of the
// deliberately different project and stack passed through the environment.
const consumer = { app: 'reports', releaseId: 'installed', manifestSha256: 'a'.repeat(64) };
const signal = new AbortController().signal;
const observeInternalGroup = internalGroupObserver(consumer, signal);
const failure = /Internal service group was not confirmed/;
assert.doesNotMatch(process.env['TITAN_WORKER_CONTEXT']!, /observeInternalServices|internalServices|owner-only/);
assert.equal(process.env['OMNITRON_STACK'], 'untrusted');
const startup = await observeInternalGroup('ledger');
assert.equal(startup.workersReady, false);
assert.deepEqual(startup.consumer, consumer);
assert.equal(startup.project, 'catalog');
assert.equal(startup.stack, 'test');
assert.equal(startup.observation.containers[0]?.id, 'b'.repeat(64));

const next = once(process, 'message');
process.send!({ type: 'ready' });
const [message] = await next;
assert.deepEqual(message, { type: 'check' });
// A replacement with the same service name and image is outside the launch.
await assert.rejects(observeInternalGroup('ledger'), failure);
const current = await observeInternalGroup('ledger');
assert.equal(current.workersReady, true);
assert.equal(current.observation.containers[0]?.id, 'b'.repeat(64));
await assert.rejects(internalGroupObserver({ ...consumer, manifestSha256: '0'.repeat(64) }, signal)('ledger'), failure);
await assert.rejects(observeInternalGroup('other'), failure);

// The parent closes the actual IPC endpoint during this last observation.
await assert.rejects(observeInternalGroup('ledger'), failure);
assert.equal(process.connected, false);
await assert.rejects(observeInternalGroup('ledger'), failure);
