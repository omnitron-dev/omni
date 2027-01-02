import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { RuntimeInternalGroupObservation } from './context.js';

const groupName = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,62}$/);
const name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const port = z.int().min(1).max(65535);
const container = z.strictObject({
  id: digest, name, imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  status: z.literal('running'), startedAt: z.iso.datetime({ offset: true }),
  volumes: z.array(z.strictObject({ name, target: z.string().regex(/^\/[^:\0\r\n]*$/), readonly: z.boolean() })),
  ports: z.array(z.strictObject({ host: port, container: port, bindHost: z.literal('127.0.0.1') })),
});
const reply = z.strictObject({
  type: z.literal('omnitron:internal-services'), requestId: z.string(), ok: z.literal(true),
  observation: z.strictObject({
    project: name, stack: name, consumer: z.strictObject({ releaseId: name, manifestSha256: digest, app: name }),
    workersReady: z.boolean(), observedAt: z.iso.datetime({ precision: 3 }),
    observation: z.strictObject({ group: groupName, networkId: digest, containers: z.array(container).min(1) }),
  }),
});

interface ParentChannel {
  connected: boolean;
  send?(message: { type: string; requestId: string }, callback: (error: Error | null) => void): boolean;
  on(event: 'message' | 'disconnect', listener: (message: unknown) => void): unknown;
  off(event: 'message' | 'disconnect', listener: (message: unknown) => void): unknown;
}

const pending = new WeakSet<ParentChannel>();
const timeout = 12_000;
const unconfirmed = () => Error('Internal service group was not confirmed');

function confirmed(message: unknown, consumer: RuntimeInternalGroupObservation['consumer'], group: string, issued: number) {
  const parsed = reply.safeParse(message);
  if (!parsed.success) return undefined;
  const value = parsed.data.observation;
  const { containers } = value.observation;
  const at = Date.parse(value.observedAt);
  if (at < issued || at > Date.now() || value.observation.group !== group ||
      value.consumer.app !== consumer.app || value.consumer.releaseId !== consumer.releaseId ||
      value.consumer.manifestSha256 !== consumer.manifestSha256 ||
      new Set(containers.map(c => c.id)).size !== containers.length ||
      new Set(containers.map(c => c.name)).size !== containers.length) return undefined;
  return value;
}

/** The parent chooses the scope from the fork it owns. Neither the group nor
 * the caller's release identity is a selector sent over the channel. */
export function internalGroupObserver(
  consumer: RuntimeInternalGroupObservation['consumer'], signal: AbortSignal, channel: ParentChannel = process,
) {
  return async (group: string): Promise<RuntimeInternalGroupObservation> => {
    if (!groupName.safeParse(group).success || signal.aborted || pending.has(channel) ||
        !channel.connected || !channel.send) throw unconfirmed();
    const requestId = randomBytes(16).toString('hex');
    const issued = Date.now();
    const deadline = performance.now() + timeout;
    pending.add(channel);
    try {
      return await new Promise<RuntimeInternalGroupObservation>((resolve, reject) => {
        const timer = setTimeout(fail, timeout);
        function finish(value?: RuntimeInternalGroupObservation) {
          clearTimeout(timer);
          channel.off('message', receive);
          channel.off('disconnect', fail);
          signal.removeEventListener('abort', fail);
          if (value) resolve(value);
          else reject(unconfirmed());
        }
        function fail() { finish(); }
        function receive(message: unknown) {
          if (!message || typeof message !== 'object' || !('requestId' in message) || message.requestId !== requestId) return;
          const value = confirmed(message, consumer, group, issued);
          if (!channel.connected || signal.aborted || performance.now() >= deadline) fail();
          else finish(value);
        }
        channel.on('message', receive);
        channel.on('disconnect', fail);
        signal.addEventListener('abort', fail, { once: true });
        try {
          channel.send!({ type: 'omnitron:observe-internal-services', requestId }, error => { if (error) fail(); });
        } catch { fail(); }
      });
    } finally {
      pending.delete(channel);
    }
  };
}
