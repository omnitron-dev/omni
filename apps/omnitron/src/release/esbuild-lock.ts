import { parseAllDocuments } from 'yaml';

type Binding = { specifier: string; version: string };
interface Lock {
  lockfileVersion: string;
  importers: Record<string, { dependencies?: Record<string, Binding>; devDependencies?: Record<string, Binding> }>;
  packages: Record<string, { resolution: { integrity: string } }>;
  snapshots?: Record<string, unknown>;
  patchedDependencies?: Record<string, unknown>;
}

export function externalPackage(specifier: string) {
  return specifier.split('/', specifier.startsWith('@') ? 2 : 1).join('/');
}

// Only stable three-part pins and the two bounded ranges of this profile.
// Reject tags, aliases, unions, prereleases and unbounded ranges.
function accepts(specifier: string, version: string) {
  const stable = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
  if (!stable.test(version)) return false;
  if (specifier === version) return true;
  const minimum = specifier.slice(1);
  if (!['^', '~'].includes(specifier[0]!) || !stable.test(minimum)) return false;
  const a = minimum.split('.').map(Number), b = version.split('.').map(Number);
  if (![...a, ...b].every(Number.isSafeInteger) || a[0] !== b[0]) return false;
  if (a[1] !== b[1]) return specifier[0] === '^' && a[0] !== 0 && b[1]! > a[1]!;
  if (specifier[0] === '^' && a[0] === 0 && a[1] === 0) return a[2] === b[2];
  return b[2]! >= a[2]!;
}

/** pnpm may keep multiple documents in one lock. Resolve in the exact
 * importer's document, including the selected peer context. */
export function esbuildBindings(lock: Buffer, directory: string, metadata: Record<string, unknown>,
  version: string, externals: readonly string[]) {
  const documents = parseAllDocuments(new TextDecoder('utf-8', { fatal: true }).decode(lock));
  const matches = documents.map(doc => {
    if (doc.errors.length || doc.warnings.length) throw Error('Invalid esbuild recovery lock');
    return doc.toJS({ maxAliasCount: 0 }) as Lock;
  }).filter(doc => Object.hasOwn(doc.importers, directory));
  const selected = matches[0];
  if (matches.length !== 1 || selected?.lockfileVersion !== '9.0') throw Error('Expected one package importer in pnpm lock');
  const importer = selected.importers[directory]!;
  const names = new Set(externals.filter(s => !s.startsWith('node:')).map(externalPackage));
  const runtime = metadata['dependencies'] as Record<string, string> | undefined;
  const binding = (name: string, specifier: string | undefined, input?: Binding) => {
    const pin = input?.version?.split('(')[0];
    const key = name + '@' + pin;
    const integrity = selected.packages[key]?.resolution?.integrity;
    if (!input || typeof specifier !== 'string' || !specifier || input.specifier !== specifier || !pin || !accepts(specifier, pin) ||
        (input.version !== pin && !Object.hasOwn(selected.snapshots ?? {}, name + '@' + input.version)) ||
        Object.hasOwn(selected.patchedDependencies ?? {}, key) ||
        typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/.test(integrity))
      throw Error('Unconfirmed esbuild lock binding: ' + name);
    return { name, specifier, version: pin, locator: input.version, integrity };
  };
  const compiler = binding('esbuild', version, importer.devDependencies?.['esbuild']);
  if (compiler.locator !== version) throw Error('Different compiler version in lock');
  const packages = [...names].sort().map(name => binding(name, runtime?.[name], importer.dependencies?.[name]));
  return { compiler, packages };
}
