import { describe, expect, it } from 'vitest';
import { esbuildBindings } from '../../src/release/esbuild-lock.js';

const integrity = 'sha512-' + Buffer.alloc(64, 2).toString('base64');
const version = '0.28.2', directory = 'apps/server';
function example(specifier: string, locator: string) {
  const pin = locator.split('(')[0]!;
  const importer = { dependencies: { pg: { specifier, version: locator } },
    devDependencies: { esbuild: { specifier: version, version } } };
  const packages = { ['pg@' + pin]: { resolution: { integrity } }, ['esbuild@' + version]: { resolution: { integrity } } };
  const doc = { lockfileVersion: '9.0', importers: { [directory]: importer }, packages };
  const read = (extra = {}, prefix = '') => esbuildBindings(Buffer.from(prefix + JSON.stringify({ ...doc, ...extra })),
    directory, { dependencies: { pg: specifier } }, version, ['pg', 'pg/client', 'node:crypto']);
  return { read, importer, packages, doc };
}

describe('esbuild recovery lock', () => {
  it.each([
    ['8.1.0', '8.1.0'], ['~8.1.0', '8.1.2'], ['^8.1.0', '8.9.1'], ['^0.1.0', '0.1.4'], ['^0.0.1', '0.0.1'],
  ])('agrees with %s for %s', (specifier, pin) => {
    expect(example(specifier, pin).read().packages).toEqual([{ name: 'pg', version: pin, specifier, locator: pin, integrity }]);
  });

  it.each([
    ['^8.1.1', '8.1.0'], ['^8.1.1', '9.0.0'], ['~8.1.0', '8.2.0'], ['^0.1.0', '0.2.0'],
    ['^0.0.1', '0.0.2'], ['*', '8.1.0'], ['8.1.0', '8.1.0-alpha'], ['latest', '8.1.0'],
  ])('rejects %s at %s', (specifier, pin) => {
    expect(() => example(specifier, pin).read()).toThrow(/lock/);
  });

  it('resolves one importer and peer snapshot inside its own document', () => {
    const locator = '8.1.0(peer@1.0.0)', snapshots = { ['pg@' + locator]: {} };
    const { read, doc } = example('^8.1.0', locator);
    const prefix = JSON.stringify({ ...doc, snapshots, importers: { '.': {} } }) + '\n---\n';
    expect(read({ snapshots }, prefix).packages[0]?.locator).toBe(locator);
    expect(() => read({}, prefix)).toThrow(/lock/);
    expect(() => read({ snapshots }, JSON.stringify(doc) + '\n---\n')).toThrow(/importer/);
    expect(() => read({ snapshots, patchedDependencies: { 'pg@8.1.0': {} } })).toThrow(/lock/);
    expect(() => read({ snapshots, packages: {} }, prefix)).toThrow(/lock/);
  });
});
