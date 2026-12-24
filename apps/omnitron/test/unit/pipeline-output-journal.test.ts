import { Pipeline as XecPipeline } from '@xec-sh/ops';
import { sql } from 'kysely';
import { expect, it, vi } from 'vitest';
import { PipelineService } from '../../src/services/pipeline.service.js';
import { testExecution } from '../fixtures/execution.js';
import { createPipelineTestDatabase } from '../fixtures/pipeline-database.js';

const logger = { info() {}, error() {}, warn() {}, debug() {} } as never;

it('journals the first and changed redacted samples and flushes partial lines on completion', async () => {
  const db = createPipelineTestDatabase();
  const service = new PipelineService(db, logger, testExecution);
  const finished = Promise.withResolvers<void>();
  service.configure({} as never, () => finished.resolve());
  const original = XecPipeline.prototype.run;
  const graph = vi.spyOn(XecPipeline.prototype, 'run').mockImplementationOnce(function captureOutput(this: XecPipeline, context, options) {
    return original.call(this, context, { ...options, execute: async command => {
      let now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      const write = (stream: 'stdout' | 'stderr', text: string) => new Promise<void>((resolve, reject) => {
        const sink = command[stream];
        if (!sink || typeof sink === 'string') throw Error('Expected an Xec output stream');
        now += 250;
        sink.write(text, error => error ? reject(error) : resolve());
      });
      try {
        // Leave enough text after each newline for the stream's redaction holdback.
        const tail = '.'.repeat(Math.max(32, ...Object.values(process.env).map(value => value?.length ?? 0)));
        await write('stdout', 'private-');
        await write('stdout', 'input');
        await write('stdout', '\n' + tail);
        await write('stderr', 'note\n' + tail);
        await write('stderr', '!');
        return { exitCode: 0, stdout: '', stderr: '' };
      } finally { clock.mockRestore(); }
    } });
  });
  try {
    await sql`CREATE TABLE samples (state TEXT, steps TEXT)`.execute(db);
    await sql`CREATE TRIGGER journal AFTER UPDATE OF steps ON pipeline_runs
      BEGIN INSERT INTO samples VALUES (NEW.status, NEW.steps); END`.execute(db);
    const def = await service.createPipeline({ name: 'stream', steps: [{ name: 'one', run: 'echo ready' }] });
    await service.executePipeline(def.id, { value: 'private-input' }, 'operator', def.revision);
    await finished.promise;
    const { rows } = await sql<{ state: string; steps: string }>`SELECT * FROM samples ORDER BY rowid`.execute(db);
    expect(rows.map(({ state, steps }) => {
      const [step] = JSON.parse(steps);
      return [state, step.status, step.output, step.stderr];
    })).toEqual([
      ['running', 'running', undefined, undefined],
      ['running', 'running', '', ''],
      ['running', 'running', '***\n', ''],
      ['running', 'running', '***\n', 'note\n'],
      ['running', 'success', expect.stringMatching(/^\*\*\*\n\./), expect.stringMatching(/^note\n\./)],
      ['success', 'success', expect.stringMatching(/^\*\*\*\n\./), expect.stringMatching(/^note\n\./)],
    ]);
  } finally {
    graph.mockRestore();
    await service.dispose();
    await db.destroy();
  }
});
