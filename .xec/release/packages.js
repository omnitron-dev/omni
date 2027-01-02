/** Validate the public entry points of actual package archives after a build. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Pipeline } from '@xec-sh/ops/pipeline';
import { releaseCommand, verifyReleaseArtifact, inspectPackedPackage } from '@xec-sh/ops/release';
import semver from 'semver';
import { assertConsumerArchives, inlinedDevDependencies, retainedBuildImports, workspaceReferenceFindings } from '../../scripts/lib/package-imports.mjs';
import { auditDependencies } from './dependency-audit.js';
import { checkArchiveSourceMaps } from './build.js';
import { withRegistrySession } from './registry-reader.js';
import { projectRegistry } from '../release-registry.js';
import { assertPipelineSucceeded } from '../../scripts/lib/pipeline-result.mjs';
import { assertRuntimeFiles } from '../../apps/omnitron/scripts/runtime-files.js';

/** Use the same script-free downloads and independent rebuild with or without a local reader. */
export function consumerNpm(cwd, env, action, { file, lockOnly = false } = {}) {
  if (!['install', 'ci', 'rebuild'].includes(action) || (file && action === 'rebuild')) throw Error('Invalid npm consumer phase');
  return { command: 'npm', args: [action, ...(lockOnly ? ['--package-lock-only'] : []),
    ...(action === 'rebuild' ? [] : ['--ignore-scripts']), ...(file ? ['--userconfig=' + file] : []),
    '--omit=dev', '--no-audit', '--no-fund', '--registry=' + projectRegistry,
    ...['@omnitron-dev', '@xec-sh', '@kysera'].map(scope => '--' + scope + ':registry=' + projectRegistry)],
    cwd, shell: false, env: env ?? process.env, envMode: 'replace' };
}

/** Consumer acceptance never builds or packs: it consumes this exact immutable batch. */
export async function checkPackageArchives(root, artifacts, { consumer, reader, run = releaseCommand, signal, env } = {}) {
  const execute = (cwd, command, args, options) => run(cwd, command, args, { signal, envMode: 'replace', env: env ?? process.env, ...options });
  const streamOutput = event => { if (event.type === 'command-output') process[event.stream].write(event.text); };
  const selected = new Map(artifacts.map(artifact => [artifact.name, artifact]));
  if (selected.size !== artifacts.length) throw new Error('Duplicate archive identity');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-pack-check-'));
  const archives = new Map();
  let prismConsumer;
  const failures = [];
  let packages = 0;
  let targets = 0;
  const totals = { references: 0, maps: 0, sources: 0 };
  const strings = value => typeof value === 'string' ? [value]
    : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  function prepareConsumer(destination, roots) {
    const consumer = path.resolve(destination);
    fs.mkdirSync(consumer);
    fs.mkdirSync(path.join(consumer, 'archives'));
    const dependencies = {};
    function include(name) {
      if (dependencies[name] || !archives.has(name)) return;
      const { manifest, filename } = archives.get(name);
      const relative = 'archives/' + path.basename(filename);
      dependencies[name] = 'file:./' + relative;
      fs.copyFileSync(filename, path.join(consumer, relative));
      for (const dependency of Object.keys({
        ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies,
      })) include(dependency);
    }
    for (const name of roots) {
      if (!archives.has(name)) throw new Error('Required public package is absent: ' + name);
      include(name);
    }
    fs.writeFileSync(path.join(consumer, 'package.json'), JSON.stringify({ private: true, dependencies }));
  }

  async function verifyConsumers(runtime) {
    const lumen = path.join(temporary, 'lumen-runtime');
    const allPublic = path.join(temporary, 'all-public');
    const profiles = [
      { name: 'runtime', cwd: runtime, roots: ['@omnitron-dev/omnitron', '@omnitron-dev/netron-react'] },
      { name: 'all-public', cwd: allPublic, roots: archives.keys() },
      { name: 'lumen', cwd: lumen, roots: ['@omnitron-dev/lumen'] },
    ];
    const install = Pipeline.create('npm-consumer-install');
    const verify = Pipeline.create('npm-consumer-verification');
    for (const { cwd, roots } of profiles) prepareConsumer(cwd, roots);
    const runPipeline = async pipeline => {
      const result = await pipeline.run({}, { signal, concurrency: 2, onEvent(event) {
        if (event.type === 'step-start') console.log('npm consumer ' + event.step);
        if (event.type === 'step-output') process[event.stream].write(event.text);
      } });
      assertPipelineSucceeded(result);
    };
    const dependencies = async file => {
      for (const { name, cwd } of profiles) {
        const locked = name === 'all-public';
        install.step(name + '-resolve', {
          run: consumerNpm(cwd, env, 'install', { file, lockOnly: locked }),
          timeout: 20 * 60_000,
        });
        if (locked) install.step(name + '-install', {
          dependsOn: [name + '-resolve'], run: consumerNpm(cwd, env, 'ci', { file }), timeout: 30 * 60_000,
        });
        verify.step(name + '-rebuild', { run: consumerNpm(cwd, env, 'rebuild'), timeout: 10 * 60_000 });
        verify.step(name + '-integrity', { dependsOn: [name + '-rebuild'], run: async () => {
          const verified = assertConsumerArchives(cwd, archives);
          console.log(`npm consumer ${name}: ${verified} installed SDK archives verified`);
        } }).step(name + '-audit', { dependsOn: [name + '-integrity'],
          run: ctx => auditDependencies(cwd, 'npm', { run, signal: ctx.signal, env }), timeout: 5 * 60_000 });
      }
      await runPipeline(install);
    };
    if (reader) await withRegistrySession(temporary, reader, dependencies);
    else await dependencies();
    await runPipeline(verify);
    await execute(root, process.execPath, [path.join(root, 'packages/lumen/tests/npm-glob-consumer.js'), lumen, runtime]);
    return { lumenConsumer: lumen, allPublic };
  }

  try {
    const workspaces = [];
    for (const group of ['packages', 'apps']) {
      for (const entry of fs.readdirSync(path.join(root, group), { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const directory = path.join(root, group, entry.name);
        const source = path.join(directory, 'package.json');
        if (fs.existsSync(source)) workspaces.push({ directory, source, workspace: JSON.parse(fs.readFileSync(source, 'utf8')) });
      }
    }
    const workspaceNames = new Set(workspaces.map(({ workspace }) => workspace.name));
    const invalidReferences = workspaces.flatMap(({ workspace }) =>
      workspaceReferenceFindings(workspace, workspaceNames).map(finding => `${workspace.name}: ${finding}`));
    if (invalidReferences.length) throw new Error('Invalid workspace references:\n' + invalidReferences.join('\n'));
    for (const { directory, source, workspace } of workspaces) {
      if (workspace.private) continue;
      const artifact = selected.get(workspace.name);
      if (!artifact || artifact.version !== workspace.version) throw new Error('Archive inventory differs: ' + workspace.name);
      const { sourceMaps } = await checkArchiveSourceMaps(artifact, signal);
      for (const key of Object.keys(totals)) totals[key] += sourceMaps[key];
      const { manifest, files } = await inspectPackedPackage(root, artifact.file, artifact, execute);
      const packed = { filename: artifact.file };
      // Public Omnitron packages arrive built. Check the manifest in the tarball
      // before npm installs it, including npm's implicit node-gyp install.
      const installHooks = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare',
        'predependencies', 'dependencies', 'postdependencies'];
      const hook = installHooks.find(name => typeof manifest.scripts?.[name] === 'string' && manifest.scripts[name].trim());
      if (hook || (files.has('binding.gyp') && manifest.gypfile !== false))
        throw Error(`${manifest.name}: archive declares an npm installation hook (${hook ?? 'binding.gyp'})`);
      if (manifest.name === '@omnitron-dev/omnitron') {
        assertRuntimeFiles(workspace, files, 'data/');
        assertRuntimeFiles(workspace, files, 'bin/');
      }
      if (manifest.name === '@omnitron-dev/lumen') {
        const native = [...files].filter(file => file.startsWith('node_modules/') &&
          (file.endsWith('.node') || /node_modules\/(?:@rolldown\/|rolldown\/|lightningcss(?:-|\/)|fsevents\/|napi-windows-process-start-time\/)/.test(file)));
        if (native.length) throw Error('Platform-specific dependencies in the Lumen archive: ' + native.join(', '));
      }
      const inlined = inlinedDevDependencies(workspace);
      const prism = manifest.name === '@omnitron-dev/prism';
      if (inlined.size || prism) {
        const unpacked = fs.mkdtempSync(path.join(temporary, 'archive-'));
        await execute(root, 'tar', ['-xf', packed.filename, '-C', unpacked]);
        const packageDir = path.join(unpacked, 'package');
        if (inlined.size) {
          for (const finding of retainedBuildImports(packageDir, files, inlined)) {
            failures.push(`${manifest.name}: inlined build dependency escaped: ${finding}`);
          }
        }
        if (prism) prismConsumer = { unpacked, packageDir, directory };
      }
      if (['@omnitron-dev/netron-react', '@omnitron-dev/prism'].includes(manifest.name)) {
        for (const [subpath, conditions] of Object.entries(manifest.exports)) {
          const client = manifest.name === '@omnitron-dev/netron-react'
            ? ['.', './hooks', './auth', './test'].includes(subpath)
            : !['./http', './update-monitor', './utils/format-crypto', './cli'].includes(subpath);
          for (const target of strings(conditions).filter(file => /\.(?:cjs|mjs|js)$/.test(file))) {
            const source = await execute(root, 'tar', ['-xOf', packed.filename, 'package/' + target.slice(2)]);
            const hasDirective = /^(?:['"]use strict['"];\s*)?['"]use client['"];/.test(source.trimStart());
            if (hasDirective !== client) failures.push(`${manifest.name}${subpath.slice(1)}: incorrect React boundary in ${target}`);
          }
        }
      }
      if (manifest.engines?.node) {
        const minimum = semver.minVersion(manifest.engines.node);
        const resolver = createRequire(source);
        for (const dependency of Object.keys(manifest.dependencies ?? {})) {
          // Follow Node's search order for either isolated or hoisted installs.
          // Resolving the manifest directly would require a package.json export.
          const installed = resolver.resolve.paths(`${dependency}/package.json`)
            .map(base => path.join(base, dependency, 'package.json')).find(file => fs.existsSync(file));
          if (!installed) throw new Error(`${manifest.name}: installed dependency is absent: ${dependency}`);
          const required = JSON.parse(fs.readFileSync(installed, 'utf8')).engines?.node;
          if (required && !semver.satisfies(minimum, required)) {
            failures.push(`${manifest.name}: Node ${minimum} is below the requirement of ${dependency} (${required})`);
          }
        }
      }
      const publicTargets = [...new Set([
        ...strings(manifest.exports), ...strings(manifest.bin),
        manifest.main, manifest.module, manifest.types, manifest.typings,
      ].filter(Boolean))];
      for (const target of publicTargets) {
        targets++;
        const normalized = target.replace(/^\.\//, '');
        const pattern = new RegExp('^' + normalized.split('*').map(escape).join('.*') + '$');
        if (path.isAbsolute(normalized) || normalized.split('/').includes('..') ||
            ![...files].some(file => pattern.test(file))) {
          failures.push(`${manifest.name}: exported file is absent from the archive: ${target}`);
        }
      }
      packages++;
      archives.set(manifest.name, { manifest, filename: packed.filename });
    }
    if (packages !== selected.size) throw new Error('Archive inventory contains unexpected packages');
    if (!failures.length && prismConsumer) await checkPrismConsumer(prismConsumer);
    if (!failures.length && consumer) {
      const { lumenConsumer, allPublic } = await verifyConsumers(consumer);
      await execute(root, process.execPath, [path.join(root, 'packages/lumen-ast/test/runtime/bundle-consumer.js'), lumenConsumer]);
      const consumerEnv = { ...(env ?? process.env), LUMEN_CONSUMER_ROOT: lumenConsumer };
      // Reuse the official-client, native SSR and real-browser suites against this installation.
      // Fixtures are copied into the consumer; no source/dist aliases satisfy imports.
      await execute(path.join(root, 'packages/lumen'), 'pnpm', ['exec', 'vitest', 'run', 'tests/mcp-stdio.test.ts', 'tests/ssr-consumer-peers.test.ts', '--maxWorkers', '1',
        '--no-cache', '--fsModuleCachePath', path.join(temporary, 'mcp-cache')], {
        env: consumerEnv, timeoutMs: 120_000, onEvent: streamOutput,
      });
      const browserCwd = path.join(root, 'packages/lumen-ui');
      await execute(browserCwd, 'pnpm', ['exec', 'playwright', 'install', '--only-shell', 'chromium'], { timeoutMs: 300_000, onEvent: streamOutput });
      const prism = path.join(root, 'packages/prism');
      fs.copyFileSync(path.join(prism, 'tests/fixtures/admin-data-focus.tsx'), path.join(allPublic, 'admin-data-focus.tsx'), fs.constants.COPYFILE_EXCL);
      await execute(prism, 'pnpm', ['exec', 'vitest', 'run', 'src/components/admin-filters/admin-data-table-browser.test.ts',
        '--maxWorkers', '1', '--no-cache', '--fsModuleCachePath', path.join(temporary, 'prism-cache')], {
        env: { ...(env ?? process.env), PRISM_CONSUMER_ROOT: allPublic }, timeoutMs: 120_000, onEvent: streamOutput,
      });
      // The suite builds independent browser fixtures from the installed archives.
      // Keep per-test deadlines and allow their aggregate work on external storage.
      await execute(browserCwd, 'pnpm', ['run', 'test:browser', '--output', path.join(temporary, 'browser-results')], {
        env: consumerEnv, timeoutMs: 600_000, onEvent: streamOutput,
      });
    }
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }

  async function checkPrismConsumer({ unpacked, packageDir, directory }) {
    // A clean consumer checkout has no workspace dist. Link only third-party
    // peers and styles; all SDK imports, including transitive imports from SSR
    // entry points, must resolve from this verified batch in any traversal order.
    const modules = path.join(unpacked, 'node_modules');
    const internal = '@omnitron-dev/';
    const visited = new Set();
    const peers = new Set();
    async function include(name, expected) {
      const archive = archives.get(name);
      if (!archive || archive.manifest.version !== expected || !/^@omnitron-dev\/[a-z0-9][a-z0-9._-]*$/.test(name))
        throw Error('Missing or mismatched Prism SDK archive: ' + name);
      if (visited.has(name)) return;
      visited.add(name);
      if (name !== '@omnitron-dev/prism') {
        const target = path.join(modules, name);
        fs.mkdirSync(target, { recursive: true });
        await verifyReleaseArtifact(selected.get(name));
        await execute(root, 'tar', ['-xf', archive.filename, '-C', target, '--strip-components=1']);
      }
      const { dependencies, optionalDependencies, peerDependencies } = archive.manifest;
      for (const [dep, version] of Object.entries({ ...peerDependencies, ...optionalDependencies, ...dependencies })) {
        if (dep.startsWith(internal)) await include(dep, version);
        else peers.add(dep);
      }
    }
    await include('@omnitron-dev/prism', selected.get('@omnitron-dev/prism').version);
    for (const peer of peers) {
      if (!/^(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(peer))
        throw Error('Invalid Prism dependency name: ' + peer);
      const installed = [directory, root].map(base => path.join(base, 'node_modules', peer)).find(file => fs.existsSync(file));
      if (installed) {
        const link = path.join(modules, peer);
        fs.mkdirSync(path.dirname(link), { recursive: true });
        fs.symlinkSync(installed, link, 'dir');
      }
    }
    await execute(root, process.execPath, [path.join(directory, 'test/runtime/bundle-consumer.mjs'), packageDir]);
  }
  if (failures.length) {
    throw new Error(failures.join('\n'));
  } else {
    console.log(`${packages} package archives, ${targets} public targets: all files present`);
    console.log(`Source maps: ${totals.references} references, ${totals.maps} maps, ${totals.sources} sources verified`);
  }

}
