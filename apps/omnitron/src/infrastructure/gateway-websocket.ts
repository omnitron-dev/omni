import { createHash, randomBytes } from 'node:crypto';
import { get } from 'node:http';

const guid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Probe only the transport on a previously PID-verified loopback socket.
 * The path comes from the admitted bootstrap. A successful Upgrade does
 * not establish a Netron session or authorize an application operation. */
export async function verifyGatewayWebSocket(port: number, path: string, signal?: AbortSignal): Promise<void> {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || typeof path !== 'string' ||
      path.length > 1024 || !/^\/[A-Za-z0-9_./~-]*$/.test(path) || path.includes('//') ||
      path.split('/').some(segment => segment === '.' || segment === '..'))
    throw Error('Invalid gateway WebSocket listener');
  const timeout = AbortSignal.timeout(3000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  deadline.throwIfAborted();
  const key = randomBytes(16).toString('base64');
  // RFC 6455 section 4.2.2 specifies SHA-1 over the encoded key and GUID.
  const accept = createHash('sha1').update(key + guid, 'ascii').digest('base64');
  await new Promise<void>((resolve, reject) => {
    const invalid = () => reject(Error('Invalid gateway WebSocket upgrade'));
    const request = get({
      host: '127.0.0.1', family: 4, port, path, agent: false, signal: deadline, maxHeaderSize: 8192,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key },
    });
    request.on('error', reject);
    request.once('response', response => {
      response.destroy();
      invalid();
    });
    request.once('upgrade', (response, socket, head) => {
      socket.destroy();
      const headers = response.headersDistinct;
      // Netron can reject a path immediately after Upgrade with a Close frame.
      if (deadline.aborted || response.httpVersion !== '1.1' || response.statusCode !== 101 ||
          headers['connection']?.length !== 1 || headers['connection'][0]?.toLowerCase() !== 'upgrade' ||
          headers['upgrade']?.length !== 1 || headers['upgrade'][0]?.toLowerCase() !== 'websocket' ||
          headers['sec-websocket-accept']?.length !== 1 || headers['sec-websocket-accept'][0] !== accept ||
          headers['sec-websocket-protocol'] || headers['sec-websocket-extensions'] ||
          headers['content-length'] || headers['transfer-encoding'] ||
          (head.length && (head[0]! & 0x0f) === 8)) invalid();
      else resolve();
    });
  });
}
