import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { getExecutionSignal } from '@xec-sh/core';
import { fs, path } from '@xec-sh/ops';
import { Pipeline } from '@xec-sh/ops/pipeline';
import { publishConsole, stampConsole } from '../../apps/omnitron/scripts/console-publication.mjs';

const webapp = fileURLToPath(new URL('../../apps/omnitron/webapp/', import.meta.url));
const require = createRequire(path.join(webapp, 'package.json'));
const minute = 60_000;

/** Source builds and local-sync share one fenced publication path. */
export async function buildConsole({ outDir, signal = getExecutionSignal(), execute } = {}) {
  // The enclosing release step allows 30 minutes. Reserve time for shutdown
  // and publication while letting Vite use the remaining budget under load.
  const deadline = AbortSignal.timeout(25 * minute);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  stop.throwIfAborted();
  if (outDir && await fs.pathExists(outDir)) throw Error('Output already exists: ' + outDir);
  const compiler = require.resolve('@typescript/native/package.json');
  const tsc = path.resolve(path.dirname(compiler), (await fs.readJson(compiler)).bin.tsc);
  const vite = path.join(path.dirname(require.resolve('vite/package.json')), 'bin/vite.js');
  const node = (...args) => ({ command: process.execPath, cwd: webapp, shell: false, args });
  const stage = await fs.mkdtemp(path.join(webapp, 'node_modules/.console-build-'));
  try {
    const result = await Pipeline.create('build-console')
      .step('typecheck', { run: node(tsc, '--noEmit', '--incremental', 'false'), timeout: 10 * minute })
      .step('bundle', { dependsOn: ['typecheck'], run: node(vite, 'build', '--outDir', stage), timeout: 20 * minute })
      .step('identify', { dependsOn: ['bundle'], run: async () => { stampConsole(stage); } })
      .step('stamp', { dependsOn: ['identify'], run: node(path.join(webapp, '../scripts/stamp-build.mjs'), stage),
        timeout: 2 * minute })
      .run({}, { signal: stop, execute });
    stop.throwIfAborted();
    if (!result.success) {
      const step = result.steps.find(s => !s.success && !s.skipped);
      throw Error(['Console build failed at ' + (step?.name ?? result.status),
        step?.error, step?.stderr, step?.stdout].filter(Boolean).join('\n'));
    }
    if (!outDir) return publishConsole(stage, path.join(webapp, 'dist'));
    // Reserve an empty destination atomically. Never merge into a live tree.
    await fs.mkdir(outDir);
    try {
      // Only the reservation exists. Copy each child exclusively so Node never
      // has to merge the staged directory into an existing destination.
      for (const entry of await fs.readdir(stage)) {
        stop.throwIfAborted();
        await fs.cp(path.join(stage, entry), path.join(outDir, entry), {
          recursive: true, errorOnExist: true, force: false,
        });
      }
      stop.throwIfAborted();
    } catch (error) {
      await fs.remove(outDir);
      throw error;
    }
    return { directory: outDir };
  } finally {
    await fs.remove(stage);
  }
}

export function command(program) {
  program.command('build-console').description('Typecheck, bundle and stamp the Console before publication')
    .option('--out-dir <directory>', 'Write an independent build to a new directory without publishing', p => path.resolve(p))
    .allowExcessArguments(false)
    .action(async values => console.log(JSON.stringify(await buildConsole(values))));
}
