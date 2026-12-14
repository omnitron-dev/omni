// The installed service CLI boundary inside the disposable Linux fixture.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
assert.equal(process.getuid(), 65534);
assert.equal(process.env.OMNITRON_HOME, '/nonexistent/.omnitron');
const [format, group, action, project, stack, release] = process.argv.slice(2);
assert.deepEqual([format, group, project, stack], ['--json', 'stack', 'site', 'production']);
if (action === 'status') {
  console.log(JSON.stringify({ ok: true, data: { type: 'local', name: stack, runtimeScope: { project, stack },
    config: { type: 'local', apps: ['api'] }, apps: [{ name: 'api', handleKey: project + '/' + stack + '/api' }] } }));
} else {
  assert.ok(['check-release', 'prepare-release'].includes(action));
  const volume = JSON.parse(readFileSync(process.env.OMNITRON_HOME + '/volumes.json')).find(item => item.releaseId === release);
  assert.ok(volume);
  const data = { project, stack, release, ok: false, state: 'requires-stop' };
  if (action === 'check-release') process.exitCode = 1;
  else Object.assign(data, { prepared: true, preparedArtifactVolumes: [volume] });
  console.log(JSON.stringify({ ok: true, data }));
}
