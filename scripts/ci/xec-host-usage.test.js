import test from 'node:test';
import assert from 'node:assert/strict';
import { hostUsage } from '../../.xec/commands/host-usage.js';

const nodeId = '01234567-89ab-4cde-89ab-0123456789ab';
const fingerprint = 'SHA256:' + 'a'.repeat(43);

test('host usage measures only allocated root blocks, once and after validating the registered node', () => {
  const { steps, triggers } = hostUsage({ nodeId, fingerprint });
  assert.deepEqual(triggers, [{ type: 'manual', config: {} }]);
  assert.equal(steps.length, 2);
  assert.equal(steps[0].run, 'omnitron node ssh-key --expect ' + fingerprint + ' -- ' + nodeId);
  assert.equal(steps[1].nodeId, nodeId);
  assert.deepEqual(steps[1].dependsOn, [steps[0].name]);
  assert.equal(steps[1].run, '/usr/bin/timeout -k 10s 360s /usr/bin/ionice -c 3 /usr/bin/nice -n 19 ' +
    '/usr/bin/du --one-file-system --block-size=1 --max-depth=5 --threshold=2000000000 -- /');
  assert.ok(steps.every(s => s.retries === 0));
  assert.ok(steps[1].timeout > 370_000);
});

test('a node name or malformed pin cannot change the measurement', () => {
  for (const suffix of [' ', '\n', ';', '/']) {
    assert.throws(() => hostUsage({ nodeId: nodeId + suffix, fingerprint }));
    assert.throws(() => hostUsage({ nodeId, fingerprint: fingerprint + suffix }));
  }
  assert.throws(() => hostUsage({ nodeId: 'server1', fingerprint }));
  assert.throws(() => hostUsage({ nodeId, fingerprint, tree: '/tmp' }));
  const producer = hostUsage({ nodeId, fingerprint, tree: 'producer' }).steps[1];
  assert.equal(producer.timeout, 1_260_000);
  assert.ok(producer.run.endsWith(' -- /var/lib/omnitron-linux-producer'));
  assert.ok(hostUsage({ nodeId, fingerprint, tree: 'outside-workers' }).steps[1].run
    .endsWith(' --exclude=/var/lib/omnitron-node --exclude=/var/lib/omnitron-linux-producer -- /'));
  assert.ok(hostUsage({ nodeId, fingerprint, tree: 'outside-service' }).steps[1].run
    .endsWith(' --exclude=/var/lib/omnitron-node -- /'));
  for (const [tree, relative] of [['service-data', '.local/share'], ['runtime', '.omnitron']]) {
    const { steps } = hostUsage({ nodeId, fingerprint, tree });
    assert.ok(steps[1].run.endsWith(' -- /var/lib/omnitron-node/' + relative));
  }
});
