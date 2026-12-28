import { act, cleanup, render, waitFor } from '@testing-library/react';
import type { Editor as TiptapEditor } from '@tiptap/core';
import { createLowlight } from 'lowlight';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { TestWrapper } from '../../../tests/fixtures/test-utils.js';
import { Editor as HighlightedEditor, type EditorProps } from './index.js';
import { Editor as PlainEditor, type EditorProps as PlainEditorProps } from './plain.js';

vi.mock('lowlight', async (load) => {
  const actual = await load<typeof import('lowlight')>();
  return { ...actual, createLowlight: vi.fn(actual.createLowlight) };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function mount(Editor: typeof HighlightedEditor, props: EditorProps) {
  let instance: TiptapEditor | undefined;
  const changed = vi.fn();
  const view = render(
    <TestWrapper>
      <Editor
        {...props}
        bubbleMenu={false}
        labels={{ codeLanguageAuto: 'Detect automatically' }}
        onCreate={({ editor }) => { instance = editor; }}
        onChange={changed}
      />
    </TestWrapper>,
  );
  await waitFor(() => expect(instance).toBeDefined());
  expect(changed).not.toHaveBeenCalled();
  return { ...view, editor: instance!, changed };
}

describe('Editor code profiles', () => {
  it.each(['json', 'html'] as const)('preserves code text, language and edited %s output in chat', async (format) => {
    expectTypeOf<PlainEditorProps>().toEqualTypeOf<EditorProps>();
    const code = 'const ok = 1 < 2;\n  test(ok);';
    const value = format === 'html'
      ? '<pre><code class="language-typescript">const ok = 1 &lt; 2;\n  test(ok);</code></pre>'
      : JSON.stringify({
          type: 'doc',
          content: [{ type: 'codeBlock', attrs: { language: 'typescript' }, content: [{ type: 'text', text: code }] }],
        });
    const results = [];
    for (const Editor of [PlainEditor, HighlightedEditor]) {
      const { editor, container, changed, unmount } = await mount(Editor, { toolbar: 'chat', format, value });
      expect(editor.extensionManager.extensions.filter((ext) => ext.name === 'codeBlock')).toHaveLength(1);
      expect(editor.getJSON().content?.[0]).toMatchObject({
        type: 'codeBlock', attrs: { language: 'typescript' }, content: [{ type: 'text', text: code }],
      });
      expect(editor.getHTML()).toContain('class="language-typescript"');
      if (Editor === PlainEditor) {
        expect(createLowlight).not.toHaveBeenCalled();
        expect(container.querySelector('select[name="language"]')).toBeNull();
      } else {
        expect(createLowlight).toHaveBeenCalledTimes(1);
        expect(container.querySelector('select[name="language"]')).toHaveTextContent('Detect automatically');
      }
      act(() => { editor.commands.insertContentAt(1, '// '); });
      const edited = format === 'html' ? editor.getHTML() : JSON.stringify(editor.getJSON());
      expect(edited).toContain('// const ok');
      expect(changed).toHaveBeenCalledWith(edited);
      results.push(edited);
      unmount();
    }
    expect(results[0]).toBe(results[1]);
  });

  it.each(['minimal', 'compact', 'inline'] as const)('avoids creating grammars for %s in both entries', async (toolbar) => {
    for (const Editor of [PlainEditor, HighlightedEditor]) {
      const { editor, unmount } = await mount(Editor, { toolbar });
      expect(editor.schema.nodes.codeBlock).toBeUndefined();
      expect(createLowlight).not.toHaveBeenCalled();
      unmount();
    }
  });

  it('keeps the default and custom toolbar commands without syntax highlighting', async () => {
    for (const toolbar of [undefined, 'full', { items: ['codeBlock'] }] satisfies EditorProps['toolbar'][]) {
      const { editor, unmount } = await mount(PlainEditor, { toolbar });
      act(() => { editor.commands.toggleCodeBlock(); });
      expect(editor.isActive('codeBlock')).toBe(true);
      expect(editor.getHTML()).toContain('<pre><code>');
      expect(createLowlight).not.toHaveBeenCalled();
      unmount();
    }
  });
});
