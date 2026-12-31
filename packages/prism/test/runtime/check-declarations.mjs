import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

  // Resolve the artifact's own package exports without writing into it. Keep
  // this consumer separate so its imports cannot augment the state-only test.
  // The archive fixture links runtime peers only. Supply the UI consumer's
  // type dependencies too, or Pick<AriaAttributes, ...> becomes Pick<any, ...>
  // and makes optional ARIA attributes required. Keep Prism on its own exports.
  const paths = {};
  for (const peer of ['react', 'react-dom']) {
    const root = path.dirname(fileURLToPath(import.meta.resolve(`@types/${peer}/package.json`)));
    paths[peer] = [root];
    paths[`${peer}/*`] = [path.join(root, '*')];
  }
  const options = { ...program.getCompilerOptions(), paths };
  const host = ts.createCompilerHost(options);
  const consumer = ts.createSourceFile(path.join(packageRoot, 'prism-consumer.ts'), `
    import { multilineChipSx, type ChipProps, type SxProps, type Theme } from '@omnitron-dev/prism/ui';
    import type { TabItem, TabsProps } from '@omnitron-dev/prism/components/tabs';
    import { mobileDialogSheetSx, type ConfirmDialogProps, type ReviewDialogProps } from '@omnitron-dev/prism/components/confirm-dialog';
    import type { MarkdownProps } from '@omnitron-dev/prism/components/markdown-view';
    import type { ImageActionProps } from '@omnitron-dev/prism/components/image';
    import type { FieldAutocompleteProps } from '@omnitron-dev/prism/components';
    import { ResearchDiagram, defaultResearchLabels } from '@omnitron-dev/prism/components/research';

    const message: MarkdownProps = { children: 'Hello', math: true, embeddedMedia: 'text', compact: true };
    const avatar: ImageActionProps = { variant: 'avatar', src: null, dimEmpty: true, alt: 'Ada', fallback: 'A', label: 'Choose photo', onClick(event) { event.currentTarget.focus(); } };
    const banner: ImageActionProps = { ...avatar, variant: 'banner', open: true, 'aria-haspopup': 'menu', dragging: false };
    // @ts-expect-error The popup type must retain React's allowed values.
    const invalidPopup: ImageActionProps['aria-haspopup'] = 'button';
    const field: FieldAutocompleteProps = { name: 'country', options: [], disablePortal: true };
    const anchored: FieldAutocompleteProps = { name: 'city', options: [], slotProps: { popper: { container: () => document.body } } };
    const diagram: Parameters<typeof ResearchDiagram>[0] = { engine: 'mermaid', source: 'graph LR; A-->B', labels: defaultResearchLabels, embeddedMedia: 'text' };
    const chip: ChipProps = { label: 'Review', sx: multilineChipSx };
    const tab: TabItem = { value: 'review', label: 'Review', panelId: 'review-panel' };
    const tabs: TabsProps = { tabs: [tab], compactBelow: 'sm' };
    const narrow: TabsProps = { ...tabs, compactBelow: 480 };
    const sheet: SxProps<Theme> = mobileDialogSheetSx;
    const confirm: ConfirmDialogProps = { open: true, onClose() {}, onConfirm() {}, mobileSheet: true };
    const review: ReviewDialogProps = { open: true, title: 'Review', children: 'Changes', actions: 'Apply' };
  `, options.target);
  const readSource = host.getSourceFile;
  host.getSourceFile = (file, ...args) => file === consumer.fileName ? consumer : readSource(file, ...args);
  const ui = ts.createProgram([consumer.fileName], options, host);
  const errors = ts.getPreEmitDiagnostics(ui, consumer);
  if (errors.length) assert.fail(ts.formatDiagnostics(errors, host));
}
