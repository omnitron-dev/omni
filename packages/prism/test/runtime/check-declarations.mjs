import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';

export async function checkDeclarations(packageRoot, manifest) {
  // A consumer with noUncheckedSideEffectImports must not need Prism's
  // private ambient '*.css' declaration to import component types.
  const dist = path.join(packageRoot, 'dist');
  const declarations = (await readdir(dist, { recursive: true })).filter(file => file.endsWith('.d.ts'));
  assert.ok(declarations.length, 'No Prism declarations were packed');
  const styleImports = [];
  for (const file of declarations) {
    const source = await readFile(path.join(dist, file), 'utf8');
    if (!source.includes('.css')) continue;
    for (const { fileName } of ts.preProcessFile(source).importedFiles) {
      if (fileName.endsWith('.css')) styleImports.push(`${file} imports ${fileName}`);
    }
  }
  assert.deepEqual(styleImports, [], 'Bundled styles leaked into the public types');

  // Importing only /state must register the Zustand middleware used by
  // the store factory, even when the app never imports that middleware.
  const state = path.resolve(packageRoot, manifest.exports['./state'].types);
  const program = ts.createProgram([state], {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
    strict: true,
    noEmit: true,
    noUncheckedSideEffectImports: true,
    skipLibCheck: false,
  });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  if (diagnostics.length) {
    assert.fail(ts.formatDiagnostics(diagnostics, ts.createCompilerHost(program.getCompilerOptions())));
  }
}
