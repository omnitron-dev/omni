import { EditorCore } from './editor-core.js';
import type { EditorProps } from './types.js';

export type { EditorProps, EditorOutputFormat, EditorLabels, ToolbarConfig, ToolbarItem, ToolbarPreset } from './types.js';

/**
 * Same editor and output formats, with unhighlighted code blocks.
 * The native code block still reads and writes a language attribute.
 */
export function Editor({ sx, ...props }: EditorProps) {
  return (
    <EditorCore
      {...props}
      sx={[
        {
          '& .tiptap pre': {
            overflowX: 'auto',
            color: 'common.white',
            backgroundColor: 'grey.900',
            borderRadius: 1,
            p: 2,
            fontFamily: 'monospace',
            '& code': { fontSize: 'body2.fontSize' },
          },
        },
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
    />
  );
}
