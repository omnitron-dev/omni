import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { checkPairProjects } from '../../src/daemon/system-pair-projects.js';
import { runtimeUpdatePlanDigest } from '../../src/daemon/runtime-update.js';
import { stackDefinitionFingerprint } from '../../src/project/node-stack-stop.js';
import type { SystemPairProject } from '../../src/shared/dto/runtime-update.js';
import { fixture, sha } from './system-pair-fixture.js';

vi.mock('../../src/daemon/managed-runtime.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/daemon/managed-runtime.js')>(),
  readManagedRuntime: async (instance: string) => ({ scope: 'system', cwd: instance }),
}));
vi.mock('../../src/daemon/startup-config.js', async () => {
  const { DEFAULT_ECOSYSTEM } = await import('../../src/config/defaults.js');
  return { loadRegisteredStartupEcosystem: async () => ({ ...DEFAULT_ECOSYSTEM, apps: [] }) };
});

const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
let home: string;
beforeEach(async () => { home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'system-pair-projects-'))); });
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(home, { recursive: true, force: true });
});

async function project(nested = true) {
  const source = fixture(home);
  const stack = source.plan.stacks[1]!, captured = source.configuration.stacks[1]!;
  const artifact = sha('b'), revision = 'c'.repeat(40);
  const directory = path.join(home, revision + '-' + artifact.slice(0, 12));
  const registeredDirectory = nested ? path.join(directory, 'deploy', 'service') : directory;
  const logical = path.join(home, 'current');
  const config = path.join(registeredDirectory, 'omnitron.config.ts');
  const asset = path.join(directory, 'archive.bin');
  await fs.mkdir(registeredDirectory, { recursive: true });
  await fs.symlink(registeredDirectory, logical, 'dir');
  const body = 'throw Error("never evaluate application configuration during project verification")';
  const bytes = Buffer.alloc(600_000, 42);
  await fs.writeFile(config, body);
  await fs.writeFile(asset, bytes);
  const release = { profile: 'example-platform-release/1', revision,
    files: { [path.relative(directory, config)]: hash(body), 'archive.bin': hash(bytes) } as Record<string, string> };
  const delivery = { schema: 2, revision, artifact };
  const binding: SystemPairProject = {
    stack: stack.project + '/' + stack.stack, path: logical, directory, registeredDirectory, artifact,
    manifestSha256: '', deliverySha256: '', definitionSha256: stackDefinitionFingerprint(captured.definition),
    acceptanceSha256: sha('a'),
  };
  const write = async () => {
    for (const [name, object, field] of [['release.json', release, 'manifestSha256'], ['delivery.json', delivery, 'deliverySha256']] as const) {
      const bytes = JSON.stringify(object, null, 2) + '\n';
      binding[field] = hash(bytes);
      await fs.writeFile(path.join(directory, name), bytes);
    }
  };
  await write();
  source.plan.systemPair!.projects = [binding];
  stack.path = captured.path = logical;
  stack.selection = stack.savedSelection = { kind: 'working-tree' };
  stack.apps[0]!.release = null;
  captured.selection = null;
  captured.review.selection = { workingTree: true };
  return { ...source, stack, captured, binding, config, asset, release, delivery, write };
}

it.each([true, false])('revalidates accepted bytes with one native and one project stack, nested=%s', async nested => {
  const { plan, admission, journal, live, change, binding } = await project(nested);
  await checkPairProjects(plan);
  const reviewed = await admission.review(plan);
  const digest = await journal(reviewed);
  await admission.admit(reviewed, digest);
  await admission.validateStop(reviewed, digest);
  for (const direction of ['target', 'previous'] as const) {
    change(direction);
    await journal(reviewed, direction === 'target' ? 'verifying' : 'restoring');
    await checkPairProjects(reviewed);
    await admission.verifyRestart(reviewed, digest, direction, live);
  }
  binding.acceptanceSha256 = sha('f');
  expect(runtimeUpdatePlanDigest(reviewed)).not.toBe(digest);
});

it('does not require a project receipt for a native release', async () => {
  await expect(checkPairProjects(fixture(home).plan)).resolves.toBeUndefined();
});

it('hashes every member of a 401-file delivery including the final partial batch', async () => {
  const { plan, binding, stack, captured, release, write } = await project();
  stack.path = captured.path = binding.path = binding.registeredDirectory;
  const payload = path.join(binding.directory, 'payload');
  await fs.mkdir(payload);
  for (let index = 0; index < 399; index++) {
    const name = 'payload/member-' + index;
    const data = 'content ' + index;
    await fs.writeFile(path.join(binding.directory, name), data);
    release.files[name] = hash(data);
  }
  await write();
  await checkPairProjects(plan);
  await fs.appendFile(path.join(payload, 'member-398'), 'changed');
  await expect(checkPairProjects(plan)).rejects.toThrow('content changed');
});

it.each(['missing', 'duplicate', 'foreign', 'path', 'boundary', 'installed', 'mixed', 'disabled', 'unreported',
  'generation', 'scope', 'saved', 'launch', 'acceptance', 'extra'] as const)('rejects %s project authority', async fault => {
  const { plan, binding, stack } = await project();
  switch (fault) {
    case 'missing': delete plan.systemPair!.projects; break;
    case 'duplicate': plan.systemPair!.projects!.push(binding); break;
    case 'foreign': binding.stack = 'example-0/production'; break;
    case 'path': stack.path = binding.registeredDirectory; break;
    case 'boundary': binding.directory = binding.directory.slice(0, -1); break;
    case 'installed': stack.selection = stack.savedSelection = plan.stacks[0]!.selection; break;
    case 'mixed': stack.apps[0]!.release = plan.stacks[0]!.apps[0]!.release; break;
    case 'disabled': stack.enabled = false; break;
    case 'unreported': stack.selection = { kind: 'unreported' }; break;
    case 'generation': stack.apps[0]!.generation = null; break;
    case 'scope': stack.runtimeScope = plan.stacks[0]!.runtimeScope; break;
    case 'saved': stack.savedSelection = plan.stacks[0]!.savedSelection; break;
    case 'launch': stack.apps[0]!.handleKey = plan.stacks[0]!.apps[0]!.handleKey; break;
    case 'acceptance': binding.acceptanceSha256 = 'bad'; break;
    case 'extra': Object.assign(binding, { skip: true }); break;
    default: throw Error('Unexpected binding fault');
  }
  await expect(checkPairProjects(plan)).rejects.toThrow();
});

it.each(['definition', 'release', 'entry', 'origin', 'review'] as const)('binds %s to the private restart observation', async fault => {
  const { plan, binding, admission, captured, control } = await project();
  switch (fault) {
    case 'definition': binding.definitionSha256 = sha('f'); break;
    case 'release': captured.selection = { id: 'other', manifestSha256: sha('e') }; break;
    case 'entry': captured.entries[0]!.name = 'other'; break;
    case 'origin': captured.launches[0]!.releaseRoot = home; break;
    case 'review': delete captured.review.selection; break;
    default: throw Error('Unexpected declaration fault');
  }
  await expect(admission.review(plan)).rejects.toThrow('Immutable project definition');
  expect(control.runtimeRestartPrepare).not.toHaveBeenCalled();
});

it.each(['release.json', 'delivery.json', 'archive.bin', 'config', 'shadow', 'hardlink', 'symlink', 'registered',
  'content', 'revision', 'directory', 'suffix', 'delivery', 'schema', 'empty', 'unlisted'] as const)(
  'rechecks immutable project files and rejects %s drift', async fault => {
    const { plan, binding, config, asset, release, delivery, write } = await project();
    await checkPairProjects(plan);
    switch (fault) {
      case 'release.json': case 'delivery.json': case 'archive.bin': await fs.appendFile(path.join(binding.directory, fault), ' '); break;
      case 'config': await fs.appendFile(config, ' '); break;
      case 'shadow': await fs.writeFile(path.join(binding.registeredDirectory, 'omnitron.config.js'), ''); break;
      case 'hardlink': await fs.link(asset, path.join(home, 'other')); break;
      case 'symlink': await fs.rename(asset, path.join(home, 'other')); await fs.symlink(path.join(home, 'other'), asset); break;
      case 'registered': {
        const other = path.join(binding.directory, 'other');
        await fs.mkdir(other);
        await fs.copyFile(config, path.join(other, 'omnitron.config.ts'));
        await fs.unlink(binding.path);
        await fs.symlink(other, binding.path);
        break;
      }
      case 'content': release.files['archive.bin'] = sha('d'); await write(); break;
      case 'revision': release.revision = 'f'.repeat(40); await write(); break;
      case 'directory': release.revision = delivery.revision = 'f'.repeat(40); await write(); break;
      case 'suffix': delivery.artifact = binding.artifact = sha('d'); await write(); break;
      case 'delivery': delivery.artifact = sha('f'); await write(); break;
      case 'schema': delivery.schema = 3; await write(); break;
      case 'empty': release.files = {}; await write(); break;
      case 'unlisted': delete release.files[path.relative(binding.directory, config)]; await write(); break;
      default: throw Error('Unexpected delivery fault');
    }
    await expect(checkPairProjects(plan)).rejects.toThrow();
  });

it.each(['.env', '../other', 'sub/../other', '/absolute', 'a\\b', 'bad\0path'])(
  'rejects unsafe entries such as %s before reading any payload', async name => {
    const { plan, release, write } = await project();
    release.files[name] = sha('f');
    await write();
    const open = vi.spyOn(fs, 'open');
    await expect(checkPairProjects(plan)).rejects.toThrow('Invalid immutable release file inventory');
    expect(open.mock.calls.map(([file]) => path.basename(String(file)))).toEqual(['release.json', 'delivery.json']);
  });

it('rechecks an earlier file after hashing the whole delivery', async () => {
  const { plan, asset } = await project();
  const realpath = fs.realpath;
  let observations = 0;
  vi.spyOn(fs, 'realpath').mockImplementation(async file => {
    if (file === asset && ++observations === 2) await fs.appendFile(path.join(path.dirname(asset), 'release.json'), ' ');
    return realpath(file);
  });
  await expect(checkPairProjects(plan)).rejects.toThrow('changed during verification');
});
