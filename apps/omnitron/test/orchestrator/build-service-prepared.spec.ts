import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BuildService } from '../../src/orchestrator/build-service.js';
import type { IAppDefinition } from '../../src/config/types.js';

const builders: Array<{ service: BuildService; root: string }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const { service, root } of builders.splice(0)) {
    await service.dispose();
    fs.rmSync(root, { force: true, recursive: true });
  }
});

async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-prepared-'));
  const bootstrap = path.join(root, 'bootstrap.ts');
  const write = (file: string, text: string) => fs.writeFileSync(path.join(root, file), text);
  const definition: IAppDefinition = { name: 'sample', version: '1', processes: [{ name: 'worker', module: './worker.js' }] };
  write('package.json', '{"type":"module"}');
  write('bootstrap.ts', 'export default ' + JSON.stringify(definition));
  write('worker.ts', 'export default "original";');
  const service = new BuildService(true);
  builders.push({ service, root });
  const initial = await service.buildApp('sample', bootstrap, definition);
  const changed = vi.fn();
  await service.watchApp('sample', bootstrap, definition, changed);
  const prepare = (next = definition) => service.prepareWatchBuild('sample', bootstrap, next, true);
  const dir = path.dirname(initial.bootstrapPath);
  const outputs = () => Object.fromEntries(fs.readdirSync(dir).map(file => [file, fs.readFileSync(path.join(dir, file), 'utf8')]));
  const previous = outputs();
  return { service, prepare, definition, initial, changed, root, bootstrap, previous, outputs, write };
}

describe('transactional source watch', () => {
  it('keeps all executables and maps on error, retries when the broken entry returns to identical bytes', async () => {
    const f = await fixture();
    f.write('bootstrap.ts', 'export default "changed";');
    f.write('worker.ts', 'export default ;');
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalledOnce(), { timeout: 5000 });
    await expect(f.prepare()).rejects.toThrow(/Source rebuild failed/);
    expect(f.outputs()).toEqual(f.previous);
    f.write('worker.ts', 'export default "original";');
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalledTimes(2), { timeout: 5000 });
    const candidate = await f.prepare();
    expect(fs.readFileSync(f.initial.bootstrapPath, 'utf8')).toEqual(f.previous['bootstrap.js']);
    candidate.commit();
    expect(f.outputs()['bootstrap.js']).toContain('changed');
    expect(f.outputs()['worker.js']).toBe(f.previous['worker.js']);
    expect(Object.keys(f.outputs())).toEqual(Object.keys(f.previous));
  }, 12000);

  it('tracks the creation of an absent directory, entry and transitive import without editing bootstrap again', async () => {
    const f = await fixture();
    const next = { ...f.definition, processes: [{ name: 'second', module: './new/entry.js' }] };
    f.write('bootstrap.ts', 'export default ' + JSON.stringify(next));
    await expect(f.prepare(next)).rejects.toThrow(/Source rebuild failed/);
    expect(f.outputs()).toEqual(f.previous);
    fs.mkdirSync(path.join(f.root, 'new'));
    f.write('new/entry.ts', 'export { value } from "./nested/value.js";');
    fs.mkdirSync(path.join(f.root, 'new/nested'));
    f.write('new/nested/value.ts', 'export const value = "fixed";');
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalledOnce(), { timeout: 5000 });
    const candidate = await f.prepare(next);
    candidate.commit();
    expect(f.outputs()['second.js']).toContain('fixed');
    f.write('new/nested/value.ts', 'export const value = "new edit";');
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalledTimes(2), { timeout: 5000 });
    expect(f.outputs()['second.js']).toContain('fixed');
    (await f.prepare(next)).commit();
    expect(f.outputs()['second.js']).toContain('new edit');
  }, 12000);

  it('rolls back every output on a publication error and releases abandoned work', async () => {
    const f = await fixture();
    f.write('worker.ts', 'export default "next";');
    const candidate = await f.prepare();
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === f.initial.modulePaths.get('worker') && String(from).includes('.next.')) throw Error('publish failed');
      rename(from, to);
    });
    expect(candidate.commit).toThrow('publish failed');
    expect(f.outputs()).toEqual(f.previous);
    const other = await f.prepare();
    other.discard();
    expect(other.commit).toThrow('no longer current');
    expect(f.outputs()).toEqual(f.previous);
    const cancelled = await f.prepare();
    await f.service.unwatchApp('sample');
    expect(cancelled.commit).toThrow('no longer current');
    expect(f.outputs()).toEqual(f.previous);
  });

  it('recovers a missing import in bootstrap when its new directory appears', async () => {
    const f = await fixture();
    const before = f.service.watchRevision('sample');
    f.write('bootstrap.ts', 'export { definition as default } from "./added/settings.js";');
    await vi.waitFor(() => expect(f.service.watchRevision('sample')).not.toBe(before), { timeout: 3000 });
    expect(f.changed).not.toHaveBeenCalled();
    expect(f.outputs()).toEqual(f.previous);
    fs.mkdirSync(path.join(f.root, 'added'));
    f.write('added/settings.ts', 'export const definition = ' + JSON.stringify(f.definition));
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalledOnce(), { timeout: 3000 });
    (await f.prepare()).commit();
    expect(f.outputs()['bootstrap.js']).toContain('added/settings.ts');
  }, 8000);

  it('rejects a staged graph invalidated by a later watch event', async () => {
    const f = await fixture();
    const candidate = await f.prepare();
    f.write('worker.ts', 'export default "newer";');
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(candidate.commit).toThrow('changed during preparation');
    expect(f.outputs()).toEqual(f.previous);
    (await f.prepare()).commit();
    expect(f.outputs()['worker.js']).toContain('newer');
  }, 10000);

  it('keeps the pending notification when metadata was read across a source edit', async () => {
    const f = await fixture();
    const revision = f.service.watchRevision('sample');
    f.write('worker.ts', 'export default "edited during metadata";');
    await vi.waitFor(() => expect(f.service.watchRevision('sample')).not.toBe(revision), { timeout: 3000 });
    await expect(f.service.prepareWatchBuild('sample', f.bootstrap,
      f.definition, true, revision)).rejects.toThrow('changed during preparation');
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalledOnce(), { timeout: 3000 });
    expect(f.outputs()).toEqual(f.previous);
  }, 8000);
});
