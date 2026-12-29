import { Readable, ReadableOptions } from 'readable-stream';

import { DEFAULT_MAX_PACKET_SIZE, encodePacket, type Packet } from '../packet/index.js';
// Use type-only import to break circular dependency
import type { IStreamPeer } from '../interfaces/core-types.js';
import { NetronErrors } from '../../errors/index.js';

/**
 * Maximum number of packets that can be buffered in the stream before
 * triggering a buffer overflow error. This limit helps prevent memory
 * exhaustion in high-throughput scenarios.
 */
const MAX_BUFFER_SIZE = 10_000;

// The reorder queue may retain at most one maximum frame's worth of data
// in addition to the normal Readable high-water mark. Ordered traffic with
// an active reader never needs a second serialization.
function queuedBytes(packet: Packet): number {
  const data = packet.data;
  if (data === null) return 0;
  if (typeof data === 'string') return Buffer.byteLength(data);
  if (ArrayBuffer.isView(data) || data instanceof ArrayBuffer) return data.byteLength;
  return encodePacket(packet).byteLength;
}

/**
 * Maximum number of concurrent readable streams per peer.
 * Prevents memory exhaustion from malicious or runaway stream creation.
 * Matches RemotePeer.MAX_STREAMS_PER_DIRECTION.
 */
const MAX_STREAMS_PER_PEER = 1000;

/**
 * Configuration options for creating a new NetronReadableStream instance.
 * Extends the standard Node.js Readable stream options with Netron-specific
 * parameters required for peer-to-peer communication.
 *
 * @interface NetronReadableStreamOptions
 * @extends ReadableOptions
 * @property {IStreamPeer} peer - The remote peer this stream is associated with
 * @property {number} streamId - Unique identifier for this stream
 * @property {boolean} [isLive=false] - Whether this is a live streaming connection
 */
export interface NetronReadableStreamOptions extends ReadableOptions {
  peer: IStreamPeer;
  streamId: number;
  isLive?: boolean;
  signal?: AbortSignal;
}

/**
 * A specialized Readable stream implementation for the Netron distributed system.
 * This class handles the reception and ordered delivery of data packets from
 * remote peers, implementing sophisticated buffering and flow control mechanisms.
 *
 * @class NetronReadableStream
 * @extends Readable
 * @description Implements a reliable, ordered data stream for peer-to-peer communication
 */
export class NetronReadableStream extends Readable {
  /** The remote peer this stream is associated with */
  public readonly peer: IStreamPeer;

  private readonly buffer = new Map<number, { data: unknown; bytes: number }>();
  private bufferedBytes = 0;
  private lastIndex?: number;
  private highestIndex = -1;
  // The network can be ahead of a reader paused at its high-water mark.
  private firstMissing = 0;
  private blocked = false;
  private draining = false;

  /** Next expected packet index for ordered delivery */
  private expectedIndex: number = 0;

  /** Timeout handle for stream inactivity detection */
  private timeout?: NodeJS.Timeout;

  /** Unique identifier for this stream */
  public readonly id: number;

  /** Whether the stream has been closed */
  private isClosed: boolean = false;

  /** Whether all data has been successfully received */
  public isComplete: boolean = false;

  /** Whether this is a live streaming connection */
  public isLive: boolean;

  /**
   * Creates a new NetronReadableStream instance.
   *
   * @param {NetronReadableStreamOptions} options - Configuration options for the stream
   * @throws {Error} If stream initialization fails
   */
  constructor({ peer, streamId, isLive = false, ...opts }: NetronReadableStreamOptions) {
    // readable-stream destroys synchronously for an already aborted signal,
    // before the subclass has a peer to deregister from.
    opts.signal?.throwIfAborted();
    super({ ...opts, objectMode: true });

    this.peer = peer;
    this.id = streamId;
    this.isLive = isLive;

    // Bounds check: prevent unbounded stream creation that could exhaust memory
    if (this.peer.readableStreams.size >= MAX_STREAMS_PER_PEER) {
      const errorMessage = `Maximum readable streams (${MAX_STREAMS_PER_PEER}) reached for peer`;
      this.peer.logger.error({ streamId: this.id, count: this.peer.readableStreams.size }, errorMessage);
      throw NetronErrors.streamBackpressure(String(this.id), this.peer.readableStreams.size);
    }

    this.peer.logger.info({ streamId: this.id, isLive }, 'Creating readable stream');
    this.peer.readableStreams.set(this.id, this);

    if (!this.isLive) {
      this.resetTimeout();
    }

    this.on('close', this.cleanup);
    this.on('error', this.handleError);
    this.once('end', this.cleanup);
  }

  /**
   * Processes incoming data packets and manages ordered delivery.
   * This method implements the core packet handling logic, including:
   * - Buffer overflow protection
   * - Packet reordering
   * - Flow control
   * - Stream completion detection
   *
   * @param {Packet} packet - The incoming data packet
   * @returns {void}
   */
  public onPacket(packet: Packet): void {
    if (this.isClosed || this.isComplete) {
      this.peer.logger.warn({ streamId: this.id }, 'Received packet for closed stream');
      return;
    }

    const index = packet.streamIndex;
    if (index === undefined || !Number.isInteger(index) || index < 0 || index > 0xffffffff) {
      this.destroy(NetronErrors.streamError(String(this.id), new Error('Invalid stream index')));
      return;
    }
    // A retransmit must neither replace the original data nor keep a stalled
    // transfer alive. This includes stale packets already handed to Readable.
    if (index < this.expectedIndex || this.buffer.has(index)) return;
    const last = packet.isLastChunk();
    if (
      (!last && packet.data === null) ||
      (this.lastIndex !== undefined && (last || index > this.lastIndex)) ||
      (last && index < this.highestIndex)
    ) {
      this.destroy(NetronErrors.streamError(String(this.id), new Error('Inconsistent stream termination')));
      return;
    }
    // A packet that closes the gap can drain a full queue immediately.
    const queued = this.blocked || this.draining || index !== this.expectedIndex;
    let bytes = 0;
    if (queued) {
      try {
        bytes = queuedBytes(packet);
      } catch (error) {
        const cause = error instanceof Error ? error : new Error('Invalid stream data');
        this.destroy(NetronErrors.streamError(String(this.id), cause));
        return;
      }
    }
    if (queued && (this.buffer.size >= MAX_BUFFER_SIZE || this.bufferedBytes + bytes > DEFAULT_MAX_PACKET_SIZE)) {
      this.peer.logger.error({ streamId: this.id, size: this.buffer.size }, 'Stream buffer overflow');
      this.destroy(NetronErrors.streamBackpressure(String(this.id), this.buffer.size));
      return;
    }

    const hadGap = this.firstMissing <= this.highestIndex;
    this.highestIndex = Math.max(this.highestIndex, index);
    if (last) this.lastIndex = index;
    this.buffer.set(index, { data: packet.data, bytes });
    this.bufferedBytes += bytes;
    // Start a deadline on the first gap. Only filling the missing frame may
    // renew it. Each buffered index is crossed at most once, before delivery.
    const advanced = index === this.firstMissing;
    if (advanced) {
      this.firstMissing++;
      while (this.firstMissing <= this.highestIndex && this.buffer.has(this.firstMissing)) this.firstMissing++;
    }
    const contiguous = this.firstMissing > this.highestIndex;
    if (contiguous && (this.isLive || this.lastIndex !== undefined)) {
      if (this.timeout) {
        clearTimeout(this.timeout);
        this.timeout = undefined;
      }
    } else if (advanced || !hadGap) {
      this.resetTimeout();
    }
    this.drainPackets();
  }

  private drainPackets(): void {
    if (this.draining) return;
    this.draining = true;
    try {
      while (!this.isClosed && !this.isComplete) {
        const item = this.buffer.get(this.expectedIndex);
        if (!item || (this.blocked && item.data !== null)) return;
        const index = this.expectedIndex++;
        this.buffer.delete(index);
        this.bufferedBytes -= item.bytes;
        if (item.data !== null && !this.push(item.data)) {
          this.blocked = true;
          this.peer.logger.debug({ streamId: this.id }, 'Stream backpressure detected');
        }
        // push() may synchronously call a consumer that destroys this stream.
        if (index === this.lastIndex && !this.isClosed) {
          this.isComplete = true;
          this.push(null);
        }
      }
    } finally {
      this.draining = false;
    }
  }

  override _read(): void {
    this.blocked = false;
    this.drainPackets();
  }

  /** Bound inactivity on finite streams and unresolved gaps on any stream. */
  private resetTimeout(): void {
    if (this.timeout) clearTimeout(this.timeout);

    // Use stream timeout from Netron options (defaults to 60 seconds)
    const timeoutDuration = this.peer.netron.options?.streamTimeout ?? 60000;
    this.peer.logger.debug({ streamId: this.id, timeoutDuration }, 'Resetting stream timeout');

    this.timeout = setTimeout(() => {
      const message = `Stream ${this.id} inactive for ${timeoutDuration}ms, closing.`;
      this.peer.logger.warn(message);
      this.destroy(NetronErrors.streamClosed(String(this.id), message));
    }, timeoutDuration);
  }

  /**
   * Closes the stream and releases associated resources.
   * This method implements graceful stream termination with support for
   * both normal and forced closure scenarios.
   *
   * @param {boolean} [force=false] - Whether to force stream closure
   * @returns {void}
   */
  public closeStream(force: boolean = false): void {
    if (this.isClosed) {
      this.peer.logger.warn({ streamId: this.id }, 'Attempt to close already closed stream');
      return;
    }

    if (this.isLive && !force) {
      this.peer.logger.warn({ streamId: this.id }, 'Attempt to close live stream');
      return;
    }

    this.peer.logger.info({ streamId: this.id, force }, 'Closing stream');
    if (this.isLive && force) {
      this.destroy();
      return;
    }
    if (this.isComplete) return;
    if (this.buffer.size !== this.highestIndex - this.expectedIndex + 1) {
      this.destroy(NetronErrors.streamClosed(String(this.id), 'Stream closed with missing packets'));
      return;
    }
    clearTimeout(this.timeout);
    if (this.buffer.size) {
      this.lastIndex = this.highestIndex;
      this.drainPackets();
    } else {
      this.isComplete = true;
      this.push(null);
    }
  }

  /**
   * Forces immediate stream closure due to remote stream termination.
   * This method is called when receiving an explicit close packet from the remote peer.
   * It immediately closes the stream and emits appropriate events.
   *
   * @param {string} [reason] - Optional reason for the forced closure
   * @returns {void}
   */
  public forceClose(reason?: string): void {
    if (this.isClosed) {
      this.peer.logger.warn({ streamId: this.id }, 'Attempt to force close already closed stream');
      return;
    }

    this.peer.logger.info({ streamId: this.id, reason }, 'Force closing stream');
    if (this.buffer.size) {
      this.destroy(NetronErrors.streamClosed(String(this.id), 'Stream terminated before delivery'));
      return;
    }
    this.isClosed = true;
    this.isComplete = true;
    clearTimeout(this.timeout);

    // Push null to signal end of stream
    this.push(null);

    // Emit close event for listeners
    process.nextTick(() => {
      this.emit('close');
      this.cleanup();
    });
  }

  /**
   * Performs cleanup operations when the stream is closed.
   * This method ensures proper resource deallocation and stream deregistration.
   *
   * @returns {void}
   */
  private cleanup = (): void => {
    this.peer.logger.debug({ streamId: this.id }, 'Cleaning up stream resources');
    if (this.timeout) clearTimeout(this.timeout);
    if (this.peer.readableStreams.get(this.id) === this) this.peer.readableStreams.delete(this.id);
    this.buffer.clear();
    this.bufferedBytes = 0;
  };

  /**
   * Handles stream error events.
   * This method implements error logging and cleanup for stream errors.
   *
   * @param {Error} error - The error that occurred
   * @returns {void}
   */
  private handleError = (error: Error): void => {
    this.peer.logger.error({ streamId: this.id, error }, 'Stream error occurred');
    this.cleanup();
  };

  /**
   * Overrides the standard destroy method to ensure proper cleanup.
   * This method implements a robust stream termination process that
   * guarantees resource cleanup and error propagation.
   *
   * @param {Error} [error] - Optional error to propagate
   * @returns {this}
   */
  public override destroy(error?: Error): this {
    if (this.isClosed) {
      this.peer.logger.warn({ streamId: this.id }, 'Attempt to destroy already closed stream');
      return this;
    }

    this.peer.logger.info({ streamId: this.id, error }, 'Destroying stream');
    this.isClosed = true;
    super.destroy(error);
    this.cleanup();

    return this;
  }

  /**
   * Factory method for creating new NetronReadableStream instances.
   * This method provides a convenient way to create stream instances
   * with default configuration.
   *
   * @param {IStreamPeer} peer - The remote peer for this stream
   * @param {number} streamId - Unique identifier for the stream
   * @param {boolean} [isLive=false] - Whether this is a live stream
   * @returns {NetronReadableStream}
   */
  public static create(peer: IStreamPeer, streamId: number, isLive: boolean = false): NetronReadableStream {
    return new NetronReadableStream({ peer, streamId, isLive });
  }
}
