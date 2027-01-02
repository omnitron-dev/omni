import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('checks Console contracts without loading CLI, daemon, database or service implementations', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  // Ask the same compiler as build-console for its full resolved graph.
  // The boundary depends on included files, so no JS AST or emit is needed.
  const cwd = path.join(root, 'webapp');
  const require = createRequire(path.join(cwd, 'package.json'));
  const manifest = require.resolve('@typescript/native/package.json');
  const compiler = path.resolve(path.dirname(manifest), require(manifest).bin.tsc);
  const listing = execFileSync(process.execPath, [compiler, '--noEmit', '--incremental', 'false', '--listFilesOnly'],
    { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const source = path.join(root, 'src');
  const files = listing.trimEnd().split(/\r?\n/)
    .map(file => path.relative(source, path.resolve(cwd, file)).split(path.sep).join('/'));
  expect(files).toEqual(expect.arrayContaining([
    '../webapp/src/main.tsx', 'shared/dto/services.ts', 'config/types.ts', 'shared/dto/internal-service.ts',
  ]));
  const implementationDirectories = ['commands', 'daemon', 'database', 'services'];
  const infrastructureContracts = new Set([
    'infrastructure/types.ts', 'infrastructure/presets/types.ts',
    'infrastructure/config-payload.ts', 'infrastructure/host-ingress-types.ts',
  ]);
  const implementation = files
    .filter(file => implementationDirectories.some(dir => file.startsWith(dir + '/')) ||
      (file.startsWith('infrastructure/') && !infrastructureContracts.has(file)) ||
      ['project/remote-placement.ts', 'project/managed-handoff.ts', 'project/native-release-handoff.ts',
        'project/preserved-migration.ts', 'project/preserved-qualification.ts',
        'orchestrator/standby-topology.ts', 'orchestrator/request-only.ts'].includes(file));
  expect(implementation).toEqual([]);
});
