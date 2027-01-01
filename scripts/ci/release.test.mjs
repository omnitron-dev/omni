import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { discoverReleasePackages } from '@xec-sh/ops/release';
import policy from '../../.xec/release-policy.mjs';
import { supersedeDraft } from '../../.xec/supersede-draft.mjs';
import { changelogSection } from '../../.xec/release/notes.js';
import { assertPipelineSucceeded } from '../lib/pipeline-result.mjs';
import './release-registry.test.mjs';
import './published-release.test.js';
import './stack-publication.test.js';
import './stack-auto.test.js';
import './stack-dispatch.test.js';
import '../../.xec/host-update/cold-owner-update.test.js';
import './release-intake.test.js';
import './release-dispatch.test.js';
import './build-dependencies.test.js';
import { command as registerRelease, versionSource } from '../../.xec/commands/release.js';

test('release notes preserve authored Markdown and only the references used by this version', () => {
  const document = [
    '[guide]: https://example.org/guide', '', '## Unreleased', '', 'Pending changes.', '',
    '## [1.2.3] - 2026-11-23', '', '### Fixed', '', 'Read the [guide][guide].', '',
    '~~~md', '## [1.2.2]', '~~~', '', '## [1.2.2]', '', 'Earlier changes.', '',
    '[1.2.3]: https://example.org/release', '[unused]: https://example.org/unused',
  ].join('\r\n');
  const { body: notes } = changelogSection(document, '1.2.3');
  assert.match(notes, /### Fixed/);
  assert.match(notes, /~~~md\r\n## \[1\.2\.2\]\r\n~~~/);
  assert.match(notes, /\[guide\]: https:\/\/example\.org\/guide/);
  assert.doesNotMatch(notes, /Pending changes|Earlier changes|unused/);
  assert.throws(() => changelogSection(document, '2.0.0'), /Missing release notes/);
  assert.throws(() => changelogSection(document + '\n## 1.2.3\n', '1.2.3'), /Duplicate/);
});

test('a version bump requires real changes under the first Unreleased heading', () => {
  const pending = '## [Unreleased]\n\n';
  const history = '\n\n## [1.0.0] - 2026-01-01\n\nOriginal release.';
  const check = source => changelogSection(source, '1.1.0', true);
  for (const empty of ['', '   ', '### Fixed', '<!-- draft -->', '~~~md\n- Example\n~~~', '[doc]: https://example.org']) {
    assert.throws(() => check(pending + empty + history), /Missing release notes/);
  }
  const valid = pending + '- Added export.';
  assert.equal(check(valid + history).body, '- Added export.');
  assert.throws(() => check(history + '\n\n' + valid), /first/);
  assert.throws(() => check(valid + '\n\n' + pending), /Duplicate/);
  assert.throws(() => check(valid + history.replace('1.0.0', '1.1.0')), /Duplicate/);
  assert.throws(() => check(valid + '\n\n<!-- omnitron-release-v1 fake -->'), /Reserved/);
  assert.throws(() => check(pending + '[doc]: https://example.org\n\n- Added [doc][doc].'), /Move Markdown/);
  assert.throws(() => check(pending + 'Ю'.repeat(63_000)), /Shorten/);
});

test('resuming a release requires its dated section and links to its exact heading', () => {
  const pending = '## [Unreleased]\r\n\r\n- Future change.\r\n\r\n';
  const current = '## [0.4.23] - 2026-12-15\r\n\r\n- Updated CLI.';
  assert.deepEqual(changelogSection(pending + current, '0.4.23'), { body: '- Updated CLI.', anchor: '0423---2026-12-15' });
  assert.throws(() => changelogSection(pending + current, '0.4.24'), /Missing release notes/);
  assert.throws(() => changelogSection(current.replace(' - 2026-12-15', ''), '0.4.23'), /YYYY-MM-DD/);
  assert.throws(() => changelogSection(current + '\n\n' + current, '0.4.23'), /Duplicate/);
});

const run = promisify(execFile);
const repo = fileURLToPath(new URL('../../', import.meta.url));
const first = '@omnitron-dev/omnitron';
const second = '@omnitron-dev/client';
const version = '0.2.0-rc.1';

const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');

function releaseProgram(options = {}, output = []) {
  const program = new Command().exitOverride().configureOutput({ writeOut: text => output.push(text), writeErr() {} });
  registerRelease(program, options);
  return program;
}

test('release uses native generated help, conflict checks and strict arguments', async () => {
  const output = [];
  await assert.rejects(releaseProgram({}, output).parseAsync(['release', '--help'], { from: 'user' }),
    error => error.code === 'commander.helpDisplayed' && error.exitCode === 0);
  assert.match(output.join(''), /Usage:.*release \[options\] \[version-or-id\]/);
  assert.match(output.join(''), /--profile <file>/);
  assert.match(output.join(''), /--published/);
  const help = output.join('').replace(/\s+/g, ' ');
  assert.match(help, /--publish Publish to the registry and GitHub from the exact remote tag/);
  assert.match(help, /--resume Resume publication to the registry and GitHub from the exact remote tag/);
  assert.match(help, /--github Verify every registry archive and complete the GitHub release without uploading packages/);
  assert.match(help, /--github-only Alias for --github/);
  assert.match(help, /--prepared-commit <sha>/);
  assert.match(output.join(''), /Check local progress: xec release VERSION --status/);
  assert.match(output.join(''), /--from-qualified <commit>/);
  assert.match(output.join(''), /Prepare accepted npm bytes: xec release VERSION --prepare/);
  assert.match(output.join(''), /Qualify runtime activation: xec release VERSION --qualify/);
  assert.match(output.join(''), /Npm acceptance does not qualify a runtime transition/);
  assert.doesNotMatch(output.join(''), /\[args\.\.\.\]/);
  for (const args of [
    ['--preapre'], [version, 'extra'], [version, '--prepare', '--finish'], [version, '--receive', '13', '--finish'],
    [version, '--registry'], [version, '--skip-publish'], [version, '--list-packages'], [version, '--publish', '--resume'],
  ]) await assert.rejects(releaseProgram().parseAsync(['release', ...args], { from: 'user' }),
    error => error.code?.startsWith('commander.'));
});

test('Actions cannot publish, confirm a live release or request an operator session', async () => {
  const { requireRegistryRun } = await import('../../.xec/release/registry-reader.js');
  const env = { GITHUB_ACTIONS: 'true', GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REPOSITORY: 'omnitron-dev/omni', RUNNER_TEMP: '/tmp', GITHUB_ENV: 'environment', GITHUB_PATH: 'path' };
  for (const role of ['OMNITRON_REGISTRY_READER', 'OMNITRON_REGISTRY_PUBLISHER'])
    assert.throws(() => requireRegistryRun({ ...env, [role]: 'fixture' }), /without credentials/);
  const original = process.env.GITHUB_ACTIONS;
  process.env.GITHUB_ACTIONS = 'true';
  try {
    for (const args of [['--ship'], ['--publish'], ['--push'], ['--finish'], ['--resume'], ['--github'], ['--published'],
    ['--github-only'], ['--prepare', '--managed-registry'], ['--prepare', '--registry', 'http://localhost:8080/'],
      ['--prepare', '--push-source', '--previous', 'a'.repeat(40)], ['--finish', '--profile', 'fixture'],
      ['--finish', '--workspace', repo, '--prepared-commit', 'a'.repeat(40), '--managed-registry']])
      await assert.rejects(releaseProgram().parseAsync(['release', version, ...args], { from: 'user' }), /requires the operator/);
  } finally {
    if (original === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = original;
  }
});

test('production publication requires managed mode and loopback never requests a controller role', async t => {
  const actions = process.env.GITHUB_ACTIONS;
  delete process.env.GITHUB_ACTIONS;
  t.after(() => {
    if (actions !== undefined) process.env.GITHUB_ACTIONS = actions;
  });
  const invoke = args => releaseProgram({ root: '/never-open-for-invalid-options' })
    .parseAsync(['release', '1.2.3', ...args], { from: 'user' });
  for (const flag of ['--ship', '--finish', '--publish', '--resume']) {
    await assert.rejects(invoke([flag]), /requires --managed-registry/);
    await assert.rejects(invoke([flag, '--workspace', 'other', '--managed-registry']), /--workspace requires --github-only/);
    await assert.rejects(invoke([flag, '--managed-registry', '--registry', 'http://127.0.0.1:5000/']), /loopback test/);
  }
});

test('prepared ancestor publication requires exact inputs before opening a checkout', async t => {
  const actions = process.env.GITHUB_ACTIONS;
  delete process.env.GITHUB_ACTIONS;
  t.after(() => {
    if (actions === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = actions;
  });
  const pin = ['--prepared-commit', 'a'.repeat(40)];
  const target = ['--workspace', repo, '--managed-registry'];
  for (const args of [
    ['--ship', ...pin, ...target], ['--github', ...pin, ...target],
    ['--finish', '--prepared-commit', 'main', ...target],
    ['--finish', ...pin, '--managed-registry'],
    ['--finish', ...pin, '--workspace', repo],
    ['--finish', ...pin, '--workspace', 'relative', '--managed-registry'],
    ['--finish', ...pin, ...target, '--profile', 'stack'],
    ['--finish', ...pin, ...target, '--registry', 'http://localhost:4444/'],
    ['--receive', '42', ...pin, ...target],
    ['--receive', '42', ...pin, '--workspace', 'relative'],
    ['--receive', '0', ...pin, '--workspace', repo],
    ['--receive', '42', '--prepared-commit', 'main', '--workspace', repo],
  ]) {
    await assert.rejects(releaseProgram().parseAsync(['release', '1.2.3', ...args], { from: 'user' }),
      /--prepared-commit requires/);
  }
});

async function versionFixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'omnitron-version-source-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = async (...args) => (await run('git', args, { cwd: root })).stdout.trim();
  await git('init', '--initial-branch=main');
  const commit = async name => {
    await git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.org',
      'commit', '--no-gpg-sign', '--allow-empty', '-m', name);
    return git('rev-parse', 'HEAD');
  };
  return { root, git, commit, base: await commit('planned') };
}

test('version source follows only the planned version commit and rejects extra changes', async t => {
  const { root, commit, base } = await versionFixture(t);
  assert.equal(await versionSource(root, base, false), base);
  await assert.rejects(versionSource(root, base, true), /planned source/);
  const next = await commit('release');
  assert.equal(await versionSource(root, base, true), next);
  await assert.rejects(versionSource(root, base, false), /planned source/);
  await commit('unrelated');
  await assert.rejects(versionSource(root, base, true), /planned source/);
});

test('a missing tag-only capability cannot fall back to an ordinary branch push', async t => {
  const { root, git, base } = await versionFixture(t);
  await git('remote', 'add', 'origin', 'https://example.invalid/another/repo.git');
  const env = { CI: process.env.CI, GITHUB_ACTIONS: process.env.GITHUB_ACTIONS };
  t.after(() => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  delete process.env.CI;
  delete process.env.GITHUB_ACTIONS;
  const invoke = preparedReleaseOps => releaseProgram({ preparedReleaseOps }).parseAsync([
    'release', '1.2.3', '--finish', '--workspace', root, '--prepared-commit', base, '--managed-registry',
  ], { from: 'user' });
  await assert.rejects(invoke({}), /requires Xec Ops with pushPreparedReleaseTag/);
  let used = false;
  const unused = () => { used = true; };
  await assert.rejects(invoke({ omnitronRegistry: policy.publication.registry,
    omnitronRegistryCommand: unused, pushPreparedReleaseTag: unused }), /Prepared checkout must match/);
  assert.equal(used, false);
});

test('release prepare refuses an incompatible runtime dependency before Git, builds or version changes', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omnitron-release-admission-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const app = path.join(root, 'apps/omnitron');
  await fs.mkdir(app, { recursive: true });
  const manifest = JSON.stringify({ name: '@omnitron-dev/omnitron', version: '0.4.10', dependencies: { '@xec-sh/core': '^0.13.9' } });
  await fs.writeFile(path.join(app, 'package.json'), manifest);
  await assert.rejects(releaseProgram({ root }).parseAsync(['release', '0.4.11', '--prepare'], { from: 'user' }),
    error => error.message.includes('requires @xec-sh/core ' +
      policy.buildDependencies.find(dep => dep.workspace === 'apps/omnitron' && dep.name === '@xec-sh/core').range) &&
      error.message.includes('declared ^0.13.9'));
  assert.deepEqual(await fs.readdir(root), ['apps']);
  assert.equal(await fs.readFile(path.join(app, 'package.json'), 'utf8'), manifest);
});

test('package builds use the installed compiler on an isolated builder', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'omnitron-package-build-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const bin = path.join(cwd, 'bin');
  await fs.mkdir(bin);
  // Expose the shell and filesystem tools an isolated builder provides.
  for (const [name, target] of Object.entries({
    node: process.execPath, bash: '/bin/bash', basename: '/usr/bin/basename',
    dirname: '/usr/bin/dirname', rm: '/bin/rm', mv: '/bin/mv',
  })) await fs.symlink(target, path.join(bin, name));
  const source = path.join(repo, 'packages/access');
  await fs.cp(path.join(source, 'src'), path.join(cwd, 'src'), { recursive: true });
  for (const file of ['tsconfig.json', 'package.json']) await fs.copyFile(path.join(source, file), path.join(cwd, file));
  const build = path.join(repo, 'scripts/build-package.sh');
  const options = { cwd, env: { ...process.env, PATH: bin } };
  await run(build, [], options);
  const output = path.join(cwd, 'dist/index.d.ts');
  const declarations = await fs.readFile(output, 'utf8');
  assert.ok(declarations.length > 0);
  await fs.access(path.join(cwd, 'dist/index.js'));
  await assert.rejects(run(build, ['-p', './tsconfig.json', '--declarationDir', 'dist'], options),
    error => error.code === 1 && error.stderr.includes('sets declarationDir'));
  assert.equal(await fs.readFile(output, 'utf8'), declarations);
});

test('public npm packages link to their own workspace in the canonical repository', async () => {
  for (const pkg of await discoverReleasePackages(repo)) {
    const manifest = JSON.parse(await fs.readFile(path.join(repo, pkg.path, 'package.json'), 'utf8'));
    assert.deepEqual(manifest.repository, {
      type: 'git', url: 'git+https://github.com/omnitron-dev/omni.git', directory: pkg.path,
    }, pkg.name);
    if (manifest.homepage?.startsWith('https://github.com/omnitron-dev/omni/tree/')) {
      assert.equal(manifest.homepage, `https://github.com/omnitron-dev/omni/tree/main/${pkg.path}#readme`, pkg.name);
    }
  }
});

test('release plans, seals, pushes one tag and resumes a partial registry publication', { timeout: 240_000 }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'omnitron-release-test-'));
  const workspace = path.join(temp, 'workspace');
  const origin = path.join(temp, 'origin.git');
  const store = new Map();
  const archives = new Map();
  const downloads = new Map();
  const writes = new Map();
  let interrupt = true;
  let invisible;
  let staged;
  let stagedReads = 0;
  const server = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    const name = decodeURIComponent(req.url.slice(1));
    if (req.method === 'GET' && archives.has(name)) {
      const { packageName, bytes } = archives.get(name);
      downloads.set(packageName, (downloads.get(packageName) ?? 0) + 1);
      res.setHeader('content-type', 'application/octet-stream');
      res.end(bytes);
      return;
    }
    if (req.method === 'PUT') {
      writes.set(name, (writes.get(name) ?? 0) + 1);
      if (interrupt && name === second) {
        res.writeHead(403).end(JSON.stringify({ error: 'simulated permission failure' }));
        return;
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      const doc = JSON.parse(body);
      const [filename, packed] = Object.entries(doc._attachments)[0];
      const attachment = Buffer.from(packed.data, 'base64');
      assert.equal(doc.versions[version].dist.integrity, 'sha512-' + createHash('sha512').update(attachment).digest('base64'));
      const archivePath = `${name}/-/${filename}`;
      archives.set(archivePath, { packageName: name, bytes: attachment });
      doc.versions[version].dist.tarball = `http://${req.headers.host}/${encodeURIComponent(name)}/-/${encodeURIComponent(filename)}`;
      if (name === second) {
        staged = doc;
        res.writeHead(409).end(JSON.stringify({ error: `Cannot publish over previously staged version "${version}".` }));
        return;
      }
      // The first PUT reached storage, but the response was lost before
      // metadata became visible. A second PUT would be a duplicate.
      invisible = doc;
      res.destroy();
    } else if (req.method === 'GET' && name === second && staged && ++stagedReads >= 2) {
      // A staged upload becomes visible only after the first confirmation poll.
      store.set(second, staged);
      res.end(JSON.stringify(staged));
    } else if (req.method === 'GET' && store.has(name)) {
      res.end(JSON.stringify(store.get(name)));
    } else {
      res.writeHead(404).end('{"error":"not found"}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(temp, { recursive: true, force: true });
  });
  const address = `127.0.0.1:${server.address().port}`;
  const registry = `http://${address}/`;
  const npmrc = path.join(temp, 'npmrc');
  await fs.writeFile(npmrc, `registry=${registry}\n//${address}/:_authToken=loopback-fixture\nfetch-retries=0\n`, { mode: 0o600 });
  const githubClient = path.join(temp, 'gh.cjs');
  const githubState = path.join(temp, 'github-release');
  await fs.writeFile(githubClient, `
const fs = require('node:fs');
const [cmd, op, tag] = process.argv.slice(2);
const state = process.env.FIXTURE_GITHUB_STATE;
const ci = () => ({ id: 9101, run_attempt: 1, head_sha: JSON.parse(fs.readFileSync(state + '.run')).head_sha,
  event: 'push', path: '.github/workflows/ci.yml', head_branch: 'main', status: 'completed', conclusion: 'success' });
if (cmd === 'api' && op.endsWith('/actions/runs/7101')) console.log(fs.readFileSync(state + '.run', 'utf8'));
else if (cmd === 'api' && op.includes('/workflows/ci.yml/runs?event=push&head_sha=' + ci().head_sha))
  console.log(JSON.stringify({ workflow_runs: [ci()] }));
else if (cmd === 'api' && op.endsWith('/actions/runs/9101')) console.log(JSON.stringify(ci()));
else if (cmd === 'api' && op.endsWith('/actions/runs/9101/attempts/1/jobs?per_page=100'))
  console.log(JSON.stringify({ jobs: ${JSON.stringify(policy.qualification.jobs)}.map(name => ({ name, conclusion: 'success' })) }));
else if (cmd === 'run' && op === 'list' && process.argv.includes('ci.yml') && process.argv.includes(ci().head_sha))
  console.log(JSON.stringify([{ databaseId: ci().id, attempt: ci().run_attempt, headSha: ci().head_sha, headBranch: 'main', event: 'push', status: 'completed',
    conclusion: fs.existsSync(state + '.failed-ci') ? 'failure' : 'success' }]));
else if (cmd === 'api' && op.endsWith('/actions/runs/7101/attempts/2/jobs?per_page=100'))
  console.log(JSON.stringify({ jobs: [{ name: 'prepare', conclusion: 'success' }] }));
else if (cmd === 'api' && op.includes('/commits/refs%2Ftags%2F'))
  console.log(JSON.parse(fs.readFileSync(state + '.run')).head_sha);
else if (cmd === 'api' && op === 'repos/omnitron-dev/omni/git/ref/tags/v${version}')
  console.log(fs.readFileSync(state + '.ref', 'utf8'));
else if (cmd === 'api' && op === 'repos/omnitron-dev/omni')
  console.log(JSON.stringify({ full_name: 'omnitron-dev/omni', html_url: 'https://github.com/omnitron-dev/omni',
    archived: false, disabled: false, permissions: { push: true } }));
else if (cmd === 'api' && op.includes('/actions/runs/7101/artifacts?per_page=100')) console.log(fs.readFileSync(state + '.artifacts', 'utf8'));
else if (cmd === 'run' && op === 'download' && tag === '7101') {
  const expected = JSON.parse(fs.readFileSync(state + '.artifacts')).artifacts[0].name;
  if (process.argv[process.argv.indexOf('--name') + 1] !== expected) process.exit(1);
  fs.cpSync(state + '.batch', process.argv[process.argv.indexOf('--dir') + 1], { recursive: true });
}
else if (cmd === 'api' && op === '--paginate' && tag === 'repos/omnitron-dev/omni/releases') {
  if (fs.existsSync(state)) console.log(fs.readFileSync(state, 'utf8'));
}
else if (cmd === 'release' && op === 'create' && process.argv.includes('--verify-tag')) {
  if (fs.existsSync(state + '.blocked')) process.exit(1);
  fs.writeFileSync(state, tag, { flag: 'wx' });
  fs.copyFileSync(process.argv[process.argv.indexOf('--notes-file') + 1], state + '.body');
  process.exit(1); // GitHub accepted the release, but its reply was lost.
}
else if (cmd === 'release' && op === 'view' && fs.readFileSync(state, 'utf8') === tag) {
  console.log(JSON.stringify({ tagName: tag, isPrerelease: true, isDraft: false, url: 'https://github.com/omnitron-dev/omni/releases/tag/' + tag,
    publishedAt: '2026-01-01T00:00:00Z', body: fs.readFileSync(state + '.body', 'utf8') }));
} else process.exit(1);
`, { mode: 0o600 });
  const buildRecord = path.join(temp, 'build-record');
  const acceptanceRecord = path.join(temp, 'acceptance-record');
  // This child models a local operator with a bare Git remote, fake GitHub and a loopback registry.
  const env = { ...process.env, GITHUB_ACTIONS: 'false', FIXTURE_GITHUB_CLIENT: githubClient, FIXTURE_GITHUB_STATE: githubState, CI: 'true', NPM_CONFIG_USERCONFIG: npmrc, NPM_CONFIG_CACHE: path.join(temp, 'npm-cache'),
    GIT_CONFIG_GLOBAL: path.join(temp, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Fixture',
    GIT_COMMITTER_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@localhost', GIT_COMMITTER_EMAIL: 'fixture@localhost' };
  const exec = (bin, args, cwd = workspace) => run(bin, args, { cwd, env, signal: t.signal });
  const git = async (...args) => (await exec('git', args)).stdout.trim();
  const release = (...args) => exec(process.execPath, [path.join(repo, 'node_modules/@xec-sh/cli/bin/xec'), 'release', version, ...args]);
  const publication = async (...args) => {
    const { stdout } = await release(...args, '--registry', registry);
    return JSON.parse(stdout.slice(stdout.lastIndexOf('\n{') + 1));
  };
  const json = (name, value) => fs.writeFile(path.join(workspace, name), JSON.stringify(value, null, 2));
  // Exercise the checked-in recipe with its complete relative module tree.
  // A hand-picked entrypoint list silently drops new shared dependencies.
  await fs.cp(path.join(repo, 'scripts'), path.join(workspace, 'scripts'), { recursive: true });
  await fs.cp(path.join(repo, '.xec'), path.join(workspace, '.xec'), { recursive: true, filter: file => !file.includes('/.tmp') });
  const tarReader = 'apps/omnitron/data/operations/tar-members.js';
  await fs.cp(path.join(repo, tarReader), path.join(workspace, tarReader));
  // This registry fixture publishes two tiny packages and has no Omnitron app.
  // Its explicit policy has no application SDK requirements; the real guard is
  // independently exercised above before any version/Git/build state exists.
  // Run the fixture via the same Node as the CLI. Temporary directories
  // need not permit direct execution. Exercise the real gh arguments.
  const cliDriver = path.join(workspace, '.xec/commands/release.js');
  const driverSource = await fs.readFile(cliDriver, 'utf8');
  const fixtureDriver = driverSource.replace('githubRun = releaseCommand', 'githubRun = fixtureRun');
  assert.notEqual(fixtureDriver, driverSource);
  await fs.writeFile(cliDriver, fixtureDriver + `
function fixtureRun(cwd, executable, args, options) {
  if (executable !== 'gh') return releaseCommand(cwd, executable, args, options);
  return releaseCommand(cwd, process.execPath, [process.env.FIXTURE_GITHUB_CLIENT, ...args], options);
}
`);
  await fs.appendFile(path.join(workspace, '.xec/release-policy.mjs'), '\npolicy.buildDependencies = [];\n');
  // Npm publication must not invoke runtime qualification. Its independent
  // transition/rollback failure and resume contracts have a separate suite.
  await fs.writeFile(path.join(workspace, '.xec/qualification.mjs'), 'export async function qualifyRelease() { throw Error("Npm publication invoked runtime qualification"); }\nexport async function verifyQualifiedRevision() { throw Error("This fixture does not qualify a previous runtime"); }\n');
  // These two registry fixtures have no backend/Console graph or pnpm registry
  // metadata. The real producer and retained-output verifier have separate tests.
  const buildHelper = path.join(workspace, '.xec/release/build.js');
  await fs.writeFile(buildHelper, (await fs.readFile(buildHelper, 'utf8'))
    .replaceAll("(await json(path.join(root, 'package.json'))).packageManager",
      "'pnpm@' + await run(root, 'pnpm', ['--version'])")
    .replace('export async function retainPreparationRuntime(root, workspace, context) {',
      'export async function retainPreparationRuntime(root, workspace, context) { return;\n')
    .replace('export async function verifyPreparationRuntime(directory, identity) {',
      'export async function verifyPreparationRuntime(directory, identity) { return {};\n')
    .replace('export async function finalizePreparationBuild(root, version, context) {',
      `export async function finalizePreparationBuild(root, version, context) {
        const fixturePrepared = await releaseOps.loadPreparedRelease(root, version);
        await saveEvidence(path.join(preparationBuildDirectory(root, fixturePrepared.commit), 'PREPARATION.json'), {
          kind: 'clean-package-preparation', identity: context.identity, consumerVerified: true,
          acceptedArtifacts: acceptedInventory(fixturePrepared.artifacts),
          publicationReceipts: await publicationReceipts(root, fixturePrepared, context.identity),
        });
        return {};\n`)
    .replace('export async function prepareReleaseArchive({ workspace, file }, revision) {',
      `export async function prepareReleaseArchive({ workspace, file }, revision) {
        const target = await fs.mkdtemp(path.join(path.dirname(file), 'fixture-'));
        await releaseCommand(target, 'tar', ['-xzf', file]);
        const manifest = path.join(target, 'package/package.json');
        await fs.writeFile(manifest, JSON.stringify({ ...await json(manifest), gitHead: revision }));
        await releaseCommand(target, 'tar', ['-czf', file, 'package'], { env: { COPYFILE_DISABLE: '1' } });
        return;`));
  // The fixture publishes two tiny packages, not the complete Omnitron SDK.
  // Observe acceptance after packing without changing the accepted archive bytes.
  await fs.mkdir(path.join(workspace, 'scripts/ci'), { recursive: true });
  await fs.writeFile(path.join(workspace, '.xec/release/packages.js'),
    "import assert from 'node:assert/strict'; import fs from 'node:fs'; import { verifyReleaseArtifact } from '@xec-sh/ops/release'; export async function checkPackageArchives(root, artifacts, {consumer}) { assert.equal(artifacts.length, 2); for (const a of artifacts) await verifyReleaseArtifact(a); fs.mkdirSync(consumer); fs.writeFileSync(consumer+'/audit-checked', 'checked'); }");
  await fs.writeFile(path.join(workspace, 'scripts/ci/check-runtime-consumer.mjs'),
    `import assert from 'node:assert/strict'; import fs from 'node:fs'; assert.equal(fs.readFileSync(process.argv[2]+'/audit-checked', 'utf8'), 'checked');
assert.equal(fs.readFileSync(process.env.NPM_CONFIG_GLOBALCONFIG, 'utf8'), '');
const { execFileSync } = await import('node:child_process');
const { devNull } = await import('node:os');
execFileSync('npm', ['config', 'get', 'registry'], { env: { ...process.env, NPM_CONFIG_USERCONFIG: devNull } });
const record = ${JSON.stringify(acceptanceRecord)};
if (!fs.existsSync(record)) { fs.writeFileSync(record, 'rejected'); throw Error('synthetic consumer rejection'); }
fs.writeFileSync(record, 'archives, audit, runtime');`);
  // The real preflight resolves its parser from tools/lint. Declare the actual
  // installed compiler in the fixture so Xec's clean export installs it too.
  // Lumen AST owns the direct Compiler API package; tools/lint may resolve an
  // alias wrapper with another dependency. Neither parent node_modules tree
  // can satisfy the exported workspace's install.
  const compilerRequire = createRequire(new URL('../../packages/lumen-ast/package.json', import.meta.url));
  assert.equal(compilerRequire('typescript/package.json').name, 'typescript');
  assert.equal(typeof compilerRequire('typescript').createSourceFile, 'function');
  const compilerDirectory = path.dirname(compilerRequire.resolve('typescript/package.json'));
  const nativeDirectory = path.join(workspace, 'vendor/native-dependency');
  await fs.mkdir(nativeDirectory, { recursive: true });
  await fs.writeFile(path.join(nativeDirectory, 'package.json'), JSON.stringify({
    name: '@fixture/native', version: '1.0.0',
    scripts: { install: 'node -e "require(\'node:fs\').writeFileSync(\'native-built\', \'built\')"' },
  }));
  await fs.mkdir(path.join(workspace, 'tools/lint'), { recursive: true });
  await json('tools/lint/package.json', { name: '@fixture/lint', private: true,
    devDependencies: { typescript: `file:${compilerDirectory}`, '@fixture/native': 'file:../../vendor/native-dependency' } });
  await json('package.json', { name: 'fixture', private: true, type: 'module',
    devDependencies: { semver: 'file:' + path.dirname(createRequire(path.join(repo, 'package.json')).resolve('semver/package.json')) },
    scripts: { build: 'node scripts/build.mjs' } });
  await fs.writeFile(path.join(workspace, 'CHANGELOG.md'),
    '# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- Preserve the release receipt.\n\n## [0.1.0] - 2026-01-01\n\n- Original release.\n');
  await fs.writeFile(path.join(workspace, 'scripts/build.mjs'), `
import assert from 'node:assert/strict';
import { realpathSync, writeFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { sep } from 'node:path';
const require = createRequire(new URL('../tools/lint/package.json', import.meta.url));
assert.equal(process.env.TURBO_FORCE, 'true');
assert.equal(process.env.TURBO_CACHE, 'local:w');
assert.equal(process.env.PNPM_CONFIG_SIDE_EFFECTS_CACHE, 'false');
assert.equal(process.env.TZ, 'UTC');
assert.equal(readFileSync(require.resolve('@fixture/native/native-built'), 'utf8'), 'built',
  'pending dependency install scripts must finish before the workspace build');
assert.equal(typeof require('typescript').createSourceFile, 'function');
assert.ok(realpathSync(require.resolve('typescript')).startsWith(realpathSync(process.cwd()) + sep),
  'the clean export must own its installed compiler');
writeFileSync(${JSON.stringify(buildRecord)}, process.cwd());
for (const name of ['base', 'client']) writeFileSync('packages/' + name + '/index.js', 'export default 1;');
`);
  await fs.writeFile(path.join(workspace, 'pnpm-workspace.yaml'), "allowBuilds:\n  '@fixture/native@file:vendor/native-dependency': true\npackages:\n  - 'packages/*'\n  - 'tools/*'\n");
  for (const [folder, name] of [['base', first], ['client', second]]) {
    await fs.mkdir(path.join(workspace, 'packages', folder), { recursive: true });
    await json(`packages/${folder}/package.json`, { name, version: '0.1.0', main: './index.js', files: ['index.js'],
      ...(name === second ? { dependencies: { [first]: 'workspace:*' }, peerDependencies: { [first]: '^0.1.0' } } : {}) });
  }
  await fs.writeFile(path.join(workspace, '.gitignore'), 'node_modules\n.release-artifacts\n.xec/.tmp/\n');
  await exec('pnpm', ['install', '--lockfile-only', '--offline']);
  await fs.symlink(path.join(repo, 'node_modules'), path.join(workspace, 'node_modules'), 'junction');
  await git('init', '-q', '-b', 'main');
  await git('add', '--', '.');
  await git('commit', '-qm', 'Fixture');
  await git('init', '--bare', origin);
  await git('remote', 'add', 'origin', origin);
  await git('push', 'origin', 'HEAD:main');
  await git('tag', '-a', 'unrelated', '-m', 'Unrelated');
  await git('config', 'push.followTags', 'true');
  const before = await git('rev-parse', 'HEAD');
  await release('--dry-run');
  assert.equal(await git('rev-parse', 'HEAD'), before);
  assert.equal(await git('status', '--porcelain'), '');
  assert.equal(await fs.stat(path.join(workspace, '.release-artifacts')).catch(() => null), null);
  const logPath = path.join(workspace, 'CHANGELOG.md');
  const authored = await fs.readFile(logPath, 'utf8');
  await fs.writeFile(logPath, authored.replace('- Preserve the release receipt.', '<!-- pending -->'));
  await git('commit', '-qam', 'Missing release notes');
  const missingHead = await git('rev-parse', 'HEAD');
  await assert.rejects(release('--dry-run'), /Missing release notes/);
  await assert.rejects(release('--prepare-source', '--registry', registry), /Missing release notes/);
  assert.equal(await git('rev-parse', 'HEAD'), missingHead);
  assert.equal(await git('status', '--porcelain'), '');
  assert.equal(store.size, 0);
  await fs.writeFile(logPath, authored);
  await git('commit', '-qam', 'Document changes');
  await release('--prepare-source', '--registry', registry);
  assert.equal(await fs.stat(buildRecord).catch(() => null), null);
  await assert.rejects(git('rev-parse', 'refs/tags/v' + version));
  await assert.rejects(release('--prepare', '--registry', registry), error => error.code === 1 &&
    `${error.stdout}\n${error.stderr}`.includes('dependency-preflight') &&
    `${error.stdout}\n${error.stderr}`.includes(`peerDependencies.${first}: "^0.1.0" must be workspace:*`));
  const versionFiles = (await git('show', '--format=', '--name-only', 'HEAD')).split('\n');
  for (const file of ['CHANGELOG.md', 'packages/base/package.json', 'packages/client/package.json'])
    assert.ok(versionFiles.includes(file), `${file} belongs to the same version commit`);
  assert.equal(await fs.stat(buildRecord).catch(() => null), null, 'preflight must stop before the build');
  assert.deepEqual(await fs.readdir(path.join(workspace, '.release-artifacts', version)), []);
  await assert.rejects(git('rev-parse', 'refs/tags/v' + version));
  const client = JSON.parse(await fs.readFile(path.join(workspace, 'packages/client/package.json'), 'utf8'));
  client.peerDependencies[first] = 'workspace:*';
  await json('packages/client/package.json', client);
  // A lockfile operation must never write through the shared read-only driver link.
  await fs.unlink(path.join(workspace, 'node_modules'));
  try { await exec('pnpm', ['install', '--lockfile-only', '--offline']); }
  finally { await fs.symlink(path.join(repo, 'node_modules'), path.join(workspace, 'node_modules'), 'junction'); }
  await git('add', '--', 'packages/client/package.json', 'pnpm-lock.yaml');
  await git('commit', '-qm', 'Fix internal workspace peer');
  await assert.rejects(release('--prepare', '--registry', registry), /synthetic consumer rejection/);
  const status = async () => JSON.parse((await release('--status', '--registry', registry)).stdout);
  assert.equal((await status()).phase, 'awaiting-acceptance');
  const preparedBuild = await fs.readFile(buildRecord, 'utf8');
  assert.notEqual(preparedBuild, workspace, 'the build must run in the clean export');
  const producerDirectory = path.join(workspace, '.release-artifacts', version, await git('rev-parse', 'HEAD'));
  const producer = JSON.parse(await fs.readFile(path.join(producerDirectory, 'producer.json')));
  assert.equal(producer.stage, 'producer');
  await assert.rejects(fs.access(path.join(producerDirectory, 'release.json')), { code: 'ENOENT' });
  const producerBytes = await Promise.all(producer.artifacts.map(artifact => fs.readFile(path.join(producerDirectory, artifact.file))));
  const retry = await release('--prepare', '--registry', registry);
  assert.doesNotMatch(retry.stdout, /Building isolated packages|Packing @omnitron-dev\//,
    'consumer retry must reuse producer bytes without rebuilding or repacking');
  for (let index = 0; index < producer.artifacts.length; index++)
    assert.deepEqual(await fs.readFile(path.join(producerDirectory, producer.artifacts[index].file)), producerBytes[index]);
  assert.equal(await fs.readFile(buildRecord, 'utf8'), preparedBuild, 'sealed preparation must not build again');
  await release('--prepare', '--registry', registry);
  assert.equal(await fs.readFile(buildRecord, 'utf8'), preparedBuild, 'accepted preparation must not build again');
  const commit = await git('rev-parse', 'HEAD');
  assert.notEqual(commit, before);
  const changelog = await fs.readFile(path.join(workspace, 'CHANGELOG.md'), 'utf8');
  assert.ok(changelog.includes('## [' + version + '] - '));
  assert.match(changelog, /## \[Unreleased\]\s+## \[0\.2\.0-rc\.1\] - \d{4}-\d{2}-\d{2}/);
  assert.match(changelog, /- Preserve the release receipt\./);
  assert.match(changelog, /## \[0\.1\.0\] - 2026-01-01\n\n- Original release\./);
  const next = path.join(temp, 'next');
  await git('worktree', 'add', '-b', 'next', next, 'HEAD');
  await run('git', ['commit', '--allow-empty', '-qm', 'Reviewed correction'], { cwd: next, env });
  const revised = await supersedeDraft(next, version, workspace, async (cwd, executable, args) => (await exec(executable, args, cwd)).stdout.trim());
  assert.equal(revised.commit, commit);
  await assert.rejects(git('rev-parse', 'refs/tags/v' + version));
  // Move the builder's output away. The publishing host has only reviewed source
  // and a GitHub artifact, with no local runtime, acceptance tree or tag.
  await fs.rename(producerDirectory, githubState + '.batch');
  const proof = path.join(workspace, '.release-artifacts/qualification', commit, 'preparation/PREPARATION.json');
  const portable = path.join(githubState + '.batch', 'PREPARATION.json');
  await fs.rename(proof, portable);
  const workflow = { id: 7101, head_sha: commit, head_branch: 'main', path: '.github/workflows/prepare-npm.yml',
    event: 'workflow_dispatch', status: 'completed', conclusion: 'success', run_attempt: 2 };
  const artifact = { id: 8101, name: 'npm-' + version + '-' + commit + '-2', expired: false,
    size_in_bytes: 4096, workflow_run: { id: 7101, head_sha: commit } };
  await fs.writeFile(githubState + '.artifacts', JSON.stringify({ artifacts: [artifact] }));
  await fs.writeFile(githubState + '.run', JSON.stringify({ ...workflow, head_sha: before }));
  await assert.rejects(release('--receive', '7101'), /CI identity differs/);
  await fs.writeFile(githubState + '.run', JSON.stringify(workflow));
  const accepted = await fs.readFile(portable);
  const dispatch = path.join(workspace, '.release-artifacts', version, 'dispatch-' + commit + '.json');
  const intent = 'ce09037e-2426-4b57-b75b-931654eaa87d';
  await fs.writeFile(dispatch, JSON.stringify({ version, commit, runId: 7101, intent }));
  await assert.rejects(release('--receive', '7101'), /saved dispatch request/);
  await fs.writeFile(githubState + '.run', JSON.stringify({ ...workflow, display_title: 'npm ' + version + ' at ' + commit + ' ' + intent }));
  await fs.writeFile(portable, JSON.stringify({ ...JSON.parse(accepted), consumerVerified: false }));
  await assert.rejects(release('--receive', '7101'), /consumer acceptance is incomplete/);
  await assert.rejects(fs.stat(producerDirectory), { code: 'ENOENT' });
  await assert.rejects(git('rev-parse', 'refs/tags/v' + version));
  await fs.writeFile(portable, accepted);
  const physical = await fs.realpath(workspace);
  const receive = revision => release('--receive', '7101', '--workspace', physical, '--prepared-commit', revision);
  await assert.rejects(receive(commit), /Prepared checkout must match/);
  // Only the mocked GitHub artifact reader is used here. Restore the local
  // test remote before exercising any publication operation.
  await git('remote', 'set-url', 'origin', 'https://github.com/omnitron-dev/omni.git');
  try {
    await assert.rejects(receive(before), /Prepared checkout must match/);
    await receive(commit);
  } finally { await git('remote', 'set-url', 'origin', origin); }
  await release('--receive', '7101');
  const prepared = await status();
  assert.equal(prepared.phase, 'prepared');
  assert.equal(prepared.publication.receipt, path.join(producerDirectory, 'PREPARATION.json'));
  assert.equal(await git('rev-parse', 'refs/tags/v' + version + '^{commit}'), commit);
  const manifest = JSON.parse(await fs.readFile(path.join(workspace, '.release-artifacts', version, commit, 'release.json')));
  assert.deepEqual(manifest.artifacts.map(p => p.name), [first, second]);
  for (const artifact of manifest.artifacts) {
    const tarball = path.join(workspace, '.release-artifacts', version, commit, artifact.file);
    const packed = JSON.parse((await exec('tar', ['-xOf', tarball, 'package/package.json'])).stdout);
    assert.equal(packed.gitHead, commit);
    if (artifact.name === first) assert.equal(await fs.readFile(acceptanceRecord, 'utf8'), 'archives, audit, runtime');
  }
  const ref = 'refs/tags/v' + version;
  for (const flag of ['--publish', '--resume']) {
    await assert.rejects(release(flag, '--registry', registry), /Remote release tag is missing/);
    assert.equal(await git('ls-remote', '--tags', 'origin', ref), '');
    assert.equal(writes.size, 0);
  }
  const githubRef = sha => fs.writeFile(githubState + '.ref', JSON.stringify({ ref, object: { type: 'tag', sha } }));
  await githubRef(before);
  await assert.rejects(release('--finish', '--registry', registry), /GitHub tag .* differs/);
  assert.equal(writes.size, 0, 'a mismatched GitHub tag must stop the shared workflow before any PUT');
  await githubRef(await git('rev-parse', ref));
  await fs.writeFile(githubState + '.failed-ci', '');
  await assert.rejects(release('--resume', '--registry', registry), /Expected a successful ci.yml/);
  assert.equal(writes.size, 0, 'Xec must recheck the latest CI result before any PUT');
  await fs.unlink(githubState + '.failed-ci');
  await assert.rejects(release('--finish', '--registry', registry), /Publication interrupted for @omnitron-dev\/omnitron/);
  assert.deepEqual((await status()).uploads.uncertain, [first]);
  await assert.rejects(release('--resume', '--registry', registry), /Upload outcome unknown/);
  assert.deepEqual([...writes], [[first, 1]]);
  store.set(first, invisible);
  invisible.versions[version].gitHead = before;
  await assert.rejects(release('--resume', '--registry', registry), /Cannot verify registry state/);
  assert.deepEqual([...writes], [[first, 1]], 'conflicting provenance must stop before publishing a sibling');
  invisible.versions[version].gitHead = commit;
  await assert.rejects(release('--resume', '--registry', registry), /Publication interrupted for @omnitron-dev\/client[^\n]*\nnpm E403/);
  assert.equal(await fs.stat(githubState).catch(() => null), null);
  assert.equal(await git('ls-remote', '--tags', 'origin', 'refs/tags/unrelated'), '');
  assert.equal((await git('ls-remote', 'origin', 'refs/heads/main')).split(/\s/)[0], commit);
  assert.equal(store.size, 1);
  const paused = await status();
  assert.equal(paused.phase, 'partial-publication');
  assert.equal(paused.uploads.confirmed, 1);
  assert.deepEqual(paused.uploads.rejected, [{ name: second, code: 'E403' }]);
  await assert.rejects(supersedeDraft(next, version, workspace, async (cwd, executable, args) => (await exec(executable, args, cwd)).stdout.trim()), /publication receipts/);
  interrupt = false;
  // The registry accepts the remaining package, but GitHub never receives the release.
  await fs.writeFile(githubState + '.blocked', '');
  await assert.rejects(release('--publish', '--registry', registry), /GitHub publication is unconfirmed/);
  assert.equal((await status()).phase, 'registry-receipts-complete');
  assert.equal(await fs.stat(githubState).catch(() => null), null);
  const attempts = [[first, 1], [second, 2]];
  assert.deepEqual([...writes], attempts);
  await fs.unlink(githubState + '.blocked');
  const shipped = await publication('--resume');
  assert.deepEqual([...writes], attempts, 'resuming GitHub creation must never upload a confirmed package again');
  assert.deepEqual(shipped.sources, ['registry', 'github']);
  assert.equal(shipped.complete, true);
  assert.equal(shipped.commit, commit);
  assert.equal(shipped.packages, 2);
  assert.match(shipped.sha256, /^[a-f0-9]{64}$/);
  assert.equal(shipped.url, 'https://github.com/omnitron-dev/omni/releases/tag/v' + version);
  const complete = await status();
  assert.equal(complete.phase, 'registry-receipts-complete');
  assert.equal(complete.uploads.confirmed, 2);
  assert.equal(await fs.readFile(githubState, 'utf8'), 'v' + version);
  const preparedNotes = await fs.readFile(path.join(producerDirectory, 'NOTES.md'), 'utf8');
  assert.equal(await fs.readFile(githubState + '.body', 'utf8'), preparedNotes);
  assert.match(preparedNotes, /Preserve the release receipt/);
  assert.ok(preparedNotes.includes('/blob/' + commit + '/CHANGELOG.md#020-rc1---'));
  await fs.writeFile(githubState + '.body', 'Partial release without inventory');
  await assert.rejects(release('--github-only', '--registry', registry), /GitHub release .* differs.*notes/);
  await fs.writeFile(githubState + '.body', preparedNotes.replace('Preserve the release receipt.', 'Wrong notes.'));
  await assert.rejects(release('--github', '--registry', registry), /GitHub release .* differs.*notes/);
  await fs.writeFile(githubState + '.body', preparedNotes);
  store.get(first).versions[version].gitHead = before;
  await assert.rejects(release('--github', '--registry', registry), /Registry packages came from different commits/);
  store.get(first).versions[version].gitHead = commit;
  const downloadsBeforeRecovery = new Map(downloads);
  await fs.writeFile(githubState + '.failed-ci', '');
  const journal = path.join(producerDirectory, 'publication.jsonl');
  const beforeRecovery = await fs.readFile(journal);
  await assert.rejects(release('--github-only', '--workspace', next, '--registry', registry), /differs from HEAD/);
  await fs.appendFile(path.join(producerDirectory, 'NOTES.md'), '\nUnreviewed edits');
  await assert.rejects(release('--github-only', '--workspace', workspace, '--registry', registry), /notes differ from the tagged/);
  await fs.writeFile(path.join(producerDirectory, 'NOTES.md'), preparedNotes);
  assert.deepEqual(await publication('--github-only', '--workspace', workspace), shipped);
  assert.deepEqual(await fs.readFile(journal), beforeRecovery, 'registry recovery must not write publisher receipts');
  await fs.unlink(githubState + '.failed-ci');
  for (const name of [first, second]) assert.ok(downloads.get(name) > downloadsBeforeRecovery.get(name),
    'GitHub recovery must download the exact archived bytes again for ' + name);
  assert.deepEqual([...writes], attempts, 'GitHub recovery cannot upload packages');
  assert.doesNotMatch(preparedNotes, /Original release|Committed history/);
  assert.equal(store.size, 2);
  const receipts = (await fs.readFile(path.join(workspace, '.release-artifacts', version, commit, 'publication.jsonl'), 'utf8'))
    .trim().split('\n').map(line => JSON.parse(line));
  assert.ok(receipts.some(entry => entry.name === second && entry.state === 'unconfirmed'));
  assert.ok(receipts.some(entry => entry.name === second && entry.state === 'awaiting-registry'));
  assert.ok(receipts.some(entry => entry.name === second && entry.state === 'registry-confirmed'));
  assert.ok(stagedReads >= 2);
  for (const name of [first, second]) assert.ok(downloads.get(name) > 0, `${name} must be downloaded and verified`);
  for (const flag of ['--publish', '--finish']) assert.deepEqual(await publication(flag), shipped);
  assert.equal(await fs.readFile(path.join(workspace, 'CHANGELOG.md'), 'utf8'), changelog,
    'publication and resume must preserve authored release history');
  assert.deepEqual([...writes], attempts);
  for (const doc of store.values()) assert.deepEqual(doc['dist-tags'], { rc: version });
  store.get(first).versions[version].dist.integrity = 'sha512-foreign';
  await assert.rejects(release('--resume', '--registry', registry), /Registry archive differs/);
  assert.deepEqual([...writes], attempts);
});

test('success does not report a failure', () => {
  assert.doesNotThrow(() => assertPipelineSucceeded({ success: true, steps: [] }));
});
test('preserves stdout-only failures and stderr while excluding skipped dependents', () => {
  assert.throws(() => assertPipelineSucceeded({ success: false, steps: [
    { name: 'consumer-install', success: false, exitCode: 1, error: 'Command exited with code 1', stdout: 'specific npm or cleanup failure', stderr: 'additional context' },
    { name: 'consumer-runtime', success: false, skipped: true, error: 'Skipped due to dependency failure' },
  ] }), error => error.message.includes('specific npm or cleanup failure') && error.message.includes('additional context') && !error.message.includes('consumer-runtime'));
});
test('bounds diagnostic tails without losing the final reason', () => {
  assert.throws(() => assertPipelineSucceeded({ success: false, steps: [
    { name: 'consumer', success: false, exitCode: 1, stdout: 'x'.repeat(100_000) + 'final-reason', stderr: '', outputTruncated: true },
  ] }), error => error.message.length < 17_000 && error.message.includes('final-reason') && error.message.includes('output truncated'));
});
test('skipped-only outcomes still reject publication', () => {
  assert.throws(() => assertPipelineSucceeded({ success: false, steps: [{ success: false, skipped: true }] }), /did not complete/);
});
