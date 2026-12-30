import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { hostClient } from '../../.xec/commands/host-client.js';

const account = { account: 'worker', uid: '1122', home: '/var/lib/worker-node' };

test('service CLI keeps the current runtime behind a privilege drop', () => {
  const script = hostClient(account);
  assert.equal(spawnSync('/bin/sh', ['-n'], { input: script }).status, 0);
  assert.match(script, /id -u -- worker.*= 1122/);
  assert.match(script, /env -i PATH=\/usr\/bin:\/bin \/usr\/sbin\/runuser -u worker --/);
  assert.equal(script.match(/\/var\/lib\/worker-node\/\.omnitron\/runtime\/bin\/omnitron "\$@"/g)?.length, 2);
  assert.ok(script.indexOf('/usr/sbin/runuser') < script.indexOf('/var/lib/worker-node'));
  assert.ok(!script.includes('runtime/releases/'));
});

test('service CLI rejects root, unsafe paths, invalid IDs and shell syntax', () => {
  for (const patch of [{ account: 'root' }, { account: '--' }, { account: 'a $(id)' },
    { uid: '0' }, { uid: '012' }, { uid: '4294967295' }, { uid: '2\nexit' },
    { home: '/var/lib/..' }, { home: '/var/lib/a;id' }, { home: '/root' }, { home: '/var/lib/a/../b' }])
    assert.throws(() => hostClient({ ...account, ...patch }));
});
