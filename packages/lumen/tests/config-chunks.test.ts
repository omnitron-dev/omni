import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { withLumenConfig } from '../src/config/project.js';
import { CorpusGraph } from '../src/corpus/graph.js';

it('keeps eager and lazy configuration chunks available without staging them on disk', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lumen-preview-'));
  const previous = process.env['TMPDIR'];
  process.env['TMPDIR'] = root;
  try {
    writeFileSync(join(root, 'package.json'), '{"type":"module"}');
    writeFileSync(join(root, 'title.js'), "export const title = 'Guide';");
    writeFileSync(join(root, 'gate.js'), `
      import { title } from './title.js';
      export const run = () => ({ name: title, diagnostics: [], passed: true });
    `);
    writeFileSync(join(root, 'lumen.config.js'), `
      const { title } = await import('./title.js');
      export default { title, gates: [{ name: title, run: async () => (await import('./gate.js')).run() }] };
    `);
    const stages = () => readdirSync(root).filter(name => name.startsWith('lumen-ssr-'));
    await expect(withLumenConfig(root, async config => {
      expect(config.title).toBe('Guide');
      expect(stages()).toHaveLength(1);
      const result = await config.gates[0]!.run({ documents: [], graph: new CorpusGraph(), config, reportDiagnostic() {} });
      expect(result).toEqual({ name: 'Guide', diagnostics: [], passed: true });
      const entries = readdirSync(join(root, stages()[0]!));
      expect(entries).not.toContain('server.js');
      expect(entries).not.toContain('chunks');
      throw new Error('Rejected by preview');
    }, { logLevel: 'silent' })).rejects.toThrow('Rejected by preview');
    expect(stages()).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env['TMPDIR'];
    else process.env['TMPDIR'] = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
