import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const { parse } = createRequire(new URL('apps/omnitron/package.json', root))('yaml');
const workflow = parse(read('.github/workflows/ci.yml'));
const { steps } = workflow.jobs['workspace-suites'];
const build = steps.findIndex(step => step.run === 'pnpm build');
const stage = steps[build + 1];
const verify = steps[build + 2];

test('only the built packages runner stages signed PostgreSQL 17 in a private directory', () => {
  assert.ok(build >= 0);
  for (const step of [stage, verify]) {
    assert.equal(step.if, "matrix.suite == 'packages'");
    assert.equal(step.shell, 'bash');
    assert.match(step.run, /^set -euo pipefail/);
    assert.doesNotMatch(step.run, /\bsudo\b|\bdocker\b|trusted=yes|--allow-unauthenticated|apt(-get)? install/);
    const syntax = spawnSync('bash', ['-n'], { input: step.run, encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);
  }
  assert.match(stage.run, /test "\$fingerprint" = B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8/);
  assert.match(stage.run, /signed-by=\$PWD\/pgdg\.asc\] https:\/\/apt\.postgresql\.org\//);
  assert.match(stage.run, /download postgresql-17 postgresql-client-17 libpq5 libllvm19/);
  assert.match(stage.run, /dpkg-deb -x/);
  assert.match(stage.run, /ldd "\$file"/);
  assert.match(stage.run, /Expected PostgreSQL 17/);
  assert.match(verify.env.TITAN_TEST_PG_BIN, /runner\.temp .*\/pg17\/root\/usr\/lib\/postgresql\/17\/bin$/);
  assert.match(verify.env.LD_LIBRARY_PATH, /\/pg17\/root\/usr\/lib\/x86_64-linux-gnu$/);
  assert.match(verify.run, /unset TEST_DATABASE_URL DATABASE_URL/);
});

test('the Unix-socket suite covers all private PostgreSQL integrations, Titan specs, the graph and probe', () => {
  const fixture = read('packages/titan-database/test/migration/private-postgres.ts');
  for (const option of ["listen_addresses = ''", 'unix_socket_permissions = 0700', '--auth-host=reject']) {
    assert.ok(fixture.includes(option), option);
  }
  const integration = 'apps/omnitron/test/integration/';
  const cases = readdirSync(new URL(integration, root)).filter(file => file.endsWith('.test.ts') &&
      (file.startsWith('preserved-') || read(integration + file).includes('privatePostgres(')))
    .map(file => integration + file);
  assert.ok(cases.includes(integration + 'release-migration-worker.test.ts'));
  assert.ok(cases.includes(integration + 'telemetry-reset.test.ts'));
  const titan = 'packages/titan-database/test/';
  const specs = readdirSync(new URL(titan, root), { recursive: true })
    .filter(file => file.endsWith('.postgres.spec.ts'));
  assert.ok(specs.includes('migration/cli-session.postgres.spec.ts'));
  assert.ok(specs.includes('transaction/independent-retry.postgres.spec.ts'));
  cases.push(...specs.map(file => titan + file));
  for (const path of cases) {
    const source = read(path);
    assert.match(source, /privatePostgres\(/, path);
    assert.match(source, /TITAN_TEST_PG_BIN/, path);
  }
  const calls = verify.run.replaceAll(/\\\n\s*/g, '').split('\n').filter(line => line.startsWith('run_checks '));
  const files = calls.flatMap(line => {
    const [, directory, , ...names] = line.split(/\s+/);
    return names.map(name => directory + '/' + name);
  });
  assert.deepEqual(files.sort(), [...cases, 'apps/omnitron/test/unit/registry-cli-graph.test.ts',
    'packages/titan-scheduler/test/scheduler-redis.spec.ts', 'packages/titan-ratelimit/test/ratelimit-redis.spec.ts'].sort());
  assert.match(verify.run, /node --test .*scripts\/ci\/recovery-probe\.test\.js/);
  assert.match(verify.run, /vitest run --maxWorkers=1 --no-cache/);
  assert.match(verify.run, /--reporter=json --outputFile="\$report" "\$@"/);
});

test('the scheduler uses a staged native Redis instance and cannot pass on a skipped suite', () => {
  assert.match(stage.run, /download redis-server redis-tools libjemalloc2 liblzf1/);
  assert.match(stage.run, /redis-server" --version/);
  assert.match(verify.env.TITAN_TEST_REDIS_BIN, /runner\.temp .*\/pg17\/root\/usr\/bin\/redis-server$/);
  assert.match(verify.run, /test -x "\$TITAN_TEST_REDIS_BIN"/);
  assert.match(verify.run, /run_checks packages\/titan-scheduler titan-scheduler-redis test\/scheduler-redis\.spec\.ts/);
});

test('the report gate rejects missing files and empty, skipped or failed tests even on exit zero', () => {
  const filter = verify.run.match(/jq -e --argjson count "\$#" '([^']+)' "\$report"/)?.[1];
  assert.ok(filter);
  const gate = (statuses, count = 1) => spawnSync('jq', ['-e', '--argjson', 'count', String(count), filter], {
    input: JSON.stringify({ success: true, testResults: [
      { status: 'passed', assertionResults: statuses.map(status => ({ status })) },
    ] }),
  }).status;
  assert.equal(gate(['passed']), 0);
  assert.equal(gate(['passed'], 2), 1);
  assert.equal(gate([]), 1);
  for (const status of ['pending', 'skipped', 'todo', 'failed']) {
    assert.equal(gate(['passed', status]), 1);
  }
});
