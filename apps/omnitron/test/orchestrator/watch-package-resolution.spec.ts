import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build, context } from 'esbuild';
import { afterAll, expect, it, vi } from 'vitest';
import { externalizeNonRelativePlugin } from '../../src/orchestrator/runtime-package-resolution.js';

const root = mkdtempSync(path.join(tmpdir(), 'watch-import-'));
const app = path.join(root, 'app');
const output = path.join(app, '.omnitron-build');
mkdirSync(output, { recursive: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));

function compile(contents: string, watch = true) {
  return build({
    stdin: { contents, loader: 'ts', resolveDir: app },
    outfile: path.join(output, 'worker.js'), bundle: true, write: false,
    format: 'esm', platform: 'node', logLevel: 'silent',
    plugins: [externalizeNonRelativePlugin({ watch })],
  });
}

it('rejects missing static imports only when preparing a live replacement', async () => {
  const missing = "import '@sample/not-installed';";
  await expect(compile(missing)).rejects.toThrow('@sample/not-installed');
  await expect(compile(missing, false)).resolves.toBeDefined();
  await expect(compile("import 'node:missing-builtin';")).rejects.toThrow('node:missing-builtin');
});

it('preserves Node builtins and ESM imports without evaluating code or requiring optional dependencies', async () => {
  writeFileSync(path.join(app, 'package.json'), JSON.stringify({ imports: { '#alias': { import: './alias.mjs' } } }));
  writeFileSync(path.join(app, 'alias.mjs'), "throw Error('do not execute');");
  const runtime = path.join(output, 'node_modules/@sample/runtime-only');
  mkdirSync(runtime, { recursive: true });
  writeFileSync(path.join(runtime, 'package.json'), JSON.stringify({ exports: { import: './worker.mjs' } }));
  writeFileSync(path.join(runtime, 'worker.mjs'), "throw Error('do not execute');");
  const js = (await compile(`
    import 'node:http';
    import 'fs/promises';
    import '#alias';
    import '@sample/runtime-only';
    import type { Missing } from '@sample/types';
    export const optional = () => import('@sample/lazy').catch(() => undefined);
    try { require('@sample/legacy'); } catch {}
  `)).outputFiles[0]!.text;
  for (const specifier of ['node:http', 'fs/promises', '../alias.mjs', '@sample/runtime-only', '@sample/lazy', '@sample/legacy'])
    expect(js).toContain(specifier);
  expect(js).not.toContain('@sample/types');
});

it('rebuilds when an absent package is installed without changing the importer', async () => {
  const source = path.join(app, 'worker.ts');
  writeFileSync(source, "import '@sample/late';");
  const attempts: number[] = [];
  const watcher = await context({
    entryPoints: [source], outfile: path.join(output, 'worker.js'),
    bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent',
    plugins: [externalizeNonRelativePlugin({ watch: true }), {
      name: 'observe', setup(builder) {
        builder.onEnd(result => { attempts.push(result.errors.length); });
      },
    }],
  });
  try {
    await watcher.watch();
    await vi.waitFor(() => expect(attempts[0]).toBe(1));
    const installed = path.join(app, 'node_modules/@sample/late');
    mkdirSync(installed, { recursive: true });
    writeFileSync(path.join(installed, 'index.mjs'), 'export const ready = true;');
    writeFileSync(path.join(installed, 'package.json'), JSON.stringify({ exports: { import: './index.mjs' } }));
    await vi.waitFor(() => expect(attempts.at(-1)).toBe(0), { timeout: 5000 });
  } finally {
    await watcher.dispose();
  }
}, 10000);
