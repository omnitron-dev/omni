import { runMigrationCli, type MigrationCliOptions } from '../../src/exports/migration.js';

export async function invoke(args: string[], options: Partial<MigrationCliOptions>) {
  const { argv, exitCode } = process;
  const logs: string[] = [];
  const log = (line: string) => logs.push(line);
  try {
    process.argv = [...argv.slice(0, 2), ...args];
    process.exitCode = 0;
    await runMigrationCli({
      migrationsDir: new URL('./fixtures/', import.meta.url),
      envPrefix: 'TITAN_CLI_TEST',
      defaultDatabase: 'postgres',
      logger: { info: log, warn: log, error: log },
      ...options,
    });
    return { code: Number(process.exitCode), logs: logs.join('\n') };
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
  }
}
