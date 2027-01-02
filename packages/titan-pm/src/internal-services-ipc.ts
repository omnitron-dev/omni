import type { ChildProcess } from 'node:child_process';
import type { IProcessOptions } from './types.js';

const request = 'omnitron:observe-internal-services';
const response = 'omnitron:internal-services';
const deadlineMs = 10_000;

/** These frames never enter the generic worker message or forwarding path. */
export function isInternalObservationFrame(data: unknown): data is { type: string; requestId?: unknown } {
  return !!data && typeof data === 'object' && 'type' in data && (data.type === request || data.type === response);
}

/** Bind to this IPC endpoint exactly once, before readiness. Neither a PID
 * lookup nor a caller-supplied identifier can select another worker's reader. */
export function bindInternalObserver(child: ChildProcess, processId: string,
  observe: IProcessOptions['observeInternalServices']): () => void {
  const pid = child.pid;
  let closed = false;
  let pending: { requestId: string; controller: AbortController; timer: NodeJS.Timeout } | undefined;
  const live = () => !closed && child.connected && child.pid === pid && child.exitCode === null && child.signalCode === null;

  function detach() {
    if (closed) return;
    closed = true;
    child.off('message', receive);
    child.off('exit', detach);
    child.off('disconnect', detach);
    child.off('close', detach);
    if (pending) {
      clearTimeout(pending.timer);
      pending.controller.abort();
    }
  }

  function reply(requestId: string, observation?: unknown) {
    if (!live()) return;
    const result = observation == null ? { ok: false } : { ok: true, observation };
    try {
      child.send({ type: response, requestId, ...result }, err => { if (err) detach(); });
    } catch {
      // Delivery failed. Never retry a reply or expose the parent's error.
      detach();
    }
  }

  async function receive(data: unknown) {
    if (!isInternalObservationFrame(data) || data.type !== request || Array.isArray(data) ||
        !Object.hasOwn(data, 'type') || !Object.hasOwn(data, 'requestId') || Object.keys(data).length !== 2 ||
        typeof data.requestId !== 'string' || !/^[0-9a-f]{32}$/.test(data.requestId) || !live()) return;
    const { requestId } = data;
    if (pending?.requestId === requestId) return;
    if (!observe || !pid || pending) {
      reply(requestId);
      return;
    }
    const controller = new AbortController();
    const deadline = performance.now() + deadlineMs;
    const timer = setTimeout(() => {
      controller.abort();
      reply(requestId);
    }, deadlineMs).unref();
    // A timed-out reader might still be running. Keep its slot until it
    // settles, and discard any late result even if the channel is still open.
    pending = { requestId, controller, timer };
    try {
      const observation = await observe({ processId, pid, signal: controller.signal });
      // The observation can finish before a delayed timeout callback runs.
      if (!controller.signal.aborted) reply(requestId, performance.now() < deadline ? observation : undefined);
    } catch {
      if (!controller.signal.aborted) reply(requestId);
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  }

  child.on('message', receive);
  child.once('exit', detach);
  child.once('disconnect', detach);
  child.once('close', detach);
  return detach;
}
