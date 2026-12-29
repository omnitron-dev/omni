import { EventEmitter } from 'node:events';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Service, Public } from '../../../../src/decorators/core.js';
import { TOKEN_ISSUANCE_METADATA_KEYS } from '../../../../src/netron/auth/token-issuance.js';
import { Netron } from '../../../../src/netron/netron.js';
import { HttpServer } from '../../../../src/netron/transport/http/server.js';
import { MiddlewareStage } from '../../../../src/netron/transport/http/middleware/index.js';
import { createNullLogger } from '../../../../src/types/logger.js';

const service = 'ReplyProbe@1.0.0';
const origin = 'https://client.test';
const envelope = (input: string, method = 'read') => JSON.stringify({ id: 'same-id', service, method, input });

@Service({
  name: service,
  contract: { read: { http: { responseHeaders: { 'Cache-Control': 'private, max-age=60', 'X-Probe': 'ok' } } } },
})
class ReplyProbe {
  @Public()
  read(value: string) {
    return value;
  }

  @Public({ auth: { roles: ['admin'] } })
  restricted() {
    return 'private';
  }
}

// Exercise the actual Node listener, controlling only socket events and the
// write high-water mark. No ports, buffers shared across responses, or sleeps.
class Writer extends EventEmitter {
  headers = new Map<string, string | string[]>();
  statusCode = 0;
  destroyed = false;
  writes: Buffer[] = [];
  written = Promise.withResolvers<void>();
  writableFinished = false;
  end = vi.fn(() => {
    this.writableFinished = true;
    this.emit('finish');
  });
  setHeader(name: string, value: string | string[]) { this.headers.set(name, value); }
  destroy() {
    this.destroyed = true;
    this.emit('close');
  }
  write(chunk: Buffer) {
    this.writes.push(chunk);
    this.written.resolve();
    return !this.blocked;
  }
  constructor(private readonly blocked = false) { super(); }
}

interface PostOptions {
  headers?: Record<string, string>;
  response?: Writer;
  method?: string;
  url?: string;
}

function post(server: HttpServer, input: string, options: PostOptions = {}) {
  const { headers, method, response = new Writer(), url = '/netron/invoke' } = options;
  const request = Object.assign(new EventEmitter(), {
    method: 'POST', url, headers: { host: 'localhost', 'content-type': 'application/json', ...headers },
    socket: { remoteAddress: '127.0.0.1' },
  });
  const done = server['handleNodeRequest'](request, response);
  request.emit('data', Buffer.from(envelope(input, method)));
  request.emit('end');
  return done.then(() => response);
}

const netron = new Netron(createNullLogger());
beforeAll(async () => { await netron.peer.exposeService(new ReplyProbe()); });
afterAll(async () => { await netron.stop(); });
afterEach(() => { vi.restoreAllMocks(); });

function endpoint() {
  const server = new HttpServer({ cors: true });
  server.setPeer(netron.peer);
  return server;
}

describe('Node HTTP invocation response delivery', () => {
  it('writes small JSON results without reopening their bodies and preserves CORS, headers and cookies', async () => {
    const server = endpoint();
    const body = vi.spyOn(Response.prototype, 'body', 'get');
    const plain = await post(server, 'Иван 🍂');
    expect(plain.statusCode).toBe(200);
    expect(plain.writes).toHaveLength(1);
    expect(JSON.parse(plain.writes[0]!.toString())).toMatchObject({ success: true, data: 'Иван 🍂' });
    expect(plain.headers.get('x-probe')).toBe('ok');

    const cookies = ['one=value; Path=/', 'two=other; Path=/'];
    server.globalPipeline.use(async (ctx, next) => {
      if (ctx.metadata.has('x-refuse')) throw new Error('denied by middleware');
      ctx.metadata.set(TOKEN_ISSUANCE_METADATA_KEYS.setCookies, cookies);
      await next();
    }, { name: 'probe' }, MiddlewareStage.PRE_INVOKE);
    const gated = await post(server, 'second', { headers: { origin } });
    expect(gated.headers.get('set-cookie')).toEqual(cookies);
    expect(gated.headers.get('access-control-allow-origin')).toBe(origin);
    expect(JSON.parse(gated.writes[0]!.toString())).toMatchObject({ success: true, data: 'second' });
    expect(body).not.toHaveBeenCalled();

    const etag = gated.headers.get('etag');
    expect(etag).toBeTruthy();
    const cached = await post(server, 'second', { headers: { origin, 'if-none-match': String(etag) } });
    expect(cached.statusCode).toBe(304);
    expect(cached.writes).toHaveLength(0);
    expect(cached.end).toHaveBeenCalledOnce();
    const refused = await post(server, 'secret', { headers: { 'x-refuse': 'yes' } });
    expect(refused.statusCode).toBeGreaterThanOrEqual(400);
    expect(JSON.parse(refused.writes[0]!.toString()).success).toBe(false);
    expect(refused.headers.has('set-cookie')).toBe(false);
  });

  it('keeps method authorization ahead of every response, even with the same request id', async () => {
    const server = endpoint();
    expect((await post(server, 'ok')).statusCode).toBe(200);
    const denied = await post(server, 'ignored', { method: 'restricted' });
    expect(denied.statusCode).toBe(401);
    const body = JSON.parse(Buffer.concat(denied.writes).toString());
    expect(body.success).toBe(false);
    expect(body.data).toBeUndefined();
  });

  it('keeps concurrent responses separate, including a reusable Fetch response and large Node payload', async () => {
    const server = endpoint();
    const large = 'X'.repeat(8192);
    const [a, b, web, big] = await Promise.all([
      post(server, 'first'), post(server, 'second', { headers: { origin } }),
      server.handleRequest(new Request('http://localhost/netron/invoke', { method: 'POST', body: envelope('web') })),
      post(server, large),
    ]);
    expect(JSON.parse(a.writes[0]!.toString()).data).toBe('first');
    expect(JSON.parse(b.writes[0]!.toString()).data).toBe('second');
    expect(JSON.parse(Buffer.concat(big.writes).toString()).data).toBe(large);
    expect(web.bodyUsed).toBe(false);
    expect(await web.clone().json()).toMatchObject({ data: 'web' });
    expect(await web.json()).toMatchObject({ data: 'web' });
  });

  it('keeps a completed response live on ordinary close and removes its listeners', async () => {
    let signal!: AbortSignal;
    const server = new HttpServer({ customRoutes: [async request => {
      signal = request.signal;
      return new Response(null);
    }] });
    const writer = await post(server, 'ok', { url: '/completed' });
    expect(writer.eventNames()).toEqual([]);
    writer.emit('close');
    expect(signal.aborted).toBe(false);
  });

  it('skips dispatch when the peer leaves after upload but before routing', async () => {
    const route = vi.fn(async () => new Response('late'));
    const server = new HttpServer({ customRoutes: [route] });
    const writer = new Writer();
    const done = post(server, 'late', { response: writer, url: '/pending' });
    writer.destroy();
    await done;
    expect(route).not.toHaveBeenCalled();
    expect(writer.writes).toHaveLength(0);
    expect(writer.end).not.toHaveBeenCalled();
  });

  it.each(['drain', 'close', 'error'])('waits for %s under backpressure and releases every listener', async event => {
    const writer = new Writer(true);
    const done = post(endpoint(), 'small', { response: writer });
    await writer.written.promise;
    expect(writer.end).not.toHaveBeenCalled();
    expect(writer.listenerCount('drain')).toBe(1);
    if (event === 'close') writer.destroy();
    else writer.emit(event, new Error('client left'));
    await done;
    expect(writer.end).toHaveBeenCalledTimes(event === 'drain' ? 1 : 0);
    expect(writer.destroyed).toBe(event !== 'drain');
    expect(writer.eventNames()).toEqual([]);
  });

  it('leaves a custom response streaming, cancelling its producer when a blocked client leaves', async () => {
    const cancel = vi.fn();
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      controller.enqueue(new Uint8Array([1]));
    });
    let signal!: AbortSignal;
    const server = new HttpServer({
      customRoutes: [async request => {
        signal = request.signal;
        return new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }));
      }],
    });
    const writer = new Writer(true);
    const done = post(server, 'custom', { response: writer, url: '/custom' });
    await writer.written.promise;
    expect(pull).toHaveBeenCalledOnce();
    writer.destroy();
    await done;
    expect(pull).toHaveBeenCalledOnce();
    expect(signal.aborted).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
    expect(writer.end).not.toHaveBeenCalled();
    expect(writer.eventNames()).toEqual([]);
  });
});
