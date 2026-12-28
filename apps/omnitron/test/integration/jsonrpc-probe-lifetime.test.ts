import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';

import { resolveServiceRequirement } from '../../src/infrastructure/service-resolver.js';
import { syncProbeNetrc } from '../../src/commands/probe-netrc.js';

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
  it('picks up a rotated localhost account through the same directory and command', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'probe-loopback-'));
    let password = 'sample-first';
    const server = createServer((request, response) => {
      request.resume();
      const expected = 'Basic ' + Buffer.from('fixture:' + password).toString('base64');
      response.writeHead(request.headers.authorization === expected ? 200 : 401);
      response.end();
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw Error('Expected a loopback port');
      const update = () => syncProbeNetrc(home, 'rpc', async () => JSON.stringify({ user: 'fixture', password }));
      const dir = await update();
      const command = resolveServiceRequirement('sample', {
        ports: { rpc: address.port }, env: {},
        docker: { image: 'fixture', volumes: { probe: { source: dir, target: dir, readonly: true } } },
        healthCheck: { type: 'jsonrpc', timeout: '3s', target: 'ready',
          jsonrpc: { port: 'rpc', method: 'ready', boundedProbe: true,
            probeNetrcAuth: 'basic', probeNetrcFile: path.join(dir, 'health.netrc') } },
      })!.healthCheck!.test[1]!;
      const run = async () => {
        expect(command).not.toContain(password);
        const child = spawn('/bin/sh', ['-c', command], { env });
        const output: Buffer[] = [];
        for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => output.push(chunk));
        const [code] = await once(child, 'close');
        expect(Buffer.concat(output)).toHaveLength(0);
        return code;
      };
      expect(await run()).toBe(0);
      password = 'sample-next';
      expect(await run()).toBe(22);
      await update();
      expect(await run()).toBe(0);
    } finally {
      server.closeAllConnections();
      server.close();
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it.skipIf(spawnSync('jq', ['--version'], { env }).status !== 0)(
    'validates both transport completion and a single matching JSON-RPC reply without logging responses', async () => {
      const good = { jsonrpc: '2.0', id: 'health', result: { sample: 'private' } };
      const body = JSON.stringify(good);
      const cases: [string, boolean, number?, boolean?][] = [
        [body, true], [JSON.stringify({ ...good, result: false }), true],
        [JSON.stringify({ ...good, result: 0 }), true], [JSON.stringify({ ...good, result: null }), false],
        [JSON.stringify({ ...good, error: { code: 1 } }), false],
        [JSON.stringify({ jsonrpc: '2.0', id: 'health', error: { code: -1 } }), false],
        [JSON.stringify({ ...good, id: 'other' }), false], [JSON.stringify({ ...good, jsonrpc: '1.0' }), false],
        ['{}', false], ['private', false], ['', false], [body + '\n' + body, false],
        ['{"jsonrpc":"2.0","id":"health","result":NaN}', false],
        ['{"jsonrpc":"2.0","id":"health","result":{"nested":[Infinity]}}', false],
        [body, false, 200, true], [body, false, 302], [body, false, 500], [body + ' '.repeat(65536), false],
      ];
      let reply = cases[0]!;
      const server = createServer((request, response) => {
        request.resume();
        const [data, , code = 200, partial] = reply;
        response.writeHead(code, { 'Content-Length': Buffer.byteLength(data) + Number(!!partial), Connection: 'close' });
        response.end(data);
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const address = server.address();
        if (!address || typeof address === 'string') throw Error('Expected a loopback port');
        const command = resolveServiceRequirement('fixture', {
          ports: { rpc: address.port }, env: {}, docker: { image: 'fixture' },
          healthCheck: { type: 'jsonrpc', timeout: '3s', target: 'ready',
            jsonrpc: { port: 'rpc', method: 'ready', boundedProbe: true, requireResult: true } },
        })!.healthCheck!.test[1]!;
        for (const row of cases) {
          reply = row;
          const child = spawn('/bin/sh', ['-c', command], { env });
          const output: Buffer[] = [];
          for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => output.push(chunk));
          const [code] = await once(child, 'close');
          expect(code === 0, 'case ' + cases.indexOf(row)).toBe(row[1]);
          expect(Buffer.concat(output).length).toBe(0);
        }
      } finally {
        server.closeAllConnections();
        server.close();
      }
    }, 15_000);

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
