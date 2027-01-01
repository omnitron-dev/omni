import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Application } from '@omnitron-dev/titan';
import { build } from 'esbuild';
import { afterEach, expect, it, vi } from 'vitest';
import type { IAppDefinition, IProcessEntry } from '../../src/config/types.js';
import * as loader from '../../src/orchestrator/bootstrap-loader.js';
import BootstrapProcess from '../../src/orchestrator/bootstrap-process.js';
import * as runtime from '../../src/runtime/context.js';

afterEach(() => { vi.restoreAllMocks(); });

it.each(['app', 'process'])('passes the worker bundle constructor to the %s hook', async scope => {
  const root = mkdtempSync(join(tmpdir(), 'omni-hook-'));
  const worker = new BootstrapProcess();
  const create = vi.spyOn(Application, 'create');
  try {
    writeFileSync(join(root, 'package.json'), '{"type":"module"}');
    writeFileSync(join(root, 'module.ts'), `
      const ports = new WeakMap();
      export class JobsModule {
        name = 'jobs';
        static bindPort(app, other) { ports.set(app, other); }
        static read(app) { return ports.get(app); }
      }
    `);
    // Independent entry bundles include separate copies of the same module.
    const out = join(root, '.omnitron-build');
    const bootstrapPath = join(out, 'bootstrap.js'), bundledModulePath = join(out, 'jobs.js');
    const hooks = 'hooks: { async afterCreate(app, RootModule) { RootModule.bindPort(app, JobsModule); } }';
    for (const [outfile, contents] of [
      [bootstrapPath, `
        import { JobsModule } from './module.ts';
        export default {
          name: 'fixture', version: '1.0.0', ${scope === 'app' ? hooks + ',' : ''}
          processes: [{ name: 'jobs', module: './module.ts', ${scope === 'process' ? hooks : ''} }]
        };
      `],
      [bundledModulePath, `export { JobsModule ${scope === 'app' ? 'as default' : ''} } from './module.ts';`],
    ] as const) {
      await build({ stdin: { contents, resolveDir: root }, bundle: true, format: 'esm', outfile });
    }
    await worker.init({ bootstrapPath, bundledModulePath, processName: 'jobs' });
    const exports = await import(pathToFileURL(bundledModulePath).href);
    const actual = exports.default ?? exports.JobsModule;
    expect(create).toHaveBeenCalledWith(actual, expect.anything());
    const app = await create.mock.results[0]!.value;
    const other = actual.read(app);
    expect(other.name).toBe(actual.name);
    expect(other).not.toBe(actual);
    expect(other.read(app)).toBeUndefined();
  } finally {
    await worker.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  { label: 'namespace', moduleFile: { processHandlers: false, disableCoreModules: true } },
  { label: 'factory', moduleFile: { default: () => ({ name: 'jobs' }) } },
])('keeps a one-argument hook and withholds the %s fallback', async ({ moduleFile }) => {
  const seen = vi.fn(async (app: Application) => { expect(app).toBeInstanceOf(Application); });
  const hooks: IAppDefinition['hooks'] = { afterCreate: seen };
  const entry: IProcessEntry = { name: 'jobs', module: './jobs.js', hooks };
  vi.spyOn(loader, 'loadBootstrapConfig').mockResolvedValueOnce({ name: 'fixture', version: '1.0.0', processes: [entry] });
  vi.spyOn(runtime, 'importRuntimeModule').mockImplementationOnce(async runtimeContext => ({ moduleFile, runtimeContext }));
  const worker = new BootstrapProcess();
  try {
    await worker.init({ bootstrapPath: join(import.meta.dirname, 'bootstrap.js') });
    expect(seen).toHaveBeenCalledExactlyOnceWith(expect.any(Application));
  } finally { await worker.shutdown(); }
});
