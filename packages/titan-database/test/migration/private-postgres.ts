import { execFile } from 'node:child_process';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** One disposable cluster per fixture. Never resolve an ambient database URL
 * or contact an existing service. Always call stop, even after a failed start. */
export function privatePostgres(bin: string) {
  let socket: string | undefined;
  let issued = false;
  return {
    async start({ user = 'postgres', port = 5432 } = {}) {
      if (socket || !isAbsolute(bin) || !isAbsolute(tmpdir())) throw Error('Expected a fresh private PostgreSQL fixture');
      if (!/^[a-z_][a-z0-9_]*$/.test(user) || !Number.isInteger(port) || port < 1 || port > 65535)
        throw Error('Invalid private PostgreSQL fixture identity');
      socket = await mkdtemp(join(tmpdir(), 'titan-pg-'));
      const data = join(socket, 'data');
      await run(join(bin, 'initdb'), ['-D', data, '-U', user, '--no-locale', '--encoding=UTF8',
        '--auth-local=trust', '--auth-host=reject', '--no-sync']);
      await appendFile(join(data, 'postgresql.conf'), [
        '', "listen_addresses = ''", "unix_socket_directories = '" + socket.replaceAll("'", "''") + "'",
        'unix_socket_permissions = 0700', 'port = ' + port, "shared_buffers = '8MB'", 'max_connections = 12', '',
      ].join('\n'));
      issued = true;
      await run(join(bin, 'pg_ctl'), ['-D', data, '-l', join(socket, 'log'), '-w', 'start']);
      return { host: socket, port, user, database: 'postgres', ssl: false };
    },
    async stop() {
      if (!socket) return;
      // pg-pool can resolve end() while idle clients are still closing their
      // sockets. Let them disconnect before shutting down the private cluster.
      // A leaked connection fails the fixture and keeps its data for diagnosis.
      if (issued) await run(join(bin, 'pg_ctl'), ['-D', join(socket, 'data'), '-m', 'smart', '-w', '-t', '10', 'stop']);
      await rm(socket, { recursive: true, force: true });
      socket = undefined;
      issued = false;
    },
  };
}
