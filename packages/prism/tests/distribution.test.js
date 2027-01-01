// Run after the library build. A source-only dependency check cannot see
// unrelated components placed in a shared ESM chunk by the bundler.
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const dist = process.env.PRISM_TEST_DIST || resolve(import.meta.dirname, '../dist');

function output(name) {
  assert.ok(name.startsWith('./dist/'), name);
  return resolve(dist, name.slice('./dist/'.length));
}

function graph(entry) {
  const files = new Set();
  const external = new Set();
  let bytes = 0;
  function visit(file) {
    if (files.has(file)) return;
    files.add(file);
    const js = readFileSync(file, 'utf8');
    bytes += Buffer.byteLength(js);
    const source = ts.createSourceFile(file, js, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
      const name = statement.moduleSpecifier?.text;
      if (!name) continue;
      if (name.startsWith('.')) visit(resolve(dirname(file), name));
      else external.add(name);
    }
  }
  visit(output(manifest.exports['./' + entry].import));
  return { bytes, imports: [...external].sort() };
}

test('published JavaScript, styles and declarations exist', () => {
  for (const entry of Object.values(manifest.exports)) {
    for (const name of typeof entry === 'string' ? [entry] : [entry.import, entry.types]) {
      assert.ok(statSync(output(name)).isFile(), name);
    }
  }
});

// Unminified Prism JavaScript only, including all static sibling chunks.
// External packages have separate import limits to catch new eager dependencies.
for (const [entry, limit, api] of [
  ['http', 14000, 'createHttpClient'],
  ['update-monitor', 7000, 'createUpdateMonitor'],
  ['utils/format-crypto', 9000, 'formatCoinAmount'],
]) {
  test(entry + ' works in a process without React or the DOM', async () => {
    const { imports, bytes } = graph(entry);
    assert.deepEqual(imports, []);
    assert.ok(bytes < limit, entry + ' loaded ' + bytes + ' bytes');
    const file = output(manifest.exports['./' + entry].import);
    assert.doesNotMatch(readFileSync(file, 'utf8'), /^['"]use client['"]/);
    const library = await import(pathToFileURL(file).href);
    assert.equal(typeof library[api], 'function');
    if (entry === 'update-monitor') {
      const monitor = library.createUpdateMonitor({ read: async () => null });
      assert.equal(monitor.getSnapshot().kind, 'current');
    }
  });
}

test('RPC, read-only documents and table controls stay independent', () => {
  assert.deepEqual(graph('netron').imports.filter(name => !name.startsWith('@omnitron-dev/netron-')), []);
  for (const entry of ['components/tiptap-renderer', 'components/markdown-view']) {
    const { imports, bytes } = graph(entry);
    assert.ok(bytes < 50000, entry + ' loaded ' + bytes + ' bytes');
    assert.doesNotMatch(imports.join(' '), /tiptap|highlight|lowlight|shiki|mermaid|maplibre|apexcharts/i);
    if (entry.endsWith('tiptap-renderer')) assert.ok(!imports.includes('react-markdown'));
  }
  const chip = graph('components/admin-filters/status-chip');
  assert.ok(chip.bytes < 6000);
  assert.deepEqual(chip.imports, ['@mui/material/Chip', '@mui/material/styles', 'react/jsx-runtime']);
  const table = graph('components/admin-filters/admin-data-table');
  assert.ok(table.bytes < 26000, 'AdminDataTable loaded ' + table.bytes + ' bytes');
  assert.ok(!table.imports.includes('@mui/material/TextField'), 'pagination bundled the text-field wrapper');
  assert.ok(!table.imports.includes('@mui/material/Select'), 'pagination bundled the select wrapper');
  assert.doesNotMatch(table.imports.join(' '), /@mui\/x-date-pickers|dayjs/);
  assert.deepEqual(table.imports.filter(name => name.startsWith('@mui/icons-material/')), ['@mui/icons-material/InboxOutlined']);
});

test('reaction display does not load the picker catalogue', () => {
  const reaction = graph('components/emoji');
  assert.ok(reaction.bytes < 8000, 'Emoji loaded ' + reaction.bytes + ' bytes');
  assert.deepEqual(reaction.imports, ['@mui/material/Box', 'react', 'react/jsx-runtime']);
});

test('the upload field entry is independent of the date and time pickers', async () => {
  const { imports } = graph('components/field/upload');
  assert.doesNotMatch(imports.join(' '), /@mui\/x-date-pickers|dayjs/);
  const upload = await import(pathToFileURL(output(manifest.exports['./components/field/upload'].import)).href);
  for (const name of ['FieldUpload', 'FieldUploadBox', 'FieldUploadAvatar']) assert.equal(typeof upload[name], 'function');
});

test('only the direction-aware provider imports RTL support', () => {
  const { imports } = graph('core/ltr');
  assert.ok(imports.includes('@emotion/cache'));
  assert.doesNotMatch(imports.join(' '), /stylis|cssjanus/);
  assert.ok(graph('core').imports.includes('stylis-plugin-rtl'));
});

test('only the full editor imports syntax highlighting', () => {
  const plain = graph('components/editor/plain');
  assert.ok(plain.imports.includes('@tiptap/starter-kit'));
  assert.doesNotMatch(plain.imports.join(' '), /lowlight|highlight\.js/);
  assert.ok(graph('components/editor').imports.includes('lowlight'));
});

test('the map entry defers the rendering engine and archive protocol', () => {
  const { imports } = graph('components/map');
  assert.ok(!imports.includes('maplibre-gl'));
  assert.ok(!imports.includes('pmtiles'));
  assert.ok(statSync(resolve(dist, 'maplibre-gl-worker.mjs')).isFile());
});
