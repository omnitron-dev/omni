import fs from 'node:fs';
import path from 'node:path';

const prism = path.resolve(import.meta.dirname, '../../../packages/prism');
const manifest = JSON.parse(fs.readFileSync(path.join(prism, 'package.json'), 'utf8')) as {
  name: string; exports: Record<string, string | { types?: string }>;
};
const exact = (specifier: string) => new RegExp('^' + specifier.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&') + '$');

/** Production and tests consume the same declared Prism surface. Exact matches
 * keep a root entry from swallowing a subpath or an exported stylesheet. */
export function withPrismSourceAliases(other: Record<string, string>) {
  const aliases: Array<{ find: RegExp | string; replacement: string }> = [];
  for (const [subpath, entry] of Object.entries(manifest.exports)) {
    if (typeof entry === 'string' || !entry.types) continue; // Assets use the packaged CSS.
    if (!entry.types.startsWith('./dist/') || !entry.types.endsWith('.d.ts'))
      throw Error('Unsupported Prism declaration entry: ' + subpath);
    const stem = path.resolve(prism, entry.types.replace('./dist/', './src/').replace(/\.d\.ts$/, ''));
    const replacement = [stem + '.ts', stem + '.tsx'].find(file => fs.existsSync(file));
    if (!replacement) throw Error('Missing Prism source entry: ' + subpath);
    aliases.push({ find: exact(subpath === '.' ? manifest.name : manifest.name + subpath.slice(1)), replacement });
  }
  // Keep the React provider, hooks and cache on one module graph. The error
  // classifier used by the Console must be the one used by that cache, even
  // when an older application still relies on the compiled workspace.
  for (const [specifier, source] of Object.entries({
    'netron-react': 'netron-react/src/index.ts',
    'netron-react/auth': 'netron-react/src/auth/index.ts',
    'netron-react/cache': 'netron-react/src/cache/index.ts',
    'netron-protocol': 'netron-protocol/src/index.ts',
    'netron-browser': 'netron-browser/src/index.ts',
    'netron-browser/middleware': 'netron-browser/src/middleware/index.ts',
  })) {
    aliases.push({ find: exact('@omnitron-dev/' + specifier), replacement: path.resolve(prism, '..', source) });
  }
  return [...aliases, ...Object.entries(other).map(([find, replacement]) => ({ find, replacement }))];
}
