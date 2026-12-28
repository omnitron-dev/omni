import { afterEach, describe, expect, it } from 'vitest';
import { Netron } from '../../../../src/netron/netron.js';
import { HttpTransport } from '../../../../src/netron/transport/http/index.js';
import { HttpConnection } from '../../../../src/netron/transport/http/connection.js';
import { HttpTransportClient } from '../../../../src/netron/transport/http/client.js';
import { HttpTransportClient as BrowserClient } from '../../../../../netron-browser/src/transport/http/client.js';
import { QueryBuilder } from '../../../../src/netron/transport/http/fluent-interface/query-builder.js';
import { RetryManager } from '../../../../src/netron/transport/http/fluent-interface/retry-manager.js';
import { Public, Service } from '../../../../src/decorators/core.js';
import { TitanError } from '../../../../src/errors/index.js';
import { createMockLogger } from '../../test-utils.js';

@Service('ErrorRoundtrip@1.0.0')
class ErrorRoundtrip {
  readonly entries: number[] = [];

  @Public()
  async append({ value }: { value: number }): Promise<never> {
    this.entries.push(value);
    throw new TitanError({ code: 429, message: 'Quota reached after append' });
  }

  @Public()
  async refuse({ code }: { code: number }): Promise<never> {
    throw new TitanError({ code, message: 'Access refused', details: { permission: 'sessions.resolve' },
      requestId: 'request-roundtrip', correlationId: 'correlation-roundtrip' });
  }
}

describe('HTTP error semantics across public client paths', () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

  async function startServer() {
    const logger = createMockLogger();
    const server = new Netron(logger);
    server.registerTransport('http', () => new HttpTransport());
    server.registerTransportServer('http', { name: 'http', options: { host: '127.0.0.1', port: 0 } });
    cleanup.push(() => server.stop());
    await server.start();
    const handler = new ErrorRoundtrip();
    await server.peer.exposeService(handler);
    const url = `http://127.0.0.1:${server.transportServers.get('http')!.port}`;
    return { logger, url, handler };
  }

  it.each([['Titan', HttpTransportClient], ['Browser', BrowserClient]] as const)(
    '%s returns a handler 429 without replaying an append', async (_, Client) => {
      const { handler, url } = await startServer();
      const client = new Client(url);
      cleanup.push(() => client.close());
      const query = new QueryBuilder(client, 'ErrorRoundtrip@1.0.0', undefined, new RetryManager())
        .method('append').input({ value: 7 })
        .retry({ attempts: 2, initialDelay: 1, jitter: 0 });
      await expect(query.execute()).rejects.toMatchObject({ responseStatus: 429, message: 'Quota reached after append' });
      expect(handler.entries).toEqual([7]);
    }
  );

  it.each(['peer', 'connection', 'hints'] as const)('%s preserves refusal codes instead of reporting a server failure', async mode => {
    const { logger, url } = await startServer();
    let invoke: (code: number) => Promise<unknown>;
    if (mode === 'peer') {
      const client = new Netron(logger);
      client.registerTransport('http', () => new HttpTransport());
      cleanup.push(() => client.stop());
      const peer = await client.connect(url);
      const service = await peer.queryInterface<ErrorRoundtrip>('ErrorRoundtrip@1.0.0');
      invoke = code => service.refuse({ code });
    } else if (mode === 'connection') {
      const connection = new HttpConnection(url);
      cleanup.push(() => connection.close());
      const service = await connection.queryInterface<ErrorRoundtrip>('ErrorRoundtrip@1.0.0');
      invoke = code => service.refuse({ code });
    } else {
      const client = new HttpTransportClient(url);
      cleanup.push(() => client.close());
      invoke = code => client.invoke('ErrorRoundtrip', 'refuse', [{ code }], { hints: { timeout: 5000 } });
    }
    for (const code of [401, 403, 409, 429, 503]) {
      await expect(invoke(code)).rejects.toMatchObject({ code, httpStatus: code, message: 'Access refused',
        details: { permission: 'sessions.resolve' }, requestId: 'request-roundtrip', correlationId: 'correlation-roundtrip' });
    }
  });
});
