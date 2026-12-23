import React from 'react';
import { createRoot } from 'react-dom/client';
import { CodeBlock } from '@omnitron-dev/lumen-ui/blocks';
import { LumenShell } from '@omnitron-dev/lumen-ui/runtime';

createRoot(document.getElementById('root')!).render(
  <LumenShell theme="light" locale="ru">
    <section id="interactive">
      <CodeBlock code={'const n = 42;\n'} language="ts" />
    </section>
    <section id="disabled">
      <CodeBlock code="const secret = 0;" language="ts" copyable={false} />
    </section>
  </LumenShell>
);
