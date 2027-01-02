import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readPrivateRecord, writePrivateRecord } from '../apps/omnitron/src/daemon/execution-journal.ts';
import { runBuildPhase } from './local-runtime-space.js';

// One slot per physical cache, exclusively under .runtime-build.lock. A pnpm
// graph contains absolute paths (notably the workspace validation record).
// Keep that path stable while changing the entire checkout on every build.
const slotName = '.runtime-dependencies-v1';
const missing = error => { if (error.code !== 'ENOENT') throw error; };
const inspect = file => fs.lstat(file, { bigint: true }).catch(missing);
const hash = () => createHash('sha256');
const fingerprint = data => hash().update(data).digest('hex');
const stamp = s => [s.dev, s.ino, s.mode, s.uid, s.nlink, s.size, s.ctimeNs, s.mtimeNs].join('/');
const privateOwner = s => !process.getuid || s.uid === BigInt(process.getuid());
const inside = (dir, file) => file === dir || file.startsWith(dir + path.sep);
const config = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc', '.pnpmrc',
  'pnpmfile.*', '.pnpmfile.*', '.pnpm-config.*', 'patches/**', '*.patch', '*.tgz', 'yarn.lock',
  '.node-version', '.nvmrc', 'package-lock.json', 'npm-shrinkwrap.json', 'binding.gyp'].map(name => ':(top,glob)**/' + name);
const generated = ['.tmp', '.cache', '.vite', '.vite-temp', '.pnpm-task-run-state-v1'];
const stateFile = '.pnpm-workspace-state-v1.json';
// Do not import the operator's shell into a sealed producer. Keep the host,
// compiler, transport and package-manager inputs. Unusual inputs can also be
// declared by the manifests/configuration or listed in OMNITRON_DEV_BUILD_ENV.
// The probe, install and build use this exact environment via envMode: replace.
const hostInputs = new Set([
  'HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TZ', 'TERM', 'CI', 'NO_COLOR', 'FORCE_COLOR',
  'SSH_AUTH_SOCK', 'SOURCE_DATE_EPOCH', 'OMNITRON_HOME', 'OMNITRON_DEV_CACHE', 'DEVELOPER_DIR', 'SDKROOT',
  'ARCHFLAGS', 'CC', 'CXX', 'CPP', 'CFLAGS', 'CPPFLAGS', 'CXXFLAGS', 'LD', 'LDFLAGS', 'AR', 'ARFLAGS', 'AS',
  'NM', 'RANLIB', 'STRIP', 'LIBTOOL', 'MAKE', 'MAKEFLAGS', 'PYTHONPATH', 'CPATH', 'LIBRARY_PATH', 'C_INCLUDE_PATH',
  'CPLUS_INCLUDE_PATH', 'RUSTFLAGS', 'RUSTC', 'RUSTDOC', 'GOARCH', 'GOOS', 'GOPATH', 'GOROOT', 'JAVA_HOME',
]);
const producerFamilies = [
  /^(?:npm|pnpm|corepack|yarn|node|nodejs|nvm|volta|xdg|turbo|vite|tsx|esbuild|app)(?:_|$)/i,
  /^(?:git|ssl|openssl|curl|lc|dyld|ld|macosx|pkg_config|cmake|ccache|gyp|python|rustup|cargo|cgo|target)_/i,
  /^(?:http|https|all|no)_proxy$/i,
];

function producerEnvironment(source, env) {
  const extra = new Set((env.OMNITRON_DEV_BUILD_ENV ?? '').split(',').map(key => key.trim()));
  const scratch = path.join(path.dirname(source), 'tmp');
  const defaults = new Map([['TMPDIR', scratch], ['TMP', scratch], ['TEMP', scratch], ['PWD', source], ['INIT_CWD', source]]);
  for (const name of extra) defaults.delete(name);
  // Even a normally absent variable must stay absent if a fallback depends on it.
  const declare = data => {
    for (const [, name] of data.toString().matchAll(/(?:\$\{?|process\.env\.)([A-Za-z_][A-Za-z0-9_]*)/g)) {
      defaults.delete(name);
      extra.add(name);
    }
  };
  for (const [key, value] of Object.entries(env)) if (/^(?:pnpm|npm)_config_/i.test(key)) declare(value);
  const materialize = async () => {
    const effective = new Map(Object.entries(env).filter(([key]) =>
      hostInputs.has(key) || extra.has(key) || producerFamilies.some(pattern => pattern.test(key))));
    if ([...defaults.values()].includes(scratch)) await fs.mkdir(scratch, { mode: 0o700 });
    for (const [key, value] of defaults) effective.set(key, value);
    return [...effective.keys()].sort().map(key => [key, effective.get(key)]);
  };
  return { declare, materialize };
}
const externalHook = /^\s*['"]?(?:global[-_]?)?pnpmfile['"]?\s*[:=]/im;
const injected = /inject[-_]?workspace[-_]?packages|["']?injected["']?\s*[:=]/i;

const chunkSize = 256 * 1024;
async function bytes(file, before, signal, { inspectConfig, buffer } = {}) {
  const fd = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = await fd.stat({ bigint: true });
    if (!stat.isFile() || stamp(stat) !== before) throw Error('Dependency changed during inspection');
    if (inspectConfig) {
      const data = await fd.readFile({ signal });
      inspectConfig(data);
      return fingerprint(data);
    }
    // The descriptor already proved its size. Read exactly that many bytes,
    // including short reads, without readFile's second fstat or a stream per file.
    buffer ??= Buffer.allocUnsafe(chunkSize + 1);
    let remaining = stat.size;
    const h = hash();
    do {
      signal.throwIfAborted();
      const length = remaining > BigInt(chunkSize) ? chunkSize : Number(remaining) + 1;
      const { bytesRead } = await fd.read(buffer, 0, length, null);
      if (BigInt(bytesRead) > remaining || (bytesRead === 0 && remaining > 0n))
        throw Error('Dependency changed during inspection');
      h.update(buffer.subarray(0, bytesRead));
      remaining -= BigInt(bytesRead);
    } while (remaining > 0n);
    return h.digest('hex');
  } finally { await fd.close(); }
}

// Prove one addition against the actual pre-install key, not a digest with
// all exports stripped. The old entries (including conditions and order),
// manifest formatting, importers, lockfile and producer stay byte-bound.
function addedExportLinks(source, projects, lists, files, keyOf, installed) {
  const subpath = /^\.\/[\w-]+(?:\/[\w-]+)*$/;
  for (const [name, { root, pkg, suffix }] of lists) {
    const entries = Object.entries(pkg.exports ?? {});
    if (!pkg.files.includes('dist') || !entries.some(([key]) => key === '.') ||
        entries.some(([key]) => key !== '.' && !subpath.test(key))) continue;
    const importers = projects.filter(([, manifest]) =>
      [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies, manifest.peerDependencies]
        .some(deps => Object.hasOwn(deps ?? {}, pkg.name)));
    if (!importers.length || importers.some(([, manifest]) =>
      ![manifest.dependencies, manifest.devDependencies].some(deps => deps?.[pkg.name] === 'workspace:*'))) continue;
    for (const [key, value] of entries) {
      if (key === '.' || key.split('/').includes('node_modules') || Object.keys(value ?? {}).join(',') !== 'types,default' ||
          typeof value.default !== 'string' || !/^\.\/dist\/(?:[\w-]+\/)*[\w-]+\.js$/.test(value.default) ||
          value.default.includes('/node_modules/') || value.types !== value.default.slice(0, -3) + '.d.ts') continue;
      const prior = { ...pkg, exports: { ...pkg.exports } };
      delete prior.exports[key];
      const digest = fingerprint(JSON.stringify(prior, null, 2) + suffix);
      if (keyOf(files.map(entry => entry[0] === name ? [name, digest] : entry)) === installed) {
        const parents = ['.', ...importers.map(([dir]) => dir)];
        return new Map(parents.map(dir => [path.join(dir, 'node_modules', pkg.name), path.join(source, root)]));
      }
    }
  }
}

// A coordinated patch release still needs a real frozen install: pnpm
// records workspace versions. Only seed it from the exact preceding graph.
function releaseLinks(source, projects, lists, files, keyOf, installed) {
  const prior = new Map(), links = new Map(), packages = new Map();
  let version, previous;
  for (const [root, pkg] of projects) {
    if (root === '.' || pkg.private === true) continue;
    const file = path.join(root, 'package.json'), item = lists.get(file);
    if (!item || !/^(apps|packages)\/[^/]+$/.test(root) || packages.has(pkg.name) ||
        typeof pkg.version !== 'string' || !/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.[1-9]\d{0,8}$/.test(pkg.version)) return;
    version ??= pkg.version;
    if (version !== pkg.version) return;
    previous ??= version.replace(/\d+$/, patch => String(Number(patch) - 1));
    prior.set(file, fingerprint(JSON.stringify({ ...pkg, version: previous }, null, 2) + item.suffix));
    const target = path.join(source, root);
    packages.set(pkg.name, target);
    links.set(path.join('node_modules', pkg.name), target);
  }
  if (!prior.size || keyOf(files.map(entry => prior.has(entry[0]) ? [entry[0], prior.get(entry[0])] : entry)) !== installed) return;
  for (const [root, pkg] of projects) {
    for (const deps of [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies, pkg.optionalDependencies]) {
      for (const [name, range] of Object.entries(deps ?? {})) {
        if (!packages.has(name)) continue;
        if (range !== 'workspace:*' || ![pkg.dependencies, pkg.devDependencies].some(d => d?.[name] === range)) return;
        links.set(path.join(root, 'node_modules', name), packages.get(name));
      }
    }
  }
  return links;
}

// Hooks and source-dependent installs cannot be represented by the frozen
// manifest contract. They continue through the ordinary installer.
async function inputs(source, env, command, signal, receipt, pnpmExec) {
  if (Object.keys(env).some(key => /^(?:pnpm|npm)_config_(?:global[-_]?)?pnpmfile$/i.test(key))) return;
  const producer = producerEnvironment(source, env);
  let hasHook = false, copies = Object.keys(env).some(key => injected.test(key));
  const verification = /verify[-_]?deps[-_]?before[-_]?run/i;
  // pnpm exec disables its child's later checks. Only the recognized launcher
  // may supply this value; re-enable validation before that child runs Turbo.
  let strict = false, override = Object.keys(env).some(key => verification.test(key) &&
    !(pnpmExec && /^p?npm_config_verify_deps_before_run$/.test(key) && env[key] === 'false'));
  const inspectConfig = (data, workspace = false) => {
    if (workspace) strict = /^verifyDepsBeforeRun: error$/m.test(data) &&
      !verification.test(data.toString().replace(/^verifyDepsBeforeRun: error$/m, ''));
    else if (verification.test(data)) override = true;
    if (externalHook.test(data)) hasHook = true;
    if (injected.test(data)) copies = true;
    producer.declare(data);
  };
  const list = (await command('git', ['ls-files', '-z', '--', ...config])).split('\0').filter(Boolean).sort();
  if (!['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'].every(name => list.includes(name))) return;
  const files = [], roots = [], executables = new Map();
  const identities = [];
  const remember = async file => {
    const stat = await inspect(file);
    identities.push([file, stat && stamp(stat)]);
    return stat;
  };
  // A pnpm invocation or the full tree verification can take several
  // minutes. Do not build or publish a graph under a stale input snapshot.
  const assertCurrent = async () => {
    await settle(identities, signal, async ([file, before]) => {
      const current = await inspect(file);
      if ((current && stamp(current)) !== before) throw Error('Locked dependency inputs changed during preparation');
    });
  };
  let manager, workspace;
  const lists = new Map();
  const projects = [];
  for (const name of list) {
    signal.throwIfAborted();
    const file = path.join(source, name);
    if (!inside(source, file) || path.normalize(name) !== name || name.includes('node_modules/') ||
        await fs.realpath(file) !== file || /^\.?pnpmfile\./.test(path.basename(name))) return;
    if (!(await remember(file))?.isFile()) return;
    const data = await fs.readFile(file);
    if (['.npmrc', '.pnpmrc', 'pnpm-workspace.yaml', 'package.json'].includes(path.basename(name)) ||
        path.basename(name).startsWith('.pnpm-config.')) inspectConfig(data, name === 'pnpm-workspace.yaml');
    if (path.basename(name) === 'binding.gyp') return;
    if (path.basename(name) === 'package.json') {
      const pkg = JSON.parse(data);
      if (name === 'package.json') { manager = pkg.packageManager; workspace = pkg; }
      if (Object.values(pkg.dependenciesMeta ?? {}).some(meta => meta?.injected)) copies = true;
      if (['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare', 'pnpm:devPreinstall']
        .some(item => pkg.scripts?.[item])) return;
      const root = path.dirname(name);
      projects.push([root, pkg]);
      roots.push(root);
      // Only the top-level pack list in an unambiguous JSON representation.
      // Keep even formatting, duplicate keys and nested "files" significant.
      if (root !== '.' && typeof pkg.name === 'string' && /^(?:@[\w-]+\/)?[\w-][\w.-]*$/.test(pkg.name) &&
          Array.isArray(pkg.files) && pkg.files.every(file => typeof file === 'string' && /^[\w./-]+$/.test(file))) {
        const suffix = data.at(-1) === 10 ? '\n' : '';
        if (data.equals(Buffer.from(JSON.stringify(pkg, null, 2) + suffix)))
          lists.set(name, { root, name: pkg.name, pkg, suffix, digest: fingerprint(JSON.stringify({ ...pkg, files: [] }, null, 2) + suffix) });
      }
      const bins = typeof pkg.bin === 'string' && pkg.name ? { [path.basename(pkg.name)]: pkg.bin } : pkg.bin;
      for (const [bin, rel] of Object.entries(bins ?? {})) {
        if (!bin || path.basename(bin) !== bin || typeof rel !== 'string' || path.isAbsolute(rel)) continue;
        const file = path.resolve(source, root, rel);
        if (!inside(path.join(source, root, 'dist'), file)) continue;
        const targets = executables.get(bin) ?? new Set();
        targets.add(file);
        executables.set(bin, targets);
      }
    }
    if (name === 'pnpm-workspace.yaml' && (!/^nodeLinker:\s*hoisted\s*$/m.test(data) ||
        /^(?:pnpmfile|globalPnpmfile|injectWorkspacePackages|virtualStoreDir|modulesDir|configDependencies):/m.test(data))) return;
    if (name === 'pnpm-lock.yaml' && /(?:^|[\s'"])(?:file:|portal:|git\+|directory: )/m.test(data)) return;
    files.push([name, fingerprint(data)]);
  }
  if (hasHook || !/^pnpm@\d+\.\d+\.\d+$/.test(manager)) return;
  const versions = [process.platform, process.arch, process.version, process.versions.modules, manager];
  const tools = [];
  for (const dir of env.PATH.split(path.delimiter)) {
    if (!path.isAbsolute(dir)) return;
    const candidate = path.join(dir, 'pnpm');
    await remember(candidate);
    const pnpm = await fs.realpath(candidate).catch(missing);
    if (!pnpm) continue;
    for (const executable of [process.execPath, pnpm]) {
      const stat = await remember(executable);
      if (!stat?.isFile() || !(stat.mode & 0o111n)) return;
      tools.push([executable, await bytes(executable, stamp(stat), signal)]);
    }
    break;
  }
  if (!tools.length) return;
  const home = env.HOME;
  if (!home) return;
  const dirs = [path.join(home, 'Library/Preferences/pnpm'), path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'pnpm')];
  const settings = [path.join(home, '.npmrc'), path.join(home, '.pnpmrc'),
    ...dirs.flatMap(dir => ['config.yaml', 'rc', 'auth.ini'].map(name => path.join(dir, name))),
    ...Object.entries(env).filter(([key]) => /^(pnpm|npm)_config_(userconfig|globalconfig)$/i.test(key)).map(([, file]) => file)];
  for (const file of [...new Set(settings)].sort()) {
    if (!path.isAbsolute(file)) return;
    const stat = await remember(file);
    if (stat && (!stat.isFile() || stat.size > 256n * 1024n)) return;
    files.push([file, stat && await bytes(file, stamp(stat), signal, { inspectConfig })]);
    if (hasHook) return;
  }
  const environment = await producer.materialize();
  const installEnv = Object.fromEntries(environment);
  if ('pnpm@' + (await command('pnpm', ['--version'], installEnv)).trim() !== manager) return;
  // Never persist the environment or registry configuration.
  const keyOf = manifests => fingerprint(JSON.stringify([source, versions, tools, environment, manifests]));
  const key = keyOf(files);
  const toolchain = fingerprint(JSON.stringify([versions, tools.map(([, digest]) => digest)]));
  const input = { key, roots: roots.sort(), executables, installEnv, assertCurrent, toolchain };
  if (!copies && lists.size) {
    if (strict && !override && receipt?.key && receipt.key !== key && (!receipt.extension || receipt.extension === key)) {
      input.added = addedExportLinks(source, projects, lists, files, keyOf, receipt.key);
      if (!input.added && !receipt.extension && workspace.private === true)
        input.release = releaseLinks(source, projects, lists, files, keyOf, receipt.key);
    }
    const links = new Map();
    const projected = files.map(entry => {
      const item = lists.get(entry[0]);
      if (!item || ![workspace.dependencies, workspace.devDependencies].some(deps => deps?.[item.name] === 'workspace:*'))
        return entry;
      const link = path.join('node_modules', item.name);
      if (links.has(link)) copies = true;
      links.set(link, path.join(source, item.root));
      return [entry[0], item.digest];
    });
    if (!copies && links.size) return { ...input, links,
      linkedKey: fingerprint(JSON.stringify(['workspace-links-v1', source, versions, tools, environment, projected])) };
  }
  return input;
}

// A slot owns its read buffer until the descriptor has closed. Retire
// outstanding reads before moving a failed workspace or starting an install.
const readers = 16;
// Keep directory discovery bounded. A larger read window groups files from
// different depths of a package without keeping their BigIntStats alive.
const visitWindow = 16 * 1024;
const readWindow = 128 * 1024;
async function settle(batch, signal, fn, rows) {
  let next = 0;
  const results = await Promise.allSettled(Array.from({ length: Math.min(readers, batch.length) }, async (_, slot) => {
    try {
      while (next < batch.length) {
        signal.throwIfAborted();
        const index = next++;
        const value = await fn(batch[index], slot);
        if (rows) rows[index] = value;
      }
    } catch (error) {
      next = batch.length;
      throw error;
    }
  }));
  signal.throwIfAborted();
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

// Hoisted pnpm creates workspace .bin links before Turbo produces dist.
// Only a declared executable may still be absent. Never follow a missing
// leaf through a symlink or allow a noncanonical detour out of the checkout.
async function missingWorkspaceBinary(source, file, target, dest, executables) {
  const binDir = path.dirname(file);
  if (path.basename(binDir) !== '.bin' || path.basename(path.dirname(binDir)) !== 'node_modules' ||
      target !== path.relative(binDir, dest) || !executables.get(path.basename(file))?.has(dest)) return false;
  let dir = source;
  for (const part of path.relative(source, dest).split(path.sep)) {
    dir = path.join(dir, part);
    const stat = await inspect(dir);
    if (!stat) return true;
    if (!stat.isDirectory()) return false;
  }
  return false;
}

const reportIntervalMs = 30_000;
// Keep progress separate from the receipt. Batch reports are throttled
// here, while scheduled reports already have their own interval.
// A failed observer must not turn a verified cache hit into another install.
export function preparationTimer(progress, stage, counts = () => '', throttleMs = reportIntervalMs) {
  const start = performance.now();
  let next = start + throttleMs;
  return (done = true) => {
    const now = performance.now();
    if (!done && now < next) return;
    next = now + throttleMs;
    const line = 'Local preparation ' + stage + (done ? ' done' : ' running') +
      ' elapsedMs=' + Math.round(now - start) + counts();
    try { progress(line); } catch { /* Diagnostic output is optional. */ }
  };
}

// The receipt is for the graph *before* Turbo runs. Never bless post-build
// changes. Check every file, mode, link and name before executing a hit.
async function seal(source, roots, signal, executables, progress, requiredLinks, refresh) {
  const graph = hash(), metadata = [], links = new Map();
  const original = refresh?.digest && hash(), state = path.join('node_modules', stateFile);
  let files = 0, totalBytes = 0n;
  const scanned = preparationTimer(progress, 'seal bytes', () =>
    ' entries=' + metadata.length + ' files=' + files + ' bytes=' + totalBytes);
  const pending = roots.map(dir => path.join(dir, 'node_modules'));
  const device = (await inspect(source)).dev;
  const buffers = [];
  const visit = async name => {
    const file = path.join(source, name), stat = await inspect(file);
    if (!stat || !privateOwner(stat) || stat.dev !== device) throw Error('Foreign dependency entry');
    const mode = Number(stat.mode), before = stamp(stat);
    metadata.push([file, before]);
    if (refresh && name === state && (!stat.isFile() || stat.nlink !== 1n))
      throw Error('Invalid workspace state during release refresh');
    if (stat.isSymbolicLink()) {
      const target = await fs.readlink(file);
      const dest = path.resolve(path.dirname(file), target);
      if (!inside(source, dest)) throw Error('External dependency link');
      const physical = await fs.realpath(file).catch(missing);
      if (physical) {
        if (!inside(source, physical)) throw Error('External dependency link');
        if (requiredLinks?.get(name) === physical) requiredLinks.delete(name);
      } else if (!await missingWorkspaceBinary(source, file, target, dest, executables)) {
        throw Error('Undeclared missing dependency link');
      }
      return { row: [name, mode, target] };
    } else if (stat.isDirectory()) {
      return { row: [name, mode], children: (await fs.readdir(file)).sort().map(child => path.join(name, child)) };
    } else if (stat.isFile()) {
      if (stat.nlink > 1n) {
        // esbuild can link its executable into another package in this
        // graph. A link shared with a store or another checkout is unsafe.
        const count = links.get(stat.ino) ?? { names: [], remaining: Number(stat.nlink) };
        count.remaining--;
        links.set(stat.ino, count);
        count.names.push(name);
      }
      return { row: [name, mode, null], file, before, ino: stat.ino, size: stat.size,
        written: process.platform === 'darwin' ? stat.mtimeNs : 0n };
    } else throw Error('Unsupported dependency entry');
  };
  const read = async ({ row, file, before, size }, slot) => {
    // A refresh is two snapshots in this same locked invocation. The first
    // read every byte. Reopen changed files and always read pnpm's new state.
    const verified = original && refresh.files.get(row[0]);
    if (row[0] !== state && verified?.before === before) {
      row[2] = verified.digest;
      return;
    }
    buffers[slot] ??= Buffer.allocUnsafe(chunkSize + 1);
    row[2] = await bytes(file, before, signal, { buffer: buffers[slot] });
    if (refresh && !original) refresh.files.set(row[0], { before, digest: row[2] });
    if (original && row[0] === state && verified.digest === row[2])
      throw Error('Stale workspace state after release refresh');
    totalBytes += size;
    if (++files % 1024 === 0) scanned(false);
  };
  for (let i = 0; i < pending.length;) {
    const rows = [], work = [];
    while (i < pending.length && rows.length < readWindow) {
      signal.throwIfAborted();
      const batch = pending.slice(i, i + Math.min(visitWindow, readWindow - rows.length));
      i += batch.length;
      const entries = new Array(batch.length);
      await settle(batch, signal, visit, entries);
      for (const entry of entries) {
        rows.push(entry.row);
        if (entry.file) work.push(entry);
        if (entry.children) for (const child of entry.children) pending.push(child);
      }
      if (i < pending.length) scanned(false);
    }
    // Only the final window knows all names. Refuse an impossible hit now,
    // before reading the old payload and then sealing its replacement.
    if (i === pending.length) {
      if (requiredLinks?.size) throw Error('Expected a direct workspace dependency link');
      for (const group of links.values()) if (group.remaining) throw Error('External dependency hard link');
    }
    // APFS clones get new inodes in import order but share blocks allocated
    // when the store files were written. Group by that time on Darwin, using
    // inode order for ties. Neither hint is evidence: read and recheck every
    // name, then hash the original v1 row order.
    work.sort((a, b) => Number(a.written - b.written || a.ino - b.ino));
    await settle(work, signal, read);
    for (const row of rows) {
      const encoded = JSON.stringify(row);
      graph.update(encoded).update('\0');
      // The only permitted content change is pnpm's validation record.
      // Reconstruct v1 with its old hash to prove every other row still agrees.
      if (original) original.update(row[0] === state
        ? JSON.stringify([row[0], row[1], refresh.files.get(state).digest]) : encoded).update('\0');
    }
    if (i < pending.length) scanned(false);
  }
  const aliases = JSON.stringify([...links.values()].map(link => link.names.sort()).sort((a, b) => a[0] < b[0] ? -1 : 1));
  graph.update(aliases);
  if (refresh && !refresh.files.has(state)) throw Error('Missing workspace state during release refresh');
  if (original && original.update(aliases).digest('hex') !== refresh.digest)
    throw Error('Locked dependencies changed during release refresh');
  scanned();
  let checked = 0;
  const rechecked = preparationTimer(progress, 'seal metadata', () =>
    ' entries=' + checked + ' total=' + metadata.length);
  await settle(metadata, signal, async ([file, before]) => {
    if (stamp(await inspect(file)) !== before) throw Error('Dependency changed during inspection');
    if (++checked % 1024 === 0 && checked < metadata.length) rechecked(false);
  });
  rechecked();
  return graph.digest('hex');
}

async function acquire(base, stage) {
  const slot = path.join(base, slotName), previous = path.join(stage, 'previous-dependencies');
  const owner = slot + '.json';
  const old = await inspect(slot);
  let receipt;
  if (old) {
    const record = await readPrivateRecord(owner);
    if (!old.isDirectory() || (old.mode & 0o077n) || !privateOwner(old) || record?.protocol !== 1 ||
        record.device !== String(old.dev) || record.inode !== String(old.ino) || old.dev !== (await inspect(stage)).dev)
      throw Error('Unrecognized local dependency workspace');
    // Replaced, incomplete or cancelled jobs are collected only by the
    // existing workspace collector under this producer's job lock.
    await fs.rename(slot, previous);
    receipt = record.receipt;
  }
  const next = path.join(stage, 'next-dependencies');
  await fs.mkdir(next, { mode: 0o700 });
  const info = await inspect(next);
  const identity = { protocol: 1, device: String(info.dev), inode: String(info.ino) };
  await writePrivateRecord(owner, identity);
  await fs.rename(next, slot);
  return { slot, previous, receipt, publish: receipt => writePrivateRecord(owner, { ...identity, receipt }) };
}

// Keep the true installation key. After an addition only that same
// extension can reuse it again; removing or replacing it must reinstall.
const matching = (receipt, input) => Boolean(input.added || input.release) || (!receipt?.extension &&
  (receipt?.key === input.key || Boolean(input.linkedKey && receipt?.linkedKey === input.linkedKey)));

async function attach(source, previous, receipt, input, signal, progress, refresh) {
  if (!matching(receipt, input) || !Array.isArray(receipt.indices) || !receipt.indices.includes(0)) return false;
  const moved = [];
  const attached = preparationTimer(progress, 'attach', () => ' roots=' + moved.length);
  try {
    for (const index of receipt.indices) {
      signal.throwIfAborted();
      if (!Number.isSafeInteger(index) || index < 0 || index >= input.roots.length) throw Error('Invalid dependency index');
      const dir = path.join(previous, String(index)), target = path.join(source, input.roots[index], 'node_modules');
      if (!(await inspect(dir))?.isDirectory() || await inspect(target)) throw Error('Unusable dependency directory');
      await fs.rename(dir, target);
      moved.push([dir, target]);
    }
    attached();
    // A workspace declaration alone cannot prove that pnpm linked it.
    // Require the actual links before accepting a pack list or export change.
    const links = receipt.key !== input.key ? new Map(input.release ?? input.added ?? input.links) : undefined;
    if (receipt.digest !== await seal(source, receipt.indices.map(i => input.roots[i]), signal, input.executables, progress, links, refresh))
      throw Error('Dependency snapshot changed');
    return true;
  } catch {
    for (const [dir, target] of moved) await fs.rename(target, dir);
    signal.throwIfAborted();
    return false;
  }
}

async function capture(source, input, signal, progress, refresh) {
  const indices = [];
  for (const [i, root] of input.roots.entries()) {
    const dir = path.join(source, root, 'node_modules');
    const stat = await inspect(dir);
    if (!stat) continue;
    if (!stat.isDirectory()) return;
    for (const name of generated) if (await inspect(path.join(dir, name))) return;
    indices.push(i);
  }
  if (!indices.includes(0)) return;
  const digest = await seal(source, indices.map(i => input.roots[i]), signal, input.executables, progress,
    refresh && new Map(input.release), refresh);
  return { key: input.key, indices, digest };
}

async function detach(source, input, receipt, cache, stage, pristine) {
  for (const index of receipt.indices) {
    const root = path.join(source, input.roots[index]), dir = path.join(root, 'node_modules');
    if (await fs.realpath(dir) !== dir || !(await inspect(dir))?.isDirectory())
      throw Error('Installed dependency root changed');
    for (const name of generated) {
      const entry = path.join(dir, name);
      if (await inspect(entry)) await fs.rename(entry, path.join(stage, 'generated-' + index + '-' + name));
    }
    if (!index && pristine) {
      const destination = path.join(dir, stateFile);
      await fs.rename(pristine, destination);
    }
    await fs.rename(dir, path.join(cache.slot, String(index)));
  }
  await cache.publish(receipt);
}

// Diagnostics are advisory. Retain the public revision and a single aggregate
// of versions and executable bytes. Never hash settings or credentials in
// isolation, even when they occur inside a tracked file. Inspect only the names
// changed in Git on a miss. Failure to inspect history cannot affect admission.
const revisionId = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
async function reportInputChanges(receipt, current, history, progress) {
  const prior = receipt.diagnostic;
  if (!current || prior?.protocol !== 1 || !revisionId(prior.revision) ||
      typeof prior.toolchain !== 'string' || !/^[a-f0-9]{64}$/.test(prior.toolchain)) return;
  const groups = new Set();
  if (prior.toolchain !== current.toolchain) groups.add('toolchain');
  if (prior.revision !== current.revision) {
    try {
      const names = await history.diff(['--no-lazy-fetch', '--no-replace-objects', '--no-optional-locks',
        'diff-tree', '-r', '-z', '--no-commit-id', '--no-renames', '--no-ext-diff', '--no-textconv',
        '--name-only', prior.revision, current.revision, '--', ...config]);
      if (names && !names.endsWith('\0')) throw Error('Incomplete input comparison');
      for (const name of names.split('\0').filter(Boolean)) {
        const leaf = path.basename(name);
        if (name.split('/').includes('patches') || /\.(?:patch|tgz)$/.test(leaf)) groups.add('patches or archives');
        else if (leaf === 'package.json') groups.add('manifests');
        else if (['pnpm-lock.yaml', 'yarn.lock', 'package-lock.json', 'npm-shrinkwrap.json'].includes(leaf))
          groups.add('lockfiles');
        else groups.add('project configuration');
      }
    } catch { groups.add('history unavailable'); }
  }
  if (!groups.size) groups.add('environment, settings or local inputs');
  try { progress('Dependency input comparison groups=' + groups.size + ' (' + [...groups].sort().join(' / ') + ')'); }
  catch { /* The comparison is never required for installation. */ }
}

export async function withLocalDependencies({ base, stage, env, command, signal, progress, allowReuse = true, pnpmExec, history }, build) {
  const checkout = path.join(stage, 'source');
  const install = async (source, installEnv = env) => {
    progress('Installing locked dependencies');
    const installed = await runBuildPhase(base, 'install', signal, async execution => {
      const report = preparationTimer(progress, 'install', undefined, 0);
      const timer = setInterval(() => report(false), reportIntervalMs);
      const stop = () => clearInterval(timer);
      execution.addEventListener('abort', stop, { once: true });
      try {
        await command(source, 'pnpm', ['install', '--frozen-lockfile'], execution, installEnv);
        return report;
      } finally {
        execution.removeEventListener('abort', stop);
        stop();
      }
    });
    // A late cancellation or failed volume check also rejects the install.
    signal.throwIfAborted();
    installed();
  };
  if (!await inspect(path.join(checkout, 'pnpm-lock.yaml'))) {
    await install(checkout);
    return build(checkout);
  }
  const inspected = preparationTimer(progress, 'dependency inputs');
  const cache = await acquire(base, stage);
  const source = path.join(cache.slot, 'source');
  env.OMNITRON_HOME = path.join(cache.slot, 'home');
  await fs.rename(checkout, source);
  try {
    const inspectedInputs = await inputs(source, env, (exe, args, childEnv) => command(source, exe, args, signal, childEnv), signal,
      cache.receipt, pnpmExec);
    const input = allowReuse ? inspectedInputs : undefined;
    const diagnostic = input && revisionId(history?.revision)
      ? { protocol: 1, revision: history.revision, toolchain: input.toolchain } : undefined;
    inspected();
    let receipt;
    const refresh = input?.release && { files: new Map() };
    const attached = input && await runBuildPhase(base, 'install', signal, execution =>
      attach(source, cache.previous, cache.receipt, input, execution, progress, refresh));
    if (!attached) refresh?.files.clear();
    if (attached && refresh) {
      await input.assertCurrent();
      progress('Refreshing workspace versions on verified locked dependencies');
      await install(source, input.installEnv);
      receipt = await runBuildPhase(base, 'build', signal, execution =>
        capture(source, input, execution, progress, { ...refresh, digest: cache.receipt.digest }));
      refresh.files.clear();
      if (!receipt) throw Error('Unconfirmed dependency layout after release refresh');
    } else if (attached) {
      receipt = input.added ? { ...cache.receipt, extension: input.key } : cache.receipt;
      progress('Reusing verified locked dependencies from an earlier local build');
    } else {
      if (input && cache.receipt) {
        const matched = matching(cache.receipt, input);
        progress(matched ? 'Installed dependency tree could not be verified' : 'Locked dependency inputs changed');
        if (!matched) await reportInputChanges(cache.receipt, diagnostic, history, progress);
      }
      await install(source, inspectedInputs?.installEnv);
      if (input) {
        try { receipt = await runBuildPhase(base, 'build', signal, execution => capture(source, input, execution, progress)); }
        catch (error) {
          signal.throwIfAborted();
          const details = ['External dependency link', 'External dependency hard link', 'Foreign dependency entry',
            'Undeclared missing dependency link', 'Dependency changed during inspection', 'Unsupported dependency entry'];
          progress('Dependency verification declined: ' + (details.includes(error.message) ? error.message : 'unconfirmed file'));
        }
      }
      if (!receipt) progress('This dependency layout requires a fresh install on the next revision' +
        (!allowReuse ? ' (ambiguous launcher path)' : input ? ' (unconfirmed tree)' : ' (unconfirmed install inputs)'));
      else progress('Verified the frozen dependency tree for reuse');
    }
    await inspectedInputs?.assertCurrent();
    const original = path.join(source, 'node_modules', stateFile);
    const pristine = receipt && (await inspect(original))?.isFile() ? path.join(stage, 'workspace-state') : null;
    if (pristine) await fs.copyFile(original, pristine, fs.constants.COPYFILE_EXCL);
    signal.throwIfAborted();
    const buildEnv = receipt?.extension || (attached && refresh)
      ? { ...input.installEnv, pnpm_config_verify_deps_before_run: 'error' } : inspectedInputs?.installEnv ?? env;
    const result = await build(source, buildEnv);
    signal.throwIfAborted();
    if (receipt) await detach(source, input, { ...receipt, linkedKey: input.linkedKey, diagnostic }, cache, stage, pristine);
    return result;
  } finally {
    await fs.rename(source, checkout);
    // Retire the private scratch with this stage, never keep it in the sealed slot.
    const scratch = path.join(cache.slot, 'tmp');
    if (await inspect(scratch)) await fs.rename(scratch, path.join(stage, 'producer-tmp'));
  }
}
