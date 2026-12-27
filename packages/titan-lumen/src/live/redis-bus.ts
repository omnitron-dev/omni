import { DIGEST, liveEditChannels, UUID } from './channels.js';
import { validRead } from './inbox-receipts.js';
import type { LiveEditBus, LiveEditSignal, LiveSelectionSignal } from '../types.js';

// Structural slices of Titan Redis and Titan Events. File-only and single-host
// installations need neither Redis nor a second EventBus implementation.
interface Subscriber {
  readonly status: string;
  on(event: 'message', listener: (channel: string, value: string) => void): unknown;
  on(event: 'error' | 'ready' | 'close' | 'end', listener: () => void): unknown;
  off(event: 'message', listener: (channel: string, value: string) => void): unknown;
  off(event: 'error' | 'ready' | 'close' | 'end', listener: () => void): unknown;
  disconnect(): void;
}

export interface RedisLiveEditBusOptions<Client extends Subscriber> {
  corpusId: string;
  /** The existing Titan Redis namespace, not a new connection URL. */
  namespace?: string;
  redis: {
    createSubscriber(namespace?: string): Client;
    subscribeClient(client: Client, channels: string[]): Promise<void>;
    unsubscribeClient(client: Client, channels: string[]): Promise<void>;
    publish(channel: string, message: unknown, namespace?: string): Promise<number>;
  };
  /** One local Titan EventBusService per host. */
  events: LiveEditBus;
}

export interface RedisLiveEditBus extends LiveEditBus {
  readonly available: boolean;
  close(): Promise<void>;
}

type Signal = LiveEditSignal | LiveSelectionSignal;

function belongsTo(channel: string, names: ReturnType<typeof liveEditChannels>, data: Signal): boolean {
  if (!data || typeof data.origin !== 'string' || !UUID.test(data.origin)) return false;
  if (data.document !== undefined && (typeof data.document !== 'string' || !DIGEST.test(data.document))) return false;
  if (data.type === 'denied')
    return channel === names.edits && typeof data.author === 'string' && DIGEST.test(data.author);
  if (data.type === 'inbox-read') return channel === names.edits && validRead(data);
  if (data.type === 'routes') return channel === names.edits && data.document === undefined &&
    typeof data.receipt === 'string' && DIGEST.test(data.receipt);
  if (!data.document) return false;
  if (data.type === 'notifications')
    return channel === names.edits && typeof data.author === 'string' && DIGEST.test(data.author);
  if (data.type === 'changed' || data.type === 'discussions' || data.type === 'suggestions' || data.type === 'workflow') return channel === names.edits;
  return (data.type === 'snapshot' || data.type === 'join') &&
    data.corpus === names.corpus && channel === names.presence;
}

/** A Redis subscriber carries only the two private channels of its corpus.
 * The publisher is the host's normal command connection. Redis ingress flows
 * into Titan Events exactly once and is never bridged back to the publisher. */
export async function createRedisLiveEditBus<Client extends Subscriber>(
  { redis, events, corpusId, namespace }: RedisLiveEditBusOptions<Client>,
): Promise<RedisLiveEditBus> {
  const names = liveEditChannels(corpusId);
  const channels = [names.edits, names.presence];
  const subscriber = redis.createSubscriber(namespace);
  const watchers = new Set<(active: boolean) => void>();
  const listeners = new Set<{ unsubscribe(): void }>();
  let available = false;
  let closing: Promise<void> | undefined;
  let generation = 0;
  const transition = (active: boolean) => {
    if (available === active) return;
    available = active;
    for (const handler of watchers) handler(active);
  };
  const offline = () => { generation++; transition(false); };
  const error = () => { if (subscriber.status !== 'ready') offline(); };
  const message = (channel: string, raw: string) => {
    // The largest snapshot consists of 1,024 bounded ASCII positions.
    if (!available || !channels.includes(channel) || typeof raw !== 'string' || raw.length > 384 * 1024) return;
    let signal: Signal;
    try { signal = JSON.parse(raw) as Signal; }
    catch { return; }
    if (!belongsTo(channel, names, signal)) return;
    const delivery = generation;
    void events.publish(channel, signal).catch(() => {
      if (delivery === generation) offline();
    });
  };
  const subscribe = async (attempt: number) => {
    await redis.subscribeClient(subscriber, channels);
    if (generation !== attempt || subscriber.status !== 'ready') throw Error('Lost Redis subscription during admission');
    transition(true);
  };
  const resume = () => {
    if (available) return;
    // Redis auto-resubscribes. Require a fresh acknowledgement before
    // allowing views after a gap in which a revocation could have been lost.
    const attempt = ++generation;
    void subscribe(attempt).catch(() => {
      if (attempt === generation) transition(false);
    });
  };
  const detach = async (admitted = true) => {
    subscriber.off('ready', resume);
    offline();
    watchers.clear();
    for (const listener of listeners) listener.unsubscribe();
    listeners.clear();
    subscriber.off('message', message);
    subscriber.off('close', offline);
    subscriber.off('end', offline);
    try {
      if (admitted && subscriber.status === 'ready') await redis.unsubscribeClient(subscriber, channels);
    } finally {
      subscriber.disconnect();
      subscriber.off('error', error);
    }
  };
  subscriber.on('error', error);
  subscriber.on('message', message);
  subscriber.on('close', offline);
  subscriber.on('end', offline);
  try {
    await subscribe(++generation);
    subscriber.on('ready', resume);
  } catch (failure) {
    await detach(false).catch(() => undefined);
    throw failure;
  }
  return {
    get available() { return available; },
    watchConnection(handler) {
      if (!closing) watchers.add(handler);
      handler(available);
      return () => { watchers.delete(handler); };
    },
    subscribeToChannel(channel, handler) {
      if (closing || !channels.includes(channel)) throw Error('Invalid Lumen subscription channel');
      const listener = events.subscribeToChannel(channel, handler);
      listeners.add(listener);
      return { unsubscribe() { if (listeners.delete(listener)) listener.unsubscribe(); } };
    },
    async publish(channel, signal) {
      if (!belongsTo(channel, names, signal)) throw Error('Invalid Lumen publication channel');
      // A healthy command connection can still propagate a committed edit,
      // revocation or withdrawal during a subscriber outage.
      if (closing || (!available && (signal.type === 'join' || (signal.type === 'snapshot' && signal.entries.length))))
        throw Error('Lumen Redis subscriptions are unavailable');
      await redis.publish(channel, signal, namespace);
    },
    close() { return closing ??= detach(); },
  };
}
