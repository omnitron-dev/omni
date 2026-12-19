import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketTransport } from '@omnitron-dev/titan/netron/transport/websocket';
import { afterEach, expect, it } from 'vitest';
import { verifyGatewayWebSocket } from '../../src/infrastructure/gateway-websocket.js';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function fixture(reply: (accept: string) => string | undefined) {
  const requests: IncomingMessage[] = [];
  const sockets = new Set<Duplex>();
  const server = createServer();
  server.on('upgrade', (request, socket) => {
    requests.push(request);
    sockets.add(socket);
    const key = request.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    const response = reply(accept);
    if (response !== undefined) socket.end(response, 'latin1');
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing WebSocket test port');
  return { port: address.port, requests };
}

function upgraded(accept: string) {
  return 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n';
}

it('opens the installed Netron WebSocket transport on its declared path', async () => {
  const transport = new WebSocketTransport();
  const server = await transport.createServer({ host: '127.0.0.1', port: 0, pathPrefix: '/ws' });
  cleanup.push(() => server.close());
  if (!server.port) throw Error('Missing Netron test port');
  await verifyGatewayWebSocket(server.port, '/ws');
});

it('sends a new challenge without a token, cookie, protocol, query or extension', async () => {
  const { requests, port } = await fixture(upgraded);
  await verifyGatewayWebSocket(port, '/ws');
  await verifyGatewayWebSocket(port, '/ws');
  expect(requests).toHaveLength(2);
  for (const request of requests) {
    expect(request.method).toBe('GET');
    expect(request.url).toBe('/ws');
    expect(request.headers).toEqual({
      host: '127.0.0.1:' + port, connection: 'Upgrade', upgrade: 'websocket',
      'sec-websocket-version': '13', 'sec-websocket-key': expect.stringMatching(/^[A-Za-z0-9+/]{22}==$/),
    });
  }
  expect(requests[0]!.headers['sec-websocket-key']).not.toBe(requests[1]!.headers['sec-websocket-key']);
});

it.each([
  ['ordinary HTTP', 'HTTP/1.1 200 OK\r\n\r\n'],
  ['redirect', 'HTTP/1.1 307 Temporary Redirect\r\nLocation: /other\r\n\r\n'],
  ['unrelated response', upgraded('stale')],
  ['wrong upgrade', upgraded('ACCEPT').replace('websocket', 'other')],
  ['wrong connection', upgraded('ACCEPT').replace('Connection: Upgrade', 'Connection: close')],
  ['duplicate accept', upgraded('ACCEPT\r\nSec-WebSocket-Accept: ACCEPT')],
  ['duplicate upgrade', upgraded('ACCEPT\r\nUpgrade: websocket')],
  ['duplicate connection', upgraded('ACCEPT\r\nConnection: Upgrade')],
  ['unexpected message framing', upgraded('ACCEPT\r\nContent-Length: 0')],
  ['unsolicited protocol', upgraded('ACCEPT\r\nSec-WebSocket-Protocol: extra')],
  ['unsolicited extension', upgraded('ACCEPT\r\nSec-WebSocket-Extensions: permessage-deflate')],
  ['immediate close', upgraded('ACCEPT') + '\x88\x02\x0f\xa0'],
])('refuses %s without following a redirect or retrying', async (_name, response) => {
  const { port, requests } = await fixture(accept => response.replaceAll('ACCEPT', accept));
  await expect(verifyGatewayWebSocket(port, '/ws')).rejects.toThrow();
  expect(requests).toHaveLength(1);
});

it('does not issue a request for invalid coordinates or an expired operation', async () => {
  const { requests, port } = await fixture(upgraded);
  for (const path of ['', '//example.org/path', 'ws://localhost/ws', '/ws?t=1', '/ws#id', '/ws\r\nExtra: x', '/../ws', '/%2Fws'])
    await expect(verifyGatewayWebSocket(port, path)).rejects.toThrow('listener');
  for (const bad of [0, -1, NaN, 3.5, 65536])
    await expect(verifyGatewayWebSocket(bad, '/ws')).rejects.toThrow('listener');
  await expect(verifyGatewayWebSocket(port, '/ws', AbortSignal.abort())).rejects.toThrow();
  expect(requests).toHaveLength(0);
});

it('cancels an in-flight upgrade and bounds the wait even without caller cancellation', async () => {
  const cancellation = new AbortController();
  const { requests, port } = await fixture(() => {
    cancellation.abort();
    return undefined;
  });
  await expect(verifyGatewayWebSocket(port, '/ws', cancellation.signal)).rejects.toThrow();
  await expect(verifyGatewayWebSocket(port, '/ws')).rejects.toThrow();
  expect(requests).toHaveLength(2);
}, 6000);
