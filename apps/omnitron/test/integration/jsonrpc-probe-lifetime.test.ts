import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';

import { resolveServiceRequirement } from '../../src/infrastructure/service-resolver.js';

const env = { PATH: process.env['PATH'], LC_ALL: 'C', NO_PROXY: '*', CURL_HOME: '/nonexistent' };
const supported = process.platform !== 'win32' && spawnSync('curl', ['-q', '--version'], { env }).status === 0;

// Each shell runs in its own process group. Checking its leader alone would
// miss an orphaned curl after the runtime terminates the shell.
function signalGroup(pid: number, signal: 0 | 'SIGKILL'): boolean {
  try {
    return process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

describe.skipIf(!supported)('bounded JSON-RPC container health check', () => {
  it.each([
    { reply: 'stall', code: 28, signal: null },
    { reply: 'interrupt', code: null, signal: 'SIGKILL' },
    { reply: 200, code: 0, signal: null },
    { reply: 403, code: 22, signal: null },
  ] as const)('leaves no output or process after $reply', async ({ reply, code, signal }) => {
    const requests: unknown[] = [];
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected an ephemeral loopback port');
      const probe = resolveServiceRequirement('fixture', {
        ports: { rpc: address.port },
        env: {},
        docker: { image: 'fixture' },
        healthCheck: {
          type: 'jsonrpc',
          target: 'get_info',
          timeout: '3s',
          jsonrpc: { port: 'rpc', method: 'get_info', boundedProbe: true },
        },
      })?.healthCheck;
      expect(probe?.timeout).toBe('3s');
      expect(probe?.test[0]).toBe('CMD-SHELL');
      const command = probe?.test[1];
      if (!command) throw new Error('Missing health command');

      const started = performance.now();
      const child = spawn('/bin/sh', ['-c', command], { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const output: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => output.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => output.push(chunk));
      server.on('request', (request, response) => {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', (chunk: string) => {
          body += chunk;
        });
        request.on('end', () => {
          requests.push([request.method, request.url, request.headers['content-type'], body]);
          if (reply === 'interrupt') child.kill('SIGKILL');
          if (typeof reply === 'number') {
            response.writeHead(reply, { 'Content-Type': 'application/json' });
            response.end('{"jsonrpc":"2.0","id":"health","result":"must stay out of the logs"}');
          }
        });
      });

      // 'close' can lag 'exit' if a surviving child holds the output pipes.
      // Check at exit, then drain both streams before checking their contents.
      const pid = child.pid;
      let survivor = true;
      child.once('exit', () => {
        if (pid) survivor = signalGroup(pid, 0);
      });
      const cleanup = () => {
        if (pid && survivor) signalGroup(pid, 'SIGKILL');
      };
      // Only rescue a broken probe. curl has to beat the outer 3s deadline.
      const watchdog = setTimeout(cleanup, 4500);
      try {
        const result = await once(child, 'close');
        const elapsed = performance.now() - started;
        expect(result).toEqual([code, signal]);
        expect(elapsed).toBeLessThan(3000);
        expect(requests).toEqual([
          ['POST', '/json_rpc', 'application/json', '{"jsonrpc":"2.0","id":"health","method":"get_info"}'],
        ]);
        expect(Buffer.concat(output).length).toBe(0);
        expect(survivor).toBe(false);
      } finally {
        clearTimeout(watchdog);
        cleanup();
      }
    } finally {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
  });
});
