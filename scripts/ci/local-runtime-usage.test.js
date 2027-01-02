import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectRuntimeUsage } from '../../.xec/local-runtime-usage.js';

const root = '/fixture/releases', container = 'a'.repeat(64), running = 'b'.repeat(64), stopped = 'c'.repeat(64);
const host = 'unix:///private/fixture.sock';
function probe(options = {}) {
  let lists = 0;
  return inspectRuntimeUsage(root, async (cwd, command, args, io) => {
    assert.equal(cwd, root);
    if (command === 'lsof') {
      if (options.truncated) io.onEvent({ type: 'command-complete', outputTruncated: true });
      if (options.warning) io.onEvent({ type: 'command-output', stream: 'stderr', text: 'unreadable' });
      return options.handles ?? 'p4\0\nftxt\0n' + root + '/' + running + '/node\0';
    }
    assert.equal(command, 'docker');
    if (args[0] === 'context') return options.host ?? host;
    assert.deepEqual(args.slice(0, 2), ['--host', host]);
    if (args[2] === 'ps') {
      assert.ok(args.includes('--all'));
      return options.changed && lists++ ? '' : container;
    }
    if (args[2] === 'volume') {
      assert.equal(args.at(-1), 'data');
      return options.volume ?? 'data local null';
    }
    assert.deepEqual(args.slice(2, 4), ['container', 'inspect']);
    assert.equal(args.at(-1), container);
    return (options.id ?? container) + ' ' + JSON.stringify(options.mounts ?? [
      { Type: 'volume', Name: 'data' }, { Type: 'bind', Source: root + '/' + stopped + '/webapp' },
    ]);
  }, undefined, {});
}

test('open files and bind mounts of stopped containers both retain installations', async () => {
  const usage = await probe();
  assert.deepEqual(usage.artifacts, [running, stopped]);
  assert.equal(usage.containsContainer(container), true);
  assert.equal(usage.containsContainer('f'.repeat(64)), false);
  assert.equal(usage.mountsConsole(container, stopped), false);
  const mount = { Type: 'bind', Source: root + '/' + stopped + '/packages/0/webapp/dist',
    Destination: '/usr/share/nginx/html', RW: false };
  const web = await probe({ mounts: [mount] });
  assert.equal(web.mountsConsole(container, stopped), true);
  assert.equal(web.mountsConsole(container, running), false);
  assert.equal(web.mountsConsole('f'.repeat(64), stopped), false);
  assert.equal((await probe({ mounts: [{ ...mount, RW: true }] })).mountsConsole(container, stopped), false);
  assert.equal(JSON.stringify(usage).includes(container), false);
  const volume = 'd'.repeat(64);
  assert.deepEqual((await probe({ volume: 'data local "' + root + '/' + volume + '"' })).artifacts, [running, stopped, volume]);
});

test('unavailable or changing local inventory cannot authorize retirement', async () => {
  for (const options of [
    { volume: 'data plugin null' }, { volume: 'data local "/fixture"' }, { volume: 'other local null' },
    { mounts: [{ Type: 'volume' }] }, { volume: 'data local ""' },
    { truncated: true }, { warning: true }, { handles: '' }, { handles: 'p1\0n/partial' },
    { changed: true }, { id: running }, { host: 'tcp://other' }, { mounts: [{ Type: 'bind', Source: '/fixture' }] },
    { mounts: [{ Type: 'bind', Source: root }] }, { mounts: [{}] },
  ]) await assert.rejects(probe(options), /Cannot confirm/);
});
