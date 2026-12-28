import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

// A bootstrap import can run directly in an ESM loader before a bundler
// removes unused re-exports. Check the runtime graph, ignoring type imports.
function dependencies(entry: string) {
  const visited = new Set<string>();
  const external = new Set<string>();
  function visit(path: string) {
    if (visited.has(path)) return;
    visited.add(path);
    const source = readFileSync(path, 'utf8');
    const { outputText } = ts.transpileModule(source, {
      fileName: path,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
    });
    for (const { fileName } of ts.preProcessFile(outputText).importedFiles) {
      if (fileName.startsWith('.')) {
        const file = resolve(dirname(path), fileName.replace(/\.js$/, '.ts'));
        visit(ts.sys.fileExists(file) ? file : file + 'x');
      } else {
        external.add(fileName);
      }
    }
  }
  const root = resolve(import.meta.dirname, '..', entry);
  const file = [root + '.ts', root + '.tsx', root + '/index.ts', root + '/index.tsx'].find(ts.sys.fileExists);
  if (!file) throw new Error('Missing Prism entry ' + entry);
  visit(file);
  return [...external].sort();
}

it.each(['http', 'update-monitor', 'utils/format-crypto'])('keeps %s free of UI and external dependencies', entry => {
  expect(dependencies(entry)).toEqual([]);
});

it.each(['components/admin-filters/status-chip', 'components/admin-filters/admin-data-table'])(
  'keeps %s independent of the calendar',
  entry => {
    const imports = dependencies(entry);
    expect(imports.some(name => name.startsWith('@mui/x-date-pickers'))).toBe(false);
    if (entry.endsWith('status-chip')) expect(imports).not.toContain('@mui/material/Table');
  }
);

it.each(['components/tiptap-renderer', 'components/markdown-view'])('keeps %s free of editor and highlighter runtimes', entry => {
  const imports = dependencies(entry);
  expect(imports.filter(name => /tiptap|highlight|lowlight|mermaid|shiki|apexcharts|maplibre/i.test(name))).toEqual([]);
  if (entry.endsWith('tiptap-renderer')) expect(imports).not.toContain('react-markdown');
});

it('keeps the RPC entry independent of visual components', () => {
  const imports = dependencies('netron');
  expect(imports).toContain('@omnitron-dev/netron-react');
  expect(imports.filter(name => !/^@omnitron-dev\/netron-(?:browser|react)(?:\/|$)/.test(name))).toEqual([]);
});
