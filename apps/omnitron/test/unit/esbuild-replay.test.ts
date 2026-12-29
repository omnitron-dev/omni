import { describe, expect, it } from 'vitest';
import { replayEsbuild, type EsbuildReplayOptions } from '../../src/release/esbuild-replay.js';

const directory = 'apps/server';
const entry = 'src/main.ts';
const main = `${directory}/${entry}` as const;
const schema = 'shared/rules.json';
const own = `${directory}/src/driver.ts` as const;
const config = {
  directory, entry, kind: 'migration', tsconfig: '{"compilerOptions":{"experimentalDecorators":true}}',
  allowedExternals: ['pg', '@example/sdk/migration', 'node:crypto'],
} as const;

function replay(files: Record<string, string | Uint8Array>, overrides: Partial<EsbuildReplayOptions> = {}) {
  return replayEsbuild({
    ...config, read: async name => {
      const value = files[name];
      if (value === undefined) throw Error('Absent input ' + name);
      return Buffer.from(value);
    }, ...overrides,
  });
}

function project() {
  return {
    [main]: [
      "import type { Key } from './types.ts';",
      "import { register } from '@example/sdk/migration';",
      "import { connect } from './driver.ts';",
      "import rules from '../../../shared/rules.json' with { type: 'json' };",
      'const key: Key = rules.version;',
      'export default register({key, connect});',
    ].join('\n'),
    [own]: "import { Pool } from 'pg'; export const connect = () => new Pool(process.env.DATABASE_URL);",
    [schema]: '{"version": 2}',
  };
}

describe('isolated esbuild replay', () => {
  it('rebuilds from tracked TS and JSON only and preserves exact dependency names', async () => {
    const files = project();
    const result = await replay(files);
    expect(result.inputs).toEqual([own, main, schema]);
    expect(result.affectedInputs).toEqual(result.inputs);
    expect(result.externals).toEqual(['@example/sdk/migration', 'pg']);
    expect(result.graphSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.shapeSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(await replay(files)).toEqual(result);
    expect(Buffer.from(result.bytes).toString()).toContain('process.env.DATABASE_URL');
    for (const [path, value] of [[schema, '{"version":3}'], [own, files[own].replace('DATABASE_URL', 'OTHER_URL')]] as const) {
      const change = await replay({ ...files, [path]: value });
      expect(change.graphSha256).not.toBe(result.graphSha256);
      expect(change.shapeSha256).toBe(result.shapeSha256);
      expect(change.bytes).not.toEqual(result.bytes);
    }
    const typed = await replay({ ...files, [main]: files[main].replace('key: Key', 'key: string') });
    expect(typed.bytes).toEqual(result.bytes);
    expect(typed.graphSha256).not.toBe(result.graphSha256);
    await expect(replay({ [main]: files[main], [own]: files[own] })).rejects.toThrow(/Absent input/);
  });

  it('distinguishes rewired edges and changed exports with an unchanged list of inputs', async () => {
    const files = project();
    const result = await replay(files);
    const imports = "import rules from '../../../shared/rules.json' with { type: 'json' };";
    const rewired = await replay({
      ...files, [main]: files[main].replace(imports, "import { rules } from './driver.ts';"),
      [own]: files[own] + imports + 'export { rules };',
    });
    expect(rewired.inputs).toEqual(result.inputs);
    expect(rewired.affectedInputs).toEqual(result.affectedInputs);
    expect(rewired.externals).toEqual(result.externals);
    expect(rewired.shapeSha256).not.toBe(result.shapeSha256);
    const renamed = await replay({ ...files, [main]: files[main].replace('export default', 'export const app =') });
    expect(renamed.shapeSha256).not.toBe(result.shapeSha256);
  });

  it('distinguishes dependencies that contributed bytes from tree-shaken modules', async () => {
    const result = await replay({
      [main]: "export const result = 1; import './driver.ts';", [own]: 'export const omitted = 2;',
    }, { kind: 'handler' });
    expect(result.inputs).toEqual([own, main]);
    expect(result.affectedInputs).toEqual([main]);
  });

  it('accounts for a decorated module, injected arguments and ordinary non-loader keys', async () => {
    const source = [
      "import { moduleDecorator, inject } from '@example/sdk/migration';",
      '@moduleDecorator({module: "hello", exports: []})',
      'export class Server {',
      '  constructor(@inject(1) value: number) { void value; }',
      '  run() { return [globalThis.fetch, import.meta.url, process.env]; }',
      '}',
    ].join('\n');
    const result = await replay({ [main]: source }, { kind: 'handler' });
    expect(result.externals).toEqual(['@example/sdk/migration']);
    expect(result.affectedInputs).toEqual([main]);
    const bad = source.replace('@inject(1)', '@inject(() => import("pg"))');
    await expect(replay({ [main]: bad }, { kind: 'handler' })).rejects.toThrow();
  });

  it('opens no package boundary on disk and never runs the supplied code', async () => {
    const result = await replay({ [main]: [
      "import { createHash } from 'node:crypto';",
      "const x = {module:'./app.js', exports: 'ok'};",
      'export default (env = process.env) => [createHash, x.exports, env];',
      'throw Error("must never execute");',
    ].join('\n') }, { kind: 'bootstrap' });
    expect(result.externals).toEqual(['node:crypto']);
  });

  it.each(['handler', 'bootstrap', 'migration'] as const)('distinguishes process property names from runtime references in %s', async kind => {
    const source = [
      'export class Queue {',
      '  private process(id: string) { return { process: id }; }',
      '  run(id: string) { const { process: result } = this.process(id); return result; }',
      '}',
      'export const value = { process: process.env.NAME }.process;',
    ].join('\n');
    const result = await replay({ [main]: source }, { kind });
    expect(result.affectedInputs).toEqual([main]);
    expect(Buffer.from(result.bytes).toString()).toContain('this.process(id)');
  });

  it.each([
    'export const x = { process };', 'export const x = { process: process };',
    'const { process } = obj;', 'const { process: x = process } = obj;',
    'export const x = { [process]: true };', 'export const x = obj[process];',
    'export const x = globalThis.process;', 'if (false) process.exit(1);',
    'export const run = () => process.execPath;', 'import process from "node:process";',
    '@Inject(process.platform) export class Job {}',
  ])('identifies the offending handler input for %s', async code => {
    await expect(replay({ [main]: "import './driver.ts';", [own]: code }, { kind: 'handler' }))
      .rejects.toThrow(/Unsupported esbuild runtime reference: (process|globalThis).*handler.*apps\/server\/src\/driver\.ts/);
  });

  it.each([
    "if (false) { await import('pg') }", "const get = (s: string) => import(s);",
    "if (false) { require('pg'); }", 'const run = require;', 'const fn = eval;',
    'module.exports = 1;', 'const api = globalThis;', "import.meta.resolve('pg')",
    "Function('return 3')()", 'const env = process.env;', "const x = process.env['KEY'];",
    "const a = process.mainModule;", "const b = new Worker('a');",
    "const c = ({}).constructor;", "const d = ({}).createRequire;",
  ])('rejects runtime loading before optimization in %s', async code => {
    await expect(replay({ [main]: code })).rejects.toThrow();
  });

  it.each(["import('pg')", 'globalThis.eval', 'import.meta.resolve', 'process.exit(1)'])(
    'keeps dynamic loading out of the handler profile too: %s', async code => {
      await expect(replay({ [main]: code }, { kind: 'handler' })).rejects.toThrow();
    });

  it.each([
    'pg/extra', 'fs', 'node:fs', 'node:module', './a.js', './nested/../driver.ts', '/root/source.ts',
    '.././escape.ts', '../../../../escape.ts', './driver.d.ts', '../node_modules/test.ts',
    './driver.ts?other', './.hidden.ts', './driver.ts#frag', './/driver.ts', './driver', 'file:../a.ts',
  ])('rejects unapproved or ambiguous module specifiers before probing %s', async specifier => {
    const observed: string[] = [];
    await expect(replay({}, { read: async path => {
      observed.push(path);
      return Buffer.from('import ' + JSON.stringify(specifier));
    } })).rejects.toThrow();
    expect(observed).toEqual([main]);
  });

  it('rejects configuration aliases, duplicate keys, invalid encodings and excess bytes', async () => {
    for (const tsconfig of ['{"extends":"../base"}', '{"compilerOptions":{"paths":{}}}', '{"a":0,"a":1}'])
      await expect(replay(project(), { tsconfig })).rejects.toThrow();
    await expect(replay({ ...project(), [schema]: '{"version":1,"version":2}' })).rejects.toThrow();
    await expect(replay({ [main]: Uint8Array.from([0xff]) })).rejects.toThrow();
    await expect(replay({ [main]: new Uint8Array(1024 * 1024 + 1) })).rejects.toThrow(/graph bytes/);
  });
});
