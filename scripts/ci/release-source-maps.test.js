import assert from 'node:assert/strict';
import test from 'node:test';
import { validatePackageSourceMaps } from '../../.xec/release/source-maps.js';

const archive = entries => new Map(Object.entries(entries).map(([name, value]) =>
  [name, Buffer.from(typeof value === 'string' ? value : JSON.stringify(value))]));
const inspect = entries => validatePackageSourceMaps(archive(entries), '@fixture/sdk');
const moduleMap = { version: 3, sources: ['../src/module.ts'], names: [], mappings: 'AAAA' };
const empty = { version: 3, sources: [], mappings: '' };
const line = url => '//# sourceMappingURL=' + url;

test('maps and sourceRoot resolve from their own directories using only package bytes', () => {
  const entries = {
    'dist/worker/index.js': 'export {};\r\n' + line('../maps/my%20map.json?v=1') + '\r\n',
    'dist/maps/my map.json': { ...moduleMap, sourceRoot: '../../src', sources: ['worker/index.ts'] },
    'src/worker/index.ts': '',
  };
  assert.deepEqual(inspect(entries), { references: 1, maps: 1, sources: 1 });
  delete entries['src/worker/index.ts'];
  assert.throws(() => inspect(entries), /@fixture\/sdk: dist\/maps\/my map\.json: missing source src\/worker\/index\.ts/);
});

test('validates all generated module and declaration extensions, including nested packages', () => {
  for (const ext of ['js', 'mjs', 'cjs', 'd.ts', 'd.mts', 'd.cts']) {
    const name = 'node_modules/example/dist/index.' + ext;
    const src = { [name]: line('missing.map') };
    assert.throws(() => inspect(src), /missing source map node_modules\/example\/dist\/missing.map/);
    assert.throws(() => inspect({ ...src, 'node_modules/example/dist/missing.map': moduleMap }),
      /missing source node_modules\/example\/src\/module.ts/);
  }
});

test('embedded and archived sources can coexist, including empty strings and external relative build inputs', () => {
  const map = { ...moduleMap, sources: ['../../shared/index.ts', '../src/a.ts', 'empty.ts'],
    sourcesContent: ['export {};', null, ''] };
  const entries = { 'dist/index.js': line('index.js.map'), 'dist/index.js.map': map, 'src/a.ts': 'export {};' };
  assert.deepEqual(inspect(entries), { references: 1, maps: 1, sources: 3 });
  delete entries['src/a.ts'];
  assert.throws(() => inspect(entries), /missing source src\/a\.ts/);
  map.sourcesContent[0] = null;
  assert.throws(() => inspect(entries), /source escapes package/);
});

test('a hidden map is checked even without a directive, while empty wrapper maps are valid', () => {
  assert.deepEqual(inspect({ 'dist/index.js': 'export {};' }), { references: 0, maps: 0, sources: 0 });
  assert.deepEqual(inspect({ 'dist/wrapper.js.map': empty }), { references: 0, maps: 1, sources: 0 });
  assert.throws(() => inspect({ 'dist/hidden.map': moduleMap }), /dist\/hidden.map: missing source/);
  assert.throws(() => inspect({ 'dist/hidden.map': '{' }), /dist\/hidden.map: invalid source map JSON/);
});

test('comments are distinguished from strings, template fragments, regular expressions and examples', () => {
  const code = [
    'const js = "//# sourceMappingURL=missing.map";',
    'const css = "/*# sourceMappingURL=missing.map */";',
    'const value = `before ${js}\n//# sourceMappingURL=missing.map\n`;',
    'const regex = /[//# sourceMappingURL=missing.map]/;',
    '// Example: //# sourceMappingURL=missing.map',
    '/*\n//# sourceMappingURL=missing.map\n*/',
  ].join('\n');
  assert.deepEqual(inspect({ 'example.js': code }), { references: 0, maps: 0, sources: 0 });
  assert.deepEqual(inspect({ 'template.mjs': 'export default `\n//# sourceMappingURL=example.map`;' }),
    { references: 0, maps: 0, sources: 0 });
  assert.deepEqual(inspect({
    'dist/mixed.js': code + '\nexport {}; /*@ sourceMappingURL=actual.map */\n' + line('actual.map'),
    'dist/style.css': 'p::before{content:"/*# sourceMappingURL=missing.map */"}/*# sourceMappingURL=actual.map */',
    'dist/actual.map': empty,
  }), { references: 3, maps: 1, sources: 0 });
  assert.throws(() => inspect({ 'example.js': code + '\n' + line('absent.map') }), /missing source map absent.map/);
  assert.throws(() => inspect({ 'example.js': 'const x = 1; //@ sourceMappingURL=absent.map\nexport { x };' }),
    /missing source map absent.map/);
});

test('inline JSON maps accept base64 and percent encoding and use the generated file as base', () => {
  const json = JSON.stringify(moduleMap);
  const entries = {
    'dist/a.mjs': line('data:application/json;charset=utf-8;base64,' + Buffer.from(json).toString('base64')),
    'dist/b.cjs': line('data:text/json,' + encodeURIComponent(json)),
    'src/module.ts': '',
  };
  assert.deepEqual(inspect(entries), { references: 2, maps: 2, sources: 2 });
  delete entries['src/module.ts'];
  assert.throws(() => inspect(entries), /dist\/a\.mjs \(inline\): missing source src\/module\.ts/);
  for (const url of ['data:application/json,%xy', 'data:application/json;base64,e30=!', 'data:text/plain,e30=',
    'data:application/json;base64,ew=='])
    assert.throws(() => inspect({ 'inline.js': line(url) }), /inline\.js.*(?:invalid|unsupported)/);
});

test('unsafe or unusable references are rejected before any lookup', () => {
  for (const url of ['', '/abs', '//host/file', 'https://example.org/map', 'file:///tmp/map', 'C:\\file',
    '%2Froot', '%00', 'broken%', 'a%5Cb', 'a%2Fb']) {
    assert.throws(() => inspect({ 'dist/test.js': line(url) }), /dist\/test.js: (?:invalid|expected)/);
    assert.throws(() => inspect({ 'dist/index.map': { ...moduleMap, sources: [url], sourcesContent: [''] } }),
      /dist\/index.map: (?:invalid|expected)/);
  }
  for (const value of ['../../file.map', '%2e%2e/%2E%2E/file.map'])
    assert.throws(() => inspect({ 'dist/index.js': line(value) }), /source map escapes package/);
  assert.throws(() => inspect({ 'dist/index.map': { ...moduleMap, sourceRoot: 'https://example.org' } }),
    /relative package path in sourceRoot/);
});

test('indexed maps validate every embedded section and relative section URL, with recursion guards', () => {
  const section = (line, map) => ({ offset: { line, column: 0 }, map });
  const indexed = { version: 3, sections: [section(0, moduleMap), { offset: { line: 2, column: 1 }, url: 'sub/part.map' }] };
  const entries = { 'dist/index.map': indexed, 'src/module.ts': '', 'dist/sub/part.map': empty };
  assert.deepEqual(inspect(entries), { references: 0, maps: 2, sources: 1 });
  entries['dist/sub/part.map'] = moduleMap;
  assert.throws(() => inspect(entries), /dist\/sub\/part.map: missing source dist\/src\/module.ts/);
  indexed.sections[1].url = 'index.map';
  assert.throws(() => inspect(entries), /circular source map reference/);
  indexed.sections[1].url = 'https://example.org/map';
  assert.throws(() => inspect(entries), /section 1: expected a relative package path/);
  for (const bad of [section(-1, empty), section(0, empty), { ...section(1, empty), url: 'part.map' },
    { offset: { line: 1, column: 0 } }, section(1, {}), null]) {
    indexed.sections[1] = bad;
    assert.throws(() => inspect(entries), /index\.map section 1/);
  }
});

test('rejects malformed version 3 fields, source content, VLQ segments and invalid source or name indices', () => {
  for (const override of [{ version: 2 }, { file: true }, { names: [null] }, { sources: [null] }, { sources: 'src/a' },
    { sourceRoot: 3 }, { sourcesContent: [] }, { sourcesContent: [true] }, { sourcesContent: 'text' },
    { sections: [] }, ...[false, '?', 'g', 'AA', 'AAAAAA', 'AAAA,,AAAA', 'AAAA,', 'ACAA', 'AAAAA'].map(mappings => ({ mappings }))])
    assert.throws(() => inspect({ 'dist/broken.map': { ...moduleMap, ...override }, 'src/module.ts': '' }),
      /@fixture\/sdk: dist\/broken\.map:/, JSON.stringify(override));
});
