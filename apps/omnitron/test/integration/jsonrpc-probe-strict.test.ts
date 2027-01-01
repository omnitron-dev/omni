import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';

import { resolveServiceRequirement } from '../../src/infrastructure/service-resolver.js';

const env = { PATH: process.env['PATH'], LC_ALL: 'C', NO_PROXY: '*', CURL_HOME: '/nonexistent' };
const tools = spawnSync('timeout', ['--version'], { env, encoding: 'utf8' }).stdout?.includes('GNU coreutils') &&
  spawnSync('curl', ['-q', '--version'], { env }).status === 0 && spawnSync('jq', ['--version'], { env }).status === 0;
const good = '{"jsonrpc":"2.0","id":"health","result":{"nested":[1,false,{"id":3}]}}';

// A live group, even with no process leader, must never be mistaken for an empty one.
function present(id: number) {
  try { return process.kill(id, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return true;
    throw error;
  }
}

async function fixture(run: (check: (reply: string, mode?: 'stall' | 'interrupt' | 'partial' | 'redirect') => Promise<boolean>) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'strict-probe-'));
  const server = createServer();
  try {
    const file = path.join(dir, 'health.netrc');
    await fs.writeFile(file, 'machine localhost login fixture-only password synthetic-value\n', { mode: 0o600 });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Missing private listener');
    const command = (timeout: string) => resolveServiceRequirement('fixture', {
      ports: { rpc: address.port }, env: {},
      docker: { image: 'fixture', volumes: { probe: { source: dir, target: dir, readonly: true } } },
      healthCheck: { type: 'jsonrpc', timeout, target: 'ready',
        jsonrpc: { port: 'rpc', method: 'ready', boundedProbe: true, requireResult: true, resultProfile: 'strict-v1',
          probeNetrcAuth: 'digest', probeNetrcFile: file } },
    })!.healthCheck!.test[1]!;
    expect(() => command('999ms')).toThrow(/timeout/);
    const probe = command('5s');
    expect(probe.includes('--netrc-file') && probe.includes(file) && probe.includes('--digest')).toBe(true);
    expect(/synthetic-value|fixture-only/.test(probe)).toBe(false);
    expect(probe).toContain('timeout --signal=KILL 4 ');
    expect(probe).toContain('--max-time 3.5 ');
    await run(async (reply, mode) => {
      const blocked = mode === 'stall' || mode === 'interrupt';
      if (blocked) {
        // exec keeps the monitor PID equal to its process group. Exercise the
        // installed GNU utility even when the outer shell disappears first.
        await fs.writeFile(path.join(dir, 'timeout'),
          '#!/bin/sh\necho $$ > monitor\nreal=$(PATH="$TOOLS" command -v timeout)\nexec "$real" "$@"\n', { mode: 0o700 });
        await fs.writeFile(path.join(dir, 'jq'),
          '#!/bin/sh\necho $$ > parser\nexec sleep 12\n', { mode: 0o700 });
      }
      const start = performance.now();
      const child = spawn('/bin/sh', ['-c', probe], {
        env: { ...env, ...(blocked && { PATH: dir + ':' + env.PATH, TOOLS: env.PATH }) },
        cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
      });
      let challenges = 0, requests = 0, output = 0, valid = true;
      for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk.length; });
      server.on('request', (request, response) => {
        request.setEncoding('utf8');
        let data = '';
        request.on('data', chunk => { data += chunk; });
        request.on('end', () => {
          if (!request.headers.authorization) {
            challenges++;
            response.writeHead(401, { 'WWW-Authenticate': 'Digest realm="sample", nonce="fixture", algorithm=MD5, qop="auth"' });
            response.end();
            return;
          }
          requests++;
          valid &&= request.headers.authorization.startsWith('Digest ') && request.url === '/json_rpc' &&
            data === '{"jsonrpc":"2.0","id":"health","method":"ready"}';
          response.writeHead(mode === 'redirect' ? 302 : 200, {
            'Content-Length': Buffer.byteLength(reply) + Number(mode === 'partial'), Connection: 'close',
          });
          response.end(reply);
        });
      });
      try {
        const closed = once(child, 'close');
        if (mode === 'interrupt') {
          const parserStarted = () => fs.readFile(path.join(dir, 'parser'), 'utf8').catch(() => '');
          while ((!requests || !Number(await parserStarted())) && performance.now() - start < 3000) await pause(10);
          expect(requests).toBe(1);
          expect(Number(await parserStarted())).toBeGreaterThan(1);
          expect(child.kill('SIGKILL')).toBe(true);
        }
        const [code, signal] = await closed;
        expect(signal).toBe(mode === 'interrupt' ? 'SIGKILL' : null);
        if (blocked) {
          const monitor = Number(await fs.readFile(path.join(dir, 'monitor'), 'utf8'));
          const parser = Number(await fs.readFile(path.join(dir, 'parser'), 'utf8'));
          expect(Number.isSafeInteger(monitor) && monitor > 1 && Number.isSafeInteger(parser) && parser > 1).toBe(true);
          while ((present(-monitor) || present(parser)) && performance.now() - start < 5000) await pause(10);
          expect(present(-monitor) || present(parser)).toBe(false);
        }
        expect(performance.now() - start).toBeLessThan(5000);
        expect({ valid, challenges, requests, output }).toEqual({ valid: true, challenges: 1, requests: 1, output: 0 });
        return code === 0;
      } finally {
        server.removeAllListeners('request');
        server.closeAllConnections();
      }
    });
  } finally {
    server.closeAllConnections();
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!tools)('strict-v1 JSON-RPC probes', () => {
  it('validates the original event stream before duplicate fields can be merged', async () => {
    await fixture(async check => {
      for (const value of ['false', '0', '[]', '{}', '[{"key":2,"id":1}]', '{"nested":[true,null,{}]}']) {
        expect(await check('{"jsonrpc":"2.0","id":"health","result":' + value + '}')).toBe(true);
      }
      for (const extra of ['"id":"other"', '"i\\u0064":"health"', '"jsonrpc":"1.0"', '"result":0',
        '"result":{"other":1}', '"result":[]', '"res\\u0075lt":[1,2]', '"error":null', '"error":{},"error":false']) {
        expect(await check('{' + extra + ',' + good.slice(1))).toBe(false);
      }
      for (const bad of ['[]', '{}', '', 'invalid', good + '\n' + good, good + '\n200\n0', good + ' '.repeat(65536),
        good.replace('"health"', '"other"'), good.replace('"2.0"', '"1.0"'), good.replace('[1,', '[NaN,'),
        '{"jsonrpc":"2.0","id":"health","result":null}', '{"jsonrpc":"2.0","id":"health"}']) {
        expect(await check(bad)).toBe(false);
      }
      expect(await check(good, 'partial')).toBe(false);
      expect(await check(good, 'redirect')).toBe(false);
    });
  });
  it.each(['stall', 'interrupt'] as const)('ends a stalled parser group before the outer deadline after %s', async mode => {
    await fixture(async check => { expect(await check(good, mode)).toBe(false); });
  });
});
