import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse, type Expression, type SpreadElement } from 'acorn';
import { moduleResolve } from 'import-meta-resolve';
import type { IEcosystemAppEntry } from '../config/types.js';
import { resolveApplicationBootstrapRuntime } from '../orchestrator/application-runtime-resolution.js';
import { frozenMember } from './frozen-installation.js';
import type { ReleaseLaunch } from './manifest.js';
import { assertRequestOnlyLaunch } from './origin.js';

const sdk = '@omnitron-dev/omnitron';
const conditions = new Set(['node', 'node-addons', 'import', 'module-sync']);

function data(value: Expression | SpreadElement | null): boolean {
  if (value?.type === 'Literal') return value.value === null || ['string', 'number', 'boolean'].includes(typeof value.value);
  if (value?.type === 'ArrayExpression') return value.elements.every(data);
  return value?.type === 'ObjectExpression' && value.properties.every(item => item.type === 'Property' &&
    item.kind === 'init' && !item.computed && !item.method && data(item.value));
}

/** Inspect the staged wrapper without importing it. This proves the selected
 * entry and adapter relationship. The SDK still enforces the runtime contract. */
export async function verifyRequestOnlyEntry(root: string, launch: ReleaseLaunch, alternate: ReleaseLaunch): Promise<void> {
  const entry = await frozenMember(root, alternate.file);
  const main = await frozenMember(root, launch.file);
  const stat = await fs.lstat(entry);
  if (stat.nlink !== 1 || stat.size > 256 * 1024) throw Error('Invalid request-only bootstrap file');
  const { body } = parse(await fs.readFile(entry, 'utf8'), { ecmaVersion: 'latest', sourceType: 'module' });
  const declaration = body.at(-1);
  const call = declaration?.type === 'ExportDefaultDeclaration' && declaration.declaration;
  if (!call || call.type !== 'CallExpression' || call.optional || call.arguments.length !== 2 ||
      call.callee.type !== 'Identifier' || call.arguments[0]?.type !== 'Identifier')
    throw Error('Expected a direct default export of defineRequestOnly');
  const profile = call.arguments[1]!;
  const provider = profile.type === 'CallExpression' && !profile.optional && profile.arguments.every(data) ?
    profile.callee : profile;
  if (provider.type !== 'Identifier' && !(profile.type === 'ObjectExpression' && data(profile)))
    throw Error('Expected an imported or literal request-only profile');

  let adapter: string | undefined;
  let application = false;
  let supplied = provider.type !== 'Identifier';
  for (const statement of body.slice(0, -1)) {
    if (statement.type !== 'ImportDeclaration' || statement.specifiers.length !== 1 ||
        statement.attributes.length || typeof statement.source.value !== 'string')
      throw Error('Unexpected code in request-only bootstrap');
    const specifier = statement.specifiers[0]!;
    const source = statement.source.value;
    if (/[:\\%?#]/.test(source) || path.isAbsolute(source)) throw Error('Non-portable request-only import');
    const file = await fs.realpath(fileURLToPath(moduleResolve(source, pathToFileURL(entry), conditions)));
    if (!file.startsWith(root + path.sep) || file === entry || !(await fs.lstat(file)).isFile())
      throw Error('Expected a sealed request-only dependency');
    if (source === sdk && specifier.type === 'ImportSpecifier' && specifier.imported.type === 'Identifier' &&
        specifier.imported.name === 'defineRequestOnly' && specifier.local.name === call.callee.name) {
      adapter = await fs.realpath(resolveApplicationBootstrapRuntime(entry, file));
      if (!adapter.startsWith(root + path.sep) ||
          adapter !== await fs.realpath(resolveApplicationBootstrapRuntime(main, file)))
        throw Error('Different request-only bootstrap adapters');
    } else if (file === main && specifier.type === 'ImportDefaultSpecifier' && specifier.local.name === call.arguments[0].name) {
      application = true;
    } else if (provider.type === 'Identifier' && specifier.local.name === provider.name &&
        specifier.type !== 'ImportNamespaceSpecifier' && file !== main && source !== sdk) {
      supplied = true;
    } else throw Error('Unexpected request-only bootstrap binding');
  }
  if (!adapter || !application || !supplied) throw Error('Incomplete request-only bootstrap bindings');
}

export async function describeRequestOnlyLaunch(staged: string, entry: IEcosystemAppEntry,
  launch: ReleaseLaunch | undefined): Promise<ReleaseLaunch> {
  if (!launch || !entry.bootstrap || entry.script !== undefined || entry.releaseFrom !== undefined || entry.releaseRoot !== undefined ||
      typeof entry.requestOnlyEntry !== 'string') throw Error('Request-only entry requires an application bootstrap');
  const requestOnlyLaunch: ReleaseLaunch = { mode: 'bootstrap', file: entry.requestOnlyEntry, closureSha256: launch.closureSha256 };
  assertRequestOnlyLaunch({ app: entry.name, launch, requestOnlyLaunch });
  await verifyRequestOnlyEntry(await fs.realpath(staged), launch, requestOnlyLaunch);
  return requestOnlyLaunch;
}
